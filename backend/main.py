import logging
import os
import pickle
import uuid
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from typing import List, Optional
from functools import lru_cache

import numpy as np
import pandas as pd
from fastapi import Depends, FastAPI, HTTPException, File, Form, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer, OAuth2PasswordRequestForm
from jose import JWTError, jwt
from pwdlib import PasswordHash
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

import sklearn

from database import (
    ActualBillConsumption,
    Appliance,
    DailyApplianceUsage,
    House,
    ModelStorage,
    Prediction,
    Reading,
    SessionLocal,
    User,
    UserHouse,
    get_db,
)

# ---------------------------------------------------------------------
# Configuration
# ---------------------------------------------------------------------

logging.basicConfig(level=logging.INFO)
logger = logging.getLogger("peakwise")
logger.info("Installed scikit-learn version: %s", sklearn.__version__)

BASE_DIR = Path(__file__).resolve().parent
MODEL_DIR = Path(os.getenv("MODEL_DIR", str(BASE_DIR / "models")))

SECRET_KEY = os.getenv("JWT_SECRET_KEY", "")
if not SECRET_KEY:
    raise RuntimeError(
        "JWT_SECRET_KEY is missing. In Windows CMD, run:\n"
        'set JWT_SECRET_KEY=your-long-random-secret\n'
        "Then start uvicorn in the same CMD window."
    )

ALGORITHM = "HS256"
# Keep a device signed in for 30 days. The frontend must store this token
# in localStorage and send it as Authorization: Bearer <token> on later visits.
ACCESS_TOKEN_MINUTES = 60 * 24 * 30
FORECAST_TOKEN_MINUTES = 30

CURRENCY = "INR"
TARIFF_VERSION = "Telangana LT-I Domestic FY 2026-27"

CSV_PATHS = [
    Path(os.getenv("HISTORY_CSV_PATH", str(BASE_DIR / "data.csv.gz"))),
    BASE_DIR / "data(1).csv",
    BASE_DIR / "household_power_consumption.txt",
]

HOURLY_CSV_PATH = BASE_DIR / "historical_hourly.csv"

FEATURE_NAMES = [
    "hour",
    "weekday",
    "is_weekend",
    "month",
    "lag_1",
    "lag_24",
    "lag_168",
    "rolling_mean_24",
    "rolling_mean_168",
    "rolling_std_24",
    "total_appliance_consumption",
]

MODEL_FILES = {
    1: MODEL_DIR / "Model_1_Hour.pkl",
    12: MODEL_DIR / "Model_12_Hour.pkl",
    24: MODEL_DIR / "Model_24_Hour.pkl",
}

password_hasher = PasswordHash.recommended()
bearer_scheme = HTTPBearer(auto_error=False)

app = FastAPI(
    title="PeakWise API",
    description=(
        "Electricity forecasting for guests and registered users. "
        "Registration is optional and is requested only when saving."
    ),
    version="5.0.0",
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=os.getenv(
        "CORS_ORIGINS",
        "http://127.0.0.1:5500,http://localhost:5500,"
        "http://127.0.0.1:3000,http://localhost:3000",
    ).split(","),
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


# ---------------------------------------------------------------------
# Authentication helpers
# ---------------------------------------------------------------------

def create_access_token(user_id: int) -> str:
    expires = datetime.now(timezone.utc) + timedelta(minutes=ACCESS_TOKEN_MINUTES)
    return jwt.encode(
        {"sub": str(user_id), "exp": expires, "type": "access"},
        SECRET_KEY,
        algorithm=ALGORITHM,
    )


def get_optional_user(
    credentials: Optional[HTTPAuthorizationCredentials] = Depends(bearer_scheme),
    db: Session = Depends(get_db),
):
    if credentials is None:
        return None
    token = credentials.credentials
    try:
        payload = jwt.decode(token, SECRET_KEY, algorithms=[ALGORITHM])
        if payload.get("type") != "access":
            raise ValueError("Not an access token")
        user_id = int(payload["sub"])
    except (JWTError, ValueError, TypeError, KeyError):
        raise HTTPException(status_code=401, detail="Invalid or expired login token")

    user = db.query(User).filter(User.user_id == user_id).first()
    if user is None:
        raise HTTPException(status_code=401, detail="Account not found")
    return user


def get_current_user(user=Depends(get_optional_user)):
    if user is None:
        raise HTTPException(status_code=401, detail="Please log in first")
    return user


def check_house_access(db: Session, user_id: int, house_id: str):
    link = db.query(UserHouse).filter(
        UserHouse.userid == user_id,
        UserHouse.houseid == house_id,
    ).first()
    if link is None:
        raise HTTPException(
            status_code=403,
            detail="This house is not linked to your account.",
        )


# ---------------------------------------------------------------------
# Request models
# ---------------------------------------------------------------------

class ApplianceUsage(BaseModel):
    model_config = ConfigDict(extra="forbid")

    appliance_name: str = Field(min_length=1, max_length=100)
    number_of_appliances: int = Field(gt=0, le=100)
    usage_hours: float = Field(gt=0, le=24)


class ForecastRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    horizon_hours: int
    appliances: List[ApplianceUsage] = Field(min_length=1, max_length=50)
    season_multiplier: float = Field(default=1.0, ge=0.5, le=2.0)
    # Required at runtime for authenticated requests so history is isolated
    # to the selected house. Guests may omit it.
    houseid: Optional[str] = Field(default=None, min_length=1, max_length=50)


class ForecastTokenRequest(BaseModel):
    forecast_token: str = Field(min_length=20)


class BillEstimateRequest(BaseModel):
    monthly_units: float = Field(ge=0, le=100000)
    connected_load_kw: float = Field(ge=0, le=500)


class RegisterAndSaveRequest(ForecastTokenRequest):
    houseid: str = Field(min_length=1, max_length=50)
    uname: str = Field(min_length=3, max_length=100)
    password: str = Field(min_length=8, max_length=128)


class SaveExistingUserRequest(ForecastTokenRequest):
    houseid: str = Field(min_length=1, max_length=50)


class AddHouseRequest(BaseModel):
    houseid: str = Field(min_length=1, max_length=50)


# ---------------------------------------------------------------------
# Load trained models
# ---------------------------------------------------------------------

LAST_LOADED_HORIZON = None


@lru_cache(maxsize=1)
def load_model(horizon):
    global LAST_LOADED_HORIZON

    if horizon not in MODEL_FILES:
        raise ValueError(f"Unsupported prediction horizon: {horizon}")

    model_path = MODEL_FILES[horizon]

    if not model_path.exists():
        raise FileNotFoundError(f"Model file not found: {model_path}")

    with model_path.open("rb") as file:
        bundle = pickle.load(file)

    if isinstance(bundle, dict):
        if "model" not in bundle:
            raise RuntimeError(
                f"{model_path.name} is missing the 'model' key."
            )

        saved_features = bundle.get("features", FEATURE_NAMES)

        if list(saved_features) != FEATURE_NAMES:
            raise RuntimeError(
                f"Feature order mismatch in {model_path.name}: "
                f"{saved_features}"
            )

        model = bundle["model"]
    else:
        model = bundle

    LAST_LOADED_HORIZON = horizon

    logger.info("Loaded model on demand: %s", model_path.name)

    return model




# ---------------------------------------------------------------------
# Load historical CSV and calculate notebook-compatible history features
# ---------------------------------------------------------------------

def find_csv():
    for candidate in CSV_PATHS:
        if candidate.exists():
            return candidate
    return None



def load_historical_hourly():
    # Prefer the preprocessed hourly dataset to avoid loading
    # the large raw historical CSV during application startup.
    if HOURLY_CSV_PATH.exists():
        hourly = pd.read_csv(
            HOURLY_CSV_PATH,
            parse_dates=["datetime"],
            index_col="datetime",
        )

        expected_columns = [
            "Global_active_power",
            "Global_reactive_power",
            "Voltage",
            "Global_intensity",
            "Sub_metering_1",
            "Sub_metering_2",
            "Sub_metering_3",
            "total_appliance_consumption",
        ]

        if list(hourly.columns) != expected_columns:
            raise RuntimeError(
                "Preprocessed historical CSV has unexpected columns."
            )

        logger.info(
            "Loaded preprocessed historical data: %s hourly records",
            len(hourly),
        )
        return hourly

    # Fall back to the original raw CSV loader.
    csv_path = find_csv()
    if csv_path is None:
        logger.warning("Historical CSV not found; history features unavailable")
        return pd.DataFrame()

    # Do not pass low_memory with engine='python'; pandas rejects that option.
    raw = pd.read_csv(csv_path, sep=None, engine="python")

    required = {"Date", "Time", "Global_active_power"}
    if not required.issubset(raw.columns):
        raise RuntimeError(
            f"Historical CSV must contain {sorted(required)}; got {list(raw.columns)}"
        )

    raw["datetime"] = pd.to_datetime(
        raw["Date"].astype(str) + " " + raw["Time"].astype(str),
        dayfirst=True,
        errors="coerce",
    )

    numeric_columns = [
        "Global_active_power",
        "Global_reactive_power",
        "Voltage",
        "Global_intensity",
        "Sub_metering_1",
        "Sub_metering_2",
        "Sub_metering_3",
    ]
    for column in numeric_columns:
        if column not in raw.columns:
            raw[column] = 0.0
        raw[column] = pd.to_numeric(raw[column], errors="coerce")

    raw = raw.dropna(subset=["datetime"]).sort_values("datetime")
    raw = raw.drop_duplicates(subset=["datetime"], keep="last")
    raw.loc[raw["Global_active_power"] < 0, "Global_active_power"] = np.nan

    hourly = raw.set_index("datetime")[numeric_columns].resample("h").mean()
    hourly["total_appliance_consumption"] = (
        hourly["Sub_metering_1"].fillna(0)
        + hourly["Sub_metering_2"].fillna(0)
        + hourly["Sub_metering_3"].fillna(0)
    )
    hourly["Global_active_power"] = hourly["Global_active_power"].ffill(limit=2)
    return hourly.dropna(subset=["Global_active_power"])


try:
    HISTORICAL_HOURLY = load_historical_hourly()
    logger.info("Loaded %s hourly historical records", len(HISTORICAL_HOURLY))
except Exception:
    logger.exception("Historical CSV could not be loaded")
    HISTORICAL_HOURLY = pd.DataFrame()


# ---------------------------------------------------------------------
# Forecast calculations
# ---------------------------------------------------------------------

def appliance_inputs_to_consumption(
    db: Session,
    items: List[ApplianceUsage],
    season_multiplier: float = 1.0,
):
    detail_rows = []
    total_kwh = 0.0
    total_appliance_hours = 0.0

    for item in items:
        appliance = db.query(Appliance).filter(
            Appliance.aname == item.appliance_name
        ).first()
        if appliance is None:
            raise HTTPException(
                status_code=404,
                detail=f"Appliance not found: {item.appliance_name}",
            )

        watts = float(appliance.avg_power_watts)
        energy = (
            watts * item.number_of_appliances * item.usage_hours
            * season_multiplier / 1000.0
        )
        total_kwh += energy
        total_appliance_hours += item.number_of_appliances * item.usage_hours

        detail_rows.append({
            "appliance_name": appliance.aname,
            "average_power_watts": watts,
            "number_of_appliances": item.number_of_appliances,
            "usage_hours": item.usage_hours,
            "consumption_kwh": round(energy, 4),
            "season_multiplier": round(season_multiplier, 3),
        })

    return detail_rows, total_kwh, total_appliance_hours


def get_csv_history_features():
    if HISTORICAL_HOURLY.empty or len(HISTORICAL_HOURLY) < 168:
        raise HTTPException(
            status_code=503,
            detail=(
                "Historical CSV must contain at least 168 valid hourly records "
                "to build the model's lag features."
            ),
        )

    power = HISTORICAL_HOURLY["Global_active_power"].dropna()
    return {
        "lag_1": float(power.iloc[-1]),
        "lag_24": float(power.iloc[-24]),
        "lag_168": float(power.iloc[-168]),
        "rolling_mean_24": float(power.iloc[-24:].mean()),
        "rolling_mean_168": float(power.iloc[-168:].mean()),
        "rolling_std_24": float(power.iloc[-24:].std(ddof=1) or 0.0),
    }


def build_features(target_time, history, appliance_kwh, appliance_hours):
    # The notebook feature is based on sub-meter readings. This website
    # value is an estimate/proxy derived from the appliance form inputs.
    active_minutes = max(appliance_hours * 60.0, 1.0)
    appliance_proxy = appliance_kwh * 1000.0 / active_minutes

    return {
        "hour": target_time.hour,
        "weekday": target_time.weekday(),
        "is_weekend": int(target_time.weekday() >= 5),
        "month": target_time.month,
        "lag_1": history["lag_1"],
        "lag_24": history["lag_24"],
        "lag_168": history["lag_168"],
        "rolling_mean_24": history["rolling_mean_24"],
        "rolling_mean_168": history["rolling_mean_168"],
        "rolling_std_24": history["rolling_std_24"],
        "total_appliance_consumption": appliance_proxy,
    }


def merge_personal_model_history(csv_features, saved_feature_rows, current_appliance_proxy):
    """Blend a user's saved model feature snapshots into the CSV baseline.

    model_storage.total_appliance_consumption is the same engineered appliance
    proxy used by build_features (average appliance watts), so it can safely
    personalize that model input. The six lag/rolling fields are also retained
    as the user's recent saved feature context and blended with the CSV values.
    No daily kWh value is misrepresented as an hourly meter reading.
    """
    result = dict(csv_features)
    rows = list(saved_feature_rows or [])[:30]
    if not rows:
        result["total_appliance_consumption"] = float(current_appliance_proxy)
        return result, {"records_used": 0, "history_weight": 0.0, "mode": "csv_only"}

    # Confidence grows with saved forecasts but is capped so the CSV-trained
    # historical baseline remains the dominant source until real meter data
    # is available. Each row is already a model-input snapshot.
    weight = min(0.35, 0.05 * len(rows))
    historical_feature_names = (
        "lag_1", "lag_24", "lag_168", "rolling_mean_24",
        "rolling_mean_168", "rolling_std_24",
    )
    for name in historical_feature_names:
        values = []
        for row in rows:
            value = row.get(name)
            if value is not None:
                try:
                    numeric = float(value)
                    if np.isfinite(numeric):
                        values.append(numeric)
                except (TypeError, ValueError):
                    continue
        if values:
            personal_average = float(np.mean(values))
            result[name] = (1.0 - weight) * float(csv_features[name]) + weight * personal_average

    personal_appliance_values = []
    for row in rows:
        value = row.get("total_appliance_consumption")
        if value is not None:
            try:
                numeric = float(value)
                if np.isfinite(numeric) and numeric >= 0:
                    personal_appliance_values.append(numeric)
            except (TypeError, ValueError):
                continue

    if personal_appliance_values:
        # Median reduces the influence of an unusually large/small prior entry.
        personal_appliance_baseline = float(np.median(personal_appliance_values))
        result["total_appliance_consumption"] = (
            (1.0 - weight) * float(current_appliance_proxy)
            + weight * personal_appliance_baseline
        )
    else:
        result["total_appliance_consumption"] = float(current_appliance_proxy)

    return result, {
        "records_used": len(rows),
        "history_weight": round(weight, 3),
        "mode": "csv_plus_registered_user_history",
    }


def predict_with_model(model, features):
    frame = pd.DataFrame(
        [[features[name] for name in FEATURE_NAMES]],
        columns=FEATURE_NAMES,
    )
    return float(np.asarray(model.predict(frame)).reshape(-1)[0])


# ---------------------------------------------------------------------
# Signed forecast token: temporary storage between Forecast, Bill and Save
# ---------------------------------------------------------------------

def make_forecast_token(payload):
    expires = datetime.now(timezone.utc) + timedelta(minutes=FORECAST_TOKEN_MINUTES)
    token_payload = dict(payload)
    token_payload.update({
        "type": "forecast",
        "exp": expires,
    })
    return jwt.encode(token_payload, SECRET_KEY, algorithm=ALGORITHM)


def read_forecast_token(token):
    try:
        payload = jwt.decode(token, SECRET_KEY, algorithms=[ALGORITHM])
        if payload.get("type") != "forecast":
            raise ValueError("Wrong token type")
        return payload
    except (JWTError, ValueError, TypeError):
        raise HTTPException(
            status_code=400,
            detail="Forecast token is invalid or expired. Please forecast again.",
        )


# ---------------------------------------------------------------------
# Public endpoints: no account or house ID required
# ---------------------------------------------------------------------

@app.get("/")
def home():
    return {
        "message": "Welcome to PeakWise API",
        "status": "running",
        "documentation": "/docs",
        "available_horizons": [1, 12, 24],
        "loaded_models": (
       [LAST_LOADED_HORIZON]
    if LAST_LOADED_HORIZON is not None
    else []),
        "historical_csv_loaded": not HISTORICAL_HOURLY.empty,
    }


@app.get("/appliances")
def get_appliances(db: Session = Depends(get_db)):
    appliances = db.query(Appliance).order_by(Appliance.aname).all()
    return [
        {
            "appliance_name": appliance.aname,
            "average_power_watts": float(appliance.avg_power_watts),
        }
        for appliance in appliances
    ]


@app.post("/forecast")
def create_forecast(
    request: ForecastRequest,
    current_user: Optional[User] = Depends(get_optional_user),
    db: Session = Depends(get_db),
):
    if request.horizon_hours not in (1, 12, 24):
        raise HTTPException(
            status_code=422,
            detail="horizon_hours must be 1, 12, or 24.",
        )

    try:
        model = load_model(request.horizon_hours)
    except Exception:
        logger.exception(
        "Could not load the %s-hour forecasting model",
        request.horizon_hours,
    )
        raise HTTPException(
            status_code=503,
            detail=(
            f"The {request.horizon_hours}-hour forecasting model "
            "could not be loaded."
        ),
    )

    appliance_details, appliance_kwh, appliance_hours = (
        appliance_inputs_to_consumption(
            db, request.appliances, request.season_multiplier
        )
    )

    history = get_csv_history_features()

    # Current server time is used; no date/time is accepted from the user.
    current_hour = datetime.now().replace(minute=0, second=0, microsecond=0)
    target_time = current_hour + timedelta(hours=request.horizon_hours)

    features = build_features(
        target_time,
        history,
        appliance_kwh,
        appliance_hours,
    )

    personalization = {"records_used": 0, "history_weight": 0.0, "mode": "csv_only"}
    personalization_user_id = None
    personalization_houseid = None
    if current_user is not None:
        if not request.houseid:
            raise HTTPException(
                status_code=422,
                detail="houseid is required when forecasting while logged in.",
            )
        selected_house = request.houseid.strip()
        check_house_access(db, current_user.user_id, selected_house)

        # IMPORTANT: filter by BOTH user and selected house. A user's other
        # houses and every other account are excluded from this history.
        saved_rows = db.query(ModelStorage).filter(
            ModelStorage.userid == current_user.user_id,
            ModelStorage.houseid == selected_house,
        ).order_by(
            ModelStorage.created_at.desc(), ModelStorage.storage_id.desc()
        ).limit(30).all()
        saved_feature_rows = [
            {
                "lag_1": row.lag_1,
                "lag_24": row.lag_24,
                "lag_168": row.lag_168,
                "rolling_mean_24": row.rolling_mean_24,
                "rolling_mean_168": row.rolling_mean_168,
                "rolling_std_24": row.rolling_std_24,
                "total_appliance_consumption": row.total_appliance_consumption,
            }
            for row in saved_rows
        ]
        features, personalization = merge_personal_model_history(
            features,
            saved_feature_rows,
            features["total_appliance_consumption"],
        )
        personalization_user_id = current_user.user_id
        personalization_houseid = selected_house

    predicted_kw = max(0.0, predict_with_model(model, features))

    # Notebook target is hourly mean Global_active_power (kW).
    # This is a point forecast for the target hour, not a cumulative
    # 12-hour or 24-hour energy total.
    predicted_kwh = predicted_kw * 1.0

    # The sum of appliance nameplate ratings is only a proxy for connected
    # load. A utility bill uses the sanctioned/contracted load, which the
    # user has not supplied, so the fixed-charge portion remains an estimate.
    estimated_connected_load_kw = sum(
        float(row["average_power_watts"]) * int(row["number_of_appliances"])
        for row in appliance_details
    ) / 1000.0

    token = make_forecast_token({
        "horizon_hours": request.horizon_hours,
        "prediction_time": target_time.isoformat(),
        "predicted_kw": predicted_kw,
        "predicted_kwh": predicted_kwh,
        "appliance_kwh": appliance_kwh,
        "estimated_connected_load_kw": estimated_connected_load_kw,
        "appliances": [item.model_dump() for item in request.appliances],
        "season_multiplier": float(request.season_multiplier),
        "features": features,
        "personalization": personalization,
        "personalization_user_id": personalization_user_id,
        "personalization_houseid": personalization_houseid,
    })
    return {
        "message": "Forecast generated successfully.",
        "horizon_hours": request.horizon_hours,
        "prediction_time": target_time.isoformat(),
        "appliance_details": appliance_details,
        "total_appliance_consumption_kwh": round(appliance_kwh, 4),
        "predicted_power_kw": round(predicted_kw, 4),
        "predicted_kwh_for_target_hour": round(predicted_kwh, 4),
        "forecast_token": token,
        "personalization": personalization,
        "save_expires_in_minutes": FORECAST_TOKEN_MINUTES,
        "note": (
            "The 1, 12 and 24 hour models predict the target hour at that "
            "future offset; they do not return cumulative energy for the "
            "entire 12 or 24 hour period."
        ),
    }


def calculate_telangan_domestic_bill(monthly_units: float, connected_load_kw: float):
    """Estimate a normal Telangana LT-I domestic bill for FY 2026-27.

    Energy slabs are category-based as published in the tariff schedule.
    The fixed-charge load is inferred from appliance nameplate watts, not the
    consumer's sanctioned load; duty and FSA/FCA are not included because
    they vary by bill/order and are not available from appliance inputs.
    """
    units = max(0.0, float(monthly_units))
    load_kw = max(0.0, float(connected_load_kw))

    if units <= 0:
        energy_charge = 0.0
        customer_charge = 0.0
        fixed_rate = 10.0
    elif units <= 50:
        energy_charge = units * 1.95
        customer_charge = 40.0
        fixed_rate = 10.0
    elif units <= 100:
        energy_charge = 50 * 1.95 + (units - 50) * 3.10
        customer_charge = 70.0
        fixed_rate = 10.0
    elif units <= 200:
        energy_charge = min(units, 100) * 3.40 + max(0.0, units - 100) * 4.80
        customer_charge = 90.0
        fixed_rate = 10.0
    else:
        remaining = units
        energy_charge = 0.0
        for block, rate in [
            (200.0, 5.10),
            (100.0, 7.70),
            (100.0, 9.00),
            (400.0, 9.50),
            (float("inf"), 10.00),
        ]:
            used = min(remaining, block)
            energy_charge += used * rate
            remaining -= used
            if remaining <= 0:
                break
        if units <= 300:
            customer_charge = 100.0
        elif units <= 400:
            customer_charge = 120.0
        elif units <= 800:
            customer_charge = 140.0
        else:
            customer_charge = 160.0
        fixed_rate = 50.0 if units > 800 else 10.0

    fixed_charge = load_kw * fixed_rate
    total = energy_charge + fixed_charge + customer_charge
    average_energy_rate = energy_charge / units if units > 0 else 0.0
    effective_average_rate = total / units if units > 0 else 0.0

    return {
        "tariff_schedule": TARIFF_VERSION,
        "estimated_monthly_units": round(units, 2),
        "estimated_connected_load_kw": round(load_kw, 3),
        "energy_charge": round(energy_charge, 2),
        "fixed_charge": round(fixed_charge, 2),
        "fixed_charge_rate_per_kw": fixed_rate,
        "customer_charge": round(customer_charge, 2),
        "electricity_duty_included": False,
        "fsa_fca_included": False,
        "average_energy_rate_per_kwh": round(average_energy_rate, 4),
        "tariff_per_kwh": round(effective_average_rate, 4),
        "currency": CURRENCY,
        "estimated_bill": round(total, 2),
        "notice": (
            "Estimate for a normal Telangana LT-I domestic connection, without "
            "Gruha Jyothi subsidy. Fixed charge uses appliance nameplate load "
            "as a proxy; your sanctioned load may differ. Electricity duty "
            "and FSA/FCA are excluded and can change the actual utility bill."
        ),
    }


@app.post("/bill-estimate")
def bill_estimate(request: BillEstimateRequest):
    """Shared bill calculator for the home dashboard and forecast page."""
    return calculate_telangan_domestic_bill(
        request.monthly_units,
        request.connected_load_kw,
    )


def calculate_predicted_consumption_cost(monthly_units: float, predicted_kwh: float):
    """Price only the forecasted kWh using the household's applicable tariff mix.

    Monthly appliance-derived units select the correct LT-I domestic tariff
    category and determine its average ENERGY rate. Fixed/customer charges
    are deliberately excluded because this amount represents only the
    predicted consumption, not a complete monthly utility bill.
    """
    monthly_bill = calculate_telangan_domestic_bill(monthly_units, 0.0)
    energy_rate = float(monthly_bill["average_energy_rate_per_kwh"])
    forecast_units = max(0.0, float(predicted_kwh))
    forecast_cost = round(forecast_units * energy_rate, 2)

    return {
        "tariff_schedule": TARIFF_VERSION,
        "estimated_monthly_units": round(max(0.0, float(monthly_units)), 2),
        "predicted_kwh_for_target_hour": round(forecast_units, 4),
        "tariff_per_kwh": round(energy_rate, 4),
        "predicted_bill": forecast_cost,
        "estimated_bill": forecast_cost,
        "currency": CURRENCY,
        "billing_basis": (
            "Predicted consumption only. The per-kWh rate is the average "
            "LT-I domestic energy rate for the estimated monthly household "
            "consumption range. Monthly fixed and customer charges are excluded."
        ),
    }


@app.post("/cost")
def calculate_cost(request: ForecastTokenRequest):
    payload = read_forecast_token(request.forecast_token)
    predicted_kwh = float(payload["predicted_kwh"])
    monthly_units = float(payload["appliance_kwh"]) * 30.0
    cost_details = calculate_predicted_consumption_cost(monthly_units, predicted_kwh)

    return {
        "horizon_hours": int(payload["horizon_hours"]),
        **cost_details,
    }


# ---------------------------------------------------------------------
# Save helper: stores guest data when the guest registers or a logged-in
# user saves a forecast to one of their already-linked houses.
# ---------------------------------------------------------------------

def save_guest_forecast_in_transaction(
    db: Session,
    *,
    user: User,
    house_id: str,
    payload: dict,
):
    """
    Save the original form inputs, prediction and engineered features.
    Caller owns the transaction and must commit or roll back.
    """
    appliances = payload.get("appliances")
    features = payload.get("features")
    if not isinstance(appliances, list) or not appliances:
        raise HTTPException(status_code=400, detail="Forecast has no appliance inputs.")
    if not isinstance(features, dict):
        raise HTTPException(status_code=400, detail="Forecast features are missing.")

    horizon = int(payload["horizon_hours"])
    if horizon not in (1, 12, 24):
        raise HTTPException(status_code=400, detail="Invalid forecast horizon.")

    prediction_kwh = float(payload["predicted_kwh"])
    monthly_units = float(payload.get("appliance_kwh", 0.0)) * 30.0
    cost_details = calculate_predicted_consumption_cost(monthly_units, prediction_kwh)
    bill = float(cost_details["predicted_bill"])
    effective_tariff = float(cost_details["tariff_per_kwh"])

    # Raw appliance entries -> readings
    for item in appliances:
        appliance_name = str(item["appliance_name"])
        exists = db.query(Appliance).filter(
            Appliance.aname == appliance_name
        ).first()
        if exists is None:
            raise HTTPException(
                status_code=400,
                detail=f"Appliance no longer exists: {appliance_name}",
            )

        db.add(Reading(
            userid=user.user_id,
            houseid=house_id,
            aname=appliance_name,
            usage_hours=float(item["usage_hours"]),
            number_of_appliances=int(item["number_of_appliances"]),
            created_at=datetime.utcnow(),
        ))

        # One daily record per user + house + appliance + calendar date.
        # Repeated saves on the same day update this record instead of
        # adding the same appliance usage again.
        usage_date = date.today()
        daily_record = db.query(DailyApplianceUsage).filter(
            DailyApplianceUsage.userid == user.user_id,
            DailyApplianceUsage.houseid == house_id,
            DailyApplianceUsage.aname == appliance_name,
            DailyApplianceUsage.usage_date == usage_date,
        ).first()
        watts = float(exists.avg_power_watts)
        quantity = int(item["number_of_appliances"])
        hours = float(item["usage_hours"])
        season_multiplier = float(payload.get("season_multiplier", 1.0))
        daily_kwh = watts * quantity * hours * season_multiplier / 1000.0
        if daily_record is None:
            daily_record = DailyApplianceUsage(
                userid=user.user_id,
                houseid=house_id,
                aname=appliance_name,
                usage_date=usage_date,
                number_of_appliances=quantity,
                usage_hours=hours,
                avg_power_watts=watts,
                daily_kwh=round(daily_kwh, 4),
                created_at=datetime.utcnow(),
                updated_at=datetime.utcnow(),
            )
            db.add(daily_record)
        else:
            daily_record.number_of_appliances = quantity
            daily_record.usage_hours = hours
            daily_record.avg_power_watts = watts
            daily_record.daily_kwh = round(daily_kwh, 4)
            daily_record.updated_at = datetime.utcnow()

    # Prediction -> predictions
    prediction = Prediction(
        userid=user.user_id,
        houseid=house_id,
        horizon_hours=horizon,
        predicted_kwh=prediction_kwh,
        predicted_bill=bill,
        tariff_per_kwh=effective_tariff,
        currency=CURRENCY,
        prediction_date=datetime.utcnow(),
    )
    db.add(prediction)
    db.flush()  # obtains prediction_id before model_storage insert

    # Engineered model input snapshot -> model_storage
    db.add(ModelStorage(
        userid=user.user_id,
        houseid=house_id,
        prediction_id=prediction.prediction_id,
        hour=int(features["hour"]),
        weekday=int(features["weekday"]),
        is_weekend=bool(features["is_weekend"]),
        month=int(features["month"]),
        lag_1=float(features["lag_1"]),
        lag_24=float(features["lag_24"]),
        lag_168=float(features["lag_168"]),
        rolling_mean_24=float(features["rolling_mean_24"]),
        rolling_mean_168=float(features["rolling_mean_168"]),
        rolling_std_24=float(features["rolling_std_24"]),
        total_appliance_consumption=float(
            features["total_appliance_consumption"]
        ),
        created_at=datetime.utcnow(),
    ))

    return prediction, bill


# ---------------------------------------------------------------------
# New user: account is created only after registration confirmation
# ---------------------------------------------------------------------

@app.post("/register-and-save")
def register_and_save(
    request: RegisterAndSaveRequest,
    db: Session = Depends(get_db),
):
    """Create a NEW account and save the guest's forecast atomically.

    Existing accounts must use POST /login. Registration never logs an
    existing user in and never adds a house to an existing account.
    """
    payload = read_forecast_token(request.forecast_token)
    uname = request.uname.strip()
    house_id = request.houseid.strip()

    # Registration is only for new users. Existing users must use /login.
    if db.query(User).filter(User.uname == uname).first() is not None:
        raise HTTPException(
            status_code=409,
            detail="This username is already registered. Please use the Login form.",
        )

    # A new account must start with a new, unused house ID.
    if db.query(House).filter(House.houseid == house_id).first() is not None:
        raise HTTPException(
            status_code=409,
            detail="This house ID already exists. Please enter a different house ID.",
        )

    try:
        db.add(House(houseid=house_id, created_at=datetime.utcnow()))
        db.flush()

        user = User(
            uname=uname,
            password_hash=password_hasher.hash(request.password),
            houseid=house_id,
            created_at=datetime.utcnow(),
        )
        db.add(user)
        db.flush()

        db.add(UserHouse(userid=user.user_id, houseid=house_id))
        db.flush()

        # Save the guest's appliance inputs, prediction and model features.
        prediction, bill = save_guest_forecast_in_transaction(
            db, user=user, house_id=house_id, payload=payload
        )
        db.commit()
        db.refresh(user)
        db.refresh(prediction)

        return {
            "status": "new_account",
            "message": "Account created. Your forecast and bill have been saved.",
            "user_id": user.user_id,
            "username": user.uname,
            "houseid": house_id,
            "houses": [{"houseid": house_id}],
            "prediction_id": prediction.prediction_id,
            "horizon_hours": prediction.horizon_hours,
            "predicted_kwh": round(float(prediction.predicted_kwh), 4),
            "estimated_bill": round(float(bill), 2),
            "access_token": create_access_token(user.user_id),
            "token_type": "bearer",
        }
    except HTTPException:
        db.rollback()
        raise
    except IntegrityError as exc:
        db.rollback()
        logger.exception("Registration/save database constraint failed")
        raise HTTPException(
            status_code=409,
            detail="The username or house ID conflicts with existing database data.",
        ) from exc
    except Exception as exc:
        db.rollback()
        logger.exception("Registration and forecast save failed")
        raise HTTPException(
            status_code=500,
            detail="Account and forecast could not be saved. No partial data was kept.",
        ) from exc

# ---------------------------------------------------------------------
# Existing user: login and save to a house already linked to the account
# ---------------------------------------------------------------------

@app.post("/login")
def login(
    form_data: OAuth2PasswordRequestForm = Depends(),
    db: Session = Depends(get_db),
):
    user = db.query(User).filter(User.uname == form_data.username).first()
    if user is None or not password_hasher.verify(
        form_data.password, user.password_hash
    ):
        raise HTTPException(status_code=401, detail="Incorrect username or password.")

    return {
        "access_token": create_access_token(user.user_id),
        "token_type": "bearer",
        "user_id": user.user_id,
        "username": user.uname,
    }


@app.get("/me")
def get_me(
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    # Return all houses from the many-to-many table. If an older account has
    # a NULL users.houseid but does have a link, repair its primary house ID.
    links = db.query(UserHouse).filter(
        UserHouse.userid == current_user.user_id
    ).order_by(UserHouse.houseid).all()
    house_ids = [link.houseid for link in links]

    # Repair older accounts where users.houseid was set but the junction row
    # was missing. Never invent a house: it must already exist in houses.
    if current_user.houseid and current_user.houseid not in house_ids:
        existing_house = db.query(House).filter(
            House.houseid == current_user.houseid
        ).first()
        if existing_house:
            db.add(UserHouse(userid=current_user.user_id, houseid=current_user.houseid))
            db.commit()
            house_ids.append(current_user.houseid)

    # Repair older accounts where the junction table has a house but the
    # nullable users.houseid column was left empty.
    if current_user.houseid is None and house_ids:
        current_user.houseid = house_ids[0]
        db.commit()
        db.refresh(current_user)

    return {
        "user_id": current_user.user_id,
        "username": current_user.uname,
        "houseid": current_user.houseid,
        "houses": [{"houseid": house_id} for house_id in house_ids],
    }


@app.get("/houses")
def get_my_houses(
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    links = db.query(UserHouse).filter(
        UserHouse.userid == current_user.user_id
    ).order_by(UserHouse.houseid).all()
    return [{"houseid": link.houseid} for link in links]


@app.post("/houses", status_code=201)
def add_house(
    request: AddHouseRequest,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """Create a new house using the user-entered ID and link it to this user."""
    house_id = request.houseid.strip()
    if not house_id:
        raise HTTPException(status_code=422, detail="House ID cannot be empty.")

    already_linked = db.query(UserHouse).filter(
        UserHouse.userid == current_user.user_id,
        UserHouse.houseid == house_id,
    ).first()
    if already_linked:
        raise HTTPException(status_code=409, detail="This house is already linked to your account.")

    if db.query(House).filter(House.houseid == house_id).first():
        raise HTTPException(status_code=409, detail="This house ID already exists. Enter a different house ID.")

    try:
        db.add(House(houseid=house_id, created_at=datetime.utcnow()))
        db.flush()
        db.add(UserHouse(userid=current_user.user_id, houseid=house_id))
        db.flush()

        # Keep users.houseid as the first/primary house, but do not overwrite
        # it when the user adds their second, third, or later house.
        if current_user.houseid is None:
            current_user.houseid = house_id
            db.flush()

        db.commit()
        db.refresh(current_user)
        return {
            "message": "House created and linked to your account.",
            "user_id": current_user.user_id,
            "primary_houseid": current_user.houseid,
            "added_houseid": house_id,
        }
    except HTTPException:
        db.rollback()
        raise
    except IntegrityError as exc:
        db.rollback()
        logger.exception("Could not add house to account")
        raise HTTPException(status_code=409, detail="House ID conflicts with an existing record.") from exc
    except Exception as exc:
        db.rollback()
        logger.exception("Could not add house to account")
        raise HTTPException(status_code=500, detail="Could not create and link the house.") from exc


@app.post("/save-forecast")
def save_existing_user_forecast(
    request: SaveExistingUserRequest,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    payload = read_forecast_token(request.forecast_token)
    check_house_access(db, current_user.user_id, request.houseid)
    token_user_id = payload.get("personalization_user_id")
    token_houseid = payload.get("personalization_houseid")
    if token_user_id is not None and (
        int(token_user_id) != current_user.user_id or token_houseid != request.houseid
    ):
        raise HTTPException(
            status_code=403,
            detail="This personalized forecast belongs to a different account or house. Please forecast again.",
        )

    try:
        prediction, bill = save_guest_forecast_in_transaction(
            db,
            user=current_user,
            house_id=request.houseid,
            payload=payload,
        )
        db.commit()
        db.refresh(prediction)
        return {
            "message": "Appliance inputs, prediction and model features saved.",
            "prediction_id": prediction.prediction_id,
            "user_id": current_user.user_id,
            "houseid": request.houseid,
            "predicted_kwh": round(float(prediction.predicted_kwh), 4),
            "estimated_bill": round(float(bill), 2),
        }
    except HTTPException:
        db.rollback()
        raise
    except Exception as exc:
        db.rollback()
        logger.exception("Could not save existing user's forecast")
        raise HTTPException(status_code=500, detail="Could not save forecast.") from exc


@app.get("/predictions/{houseid}")
def get_predictions(
    houseid: str,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    check_house_access(db, current_user.user_id, houseid)
    rows = db.query(Prediction).filter(
        Prediction.userid == current_user.user_id,
        Prediction.houseid == houseid,
    ).order_by(Prediction.prediction_date.desc()).all()

    return [
        {
            "prediction_id": row.prediction_id,
            "horizon_hours": row.horizon_hours,
            "predicted_kwh": float(row.predicted_kwh),
            "predicted_bill": (
                float(row.predicted_bill) if row.predicted_bill is not None else None
            ),
            "tariff_per_kwh": (
                float(row.tariff_per_kwh) if row.tariff_per_kwh is not None else None
            ),
            "currency": row.currency,
            "prediction_date": (
                row.prediction_date.isoformat() if row.prediction_date else None
            ),
        }
        for row in rows
    ]

def calculate_monthly_usage_projection(daily_totals, days_in_month: int):
    """Project a house's month from its distinct logged-day totals."""
    logged_days = len(daily_totals)
    month_to_date_kwh = sum(float(value) for value in daily_totals.values())
    average_logged_day_kwh = month_to_date_kwh / logged_days if logged_days else 0.0
    projected_month_kwh = average_logged_day_kwh * days_in_month if logged_days else 0.0
    return {
        "logged_days": logged_days,
        "month_to_date_kwh": month_to_date_kwh,
        "average_logged_day_kwh": average_logged_day_kwh,
        "projected_monthly_kwh": projected_month_kwh,
    }


@app.post("/actual-bills/{houseid}", status_code=201)
def upload_actual_bill(
    houseid: str,
    period_start: date = Form(...),
    period_end: date = Form(...),
    actual_kwh: float = Form(..., gt=0, le=1000000),
    bill_amount: Optional[float] = Form(default=None, ge=0, le=100000000),
    bill_file: UploadFile = File(...),
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """Store a user's bill attachment and the verified billing-period units.

    The user reads the units and dates from the bill and confirms them; this
    first version does not claim to perform OCR automatically.
    """
    check_house_access(db, current_user.user_id, houseid)
    if period_end < period_start:
        raise HTTPException(status_code=400, detail="Billing end date must be on or after the start date.")
    suffix = Path(bill_file.filename or "").suffix.lower()
    if suffix not in {".pdf", ".png", ".jpg", ".jpeg"}:
        raise HTTPException(status_code=400, detail="Upload a PDF, PNG or JPG electricity bill.")
    content = bill_file.file.read(10 * 1024 * 1024 + 1)
    if not content:
        raise HTTPException(status_code=400, detail="The uploaded bill is empty.")
    if len(content) > 10 * 1024 * 1024:
        raise HTTPException(status_code=413, detail="Bill file must be 10 MB or smaller.")

    upload_dir = BASE_DIR / "bill_uploads"
    upload_dir.mkdir(parents=True, exist_ok=True)
    stored_name = f"{current_user.user_id}_{uuid.uuid4().hex}{suffix}"
    stored_path = upload_dir / stored_name
    stored_path.write_bytes(content)
    row = ActualBillConsumption(
        userid=current_user.user_id, houseid=houseid,
        period_start=period_start, period_end=period_end,
        actual_kwh=actual_kwh, bill_amount=bill_amount,
        original_filename=(bill_file.filename or "electricity_bill")[:255],
        stored_filename=stored_name,
    )
    try:
        db.add(row)
        db.commit()
        db.refresh(row)
    except IntegrityError:
        db.rollback()
        stored_path.unlink(missing_ok=True)
        raise HTTPException(status_code=409, detail="A bill for this house and billing period is already saved.")
    return {
        "message": "Actual bill consumption saved successfully.",
        "bill": {
            "bill_id": row.bill_id, "houseid": row.houseid,
            "period_start": row.period_start.isoformat(),
            "period_end": row.period_end.isoformat(),
            "actual_kwh": float(row.actual_kwh),
            "bill_amount": float(row.bill_amount) if row.bill_amount is not None else None,
            "filename": row.original_filename,
        },
    }


@app.get("/actual-bills/{houseid}")
def list_actual_bills(
    houseid: str,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """List actual bill totals and compare them with saved appliance estimates.

    The estimate is based on saved daily appliance usage for the exact bill
    period; it is not represented as a meter reading or an hourly ML forecast.
    """
    check_house_access(db, current_user.user_id, houseid)
    bills = db.query(ActualBillConsumption).filter(
        ActualBillConsumption.userid == current_user.user_id,
        ActualBillConsumption.houseid == houseid,
    ).order_by(ActualBillConsumption.period_start.desc()).all()
    output = []
    for bill in bills:
        estimated_rows = db.query(DailyApplianceUsage).filter(
            DailyApplianceUsage.userid == current_user.user_id,
            DailyApplianceUsage.houseid == houseid,
            DailyApplianceUsage.usage_date >= bill.period_start,
            DailyApplianceUsage.usage_date <= bill.period_end,
        ).all()
        estimated_kwh = sum(float(item.daily_kwh) for item in estimated_rows)
        actual = float(bill.actual_kwh)
        output.append({
            "bill_id": bill.bill_id,
            "period_start": bill.period_start.isoformat(),
            "period_end": bill.period_end.isoformat(),
            "actual_kwh": round(actual, 3),
            "bill_amount": float(bill.bill_amount) if bill.bill_amount is not None else None,
            "filename": bill.original_filename,
            "saved_usage_estimate_kwh": round(estimated_kwh, 3) if estimated_rows else None,
            "difference_kwh": round(actual - estimated_kwh, 3) if estimated_rows else None,
        })
    return {"houseid": houseid, "bills": output}


@app.get("/monthly-usage/{houseid}")
def get_monthly_usage(
    houseid: str,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """Return this house's month-to-date usage and a daily-pattern projection.

    Only explicitly saved forecasts create/update daily usage rows. The
    projection treats the average of logged days as a representative daily
    schedule for the rest of the month; it is an estimate, not meter data.
    """
    check_house_access(db, current_user.user_id, houseid)
    today = date.today()
    month_start = today.replace(day=1)
    if today.month == 12:
        next_month = date(today.year + 1, 1, 1)
    else:
        next_month = date(today.year, today.month + 1, 1)
    days_in_month = (next_month - month_start).days

    rows = db.query(DailyApplianceUsage).filter(
        DailyApplianceUsage.userid == current_user.user_id,
        DailyApplianceUsage.houseid == houseid,
        DailyApplianceUsage.usage_date >= month_start,
        DailyApplianceUsage.usage_date < next_month,
    ).order_by(DailyApplianceUsage.usage_date, DailyApplianceUsage.aname).all()

    daily_totals = {}
    appliance_totals = {}
    for row in rows:
        key = row.usage_date.isoformat()
        daily_totals[key] = daily_totals.get(key, 0.0) + float(row.daily_kwh)
        appliance_totals[row.aname] = appliance_totals.get(row.aname, 0.0) + float(row.daily_kwh)

    projection = calculate_monthly_usage_projection(daily_totals, days_in_month)
    logged_days = projection["logged_days"]
    month_to_date_kwh = projection["month_to_date_kwh"]
    average_logged_day_kwh = projection["average_logged_day_kwh"]
    projected_month_kwh = projection["projected_monthly_kwh"]
    # Energy-only estimate. Fixed/customer charges are shown separately by
    # the existing bill-estimate endpoint and are not part of this projection.
    bill_details = calculate_telangan_domestic_bill(projected_month_kwh, 0.0)

    return {
        "houseid": houseid,
        "month": today.strftime("%Y-%m"),
        "month_to_date_kwh": round(month_to_date_kwh, 4),
        "logged_days": logged_days,
        "average_logged_day_kwh": round(average_logged_day_kwh, 4),
        "projected_monthly_kwh": round(projected_month_kwh, 2),
        "projected_energy_charge": round(float(bill_details["energy_charge"]), 2),
        "currency": CURRENCY,
        "daily_usage": [
            {"date": day, "kwh": round(value, 4)}
            for day, value in sorted(daily_totals.items())
        ],
        "appliance_usage": [
            {"appliance_name": name, "month_to_date_kwh": round(value, 4)}
            for name, value in sorted(appliance_totals.items())
        ],
        "note": (
            "Estimate based on days with saved usage records. The average of logged "
            "days is projected across the full month. For an accurate utility bill, "
            "use meter readings; fixed/customer charges, duty and FSA/FCA are not included."
        ),
    }

