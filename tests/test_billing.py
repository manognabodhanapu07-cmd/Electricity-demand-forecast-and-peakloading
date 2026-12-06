from pathlib import Path

# Load only the pure calculation functions from main.py's AST. This keeps
# unit tests independent of FastAPI/JWT/MySQL packages and never opens a DB.
import ast
import numpy as np

BACKEND_DIR = Path(__file__).resolve().parents[1] / "backend"
BACKEND_MAIN = BACKEND_DIR / "main.py"
source = BACKEND_MAIN.read_text(encoding="utf-8")
module_ast = ast.parse(source, filename=str(BACKEND_MAIN))
required = {
    "calculate_monthly_usage_projection",
    "calculate_predicted_consumption_cost",
    "calculate_telangan_domestic_bill",
    "merge_personal_model_history",
}
function_nodes = [
    node for node in module_ast.body
    if isinstance(node, ast.FunctionDef) and node.name in required
]
assert {node.name for node in function_nodes} == required
namespace = {"CURRENCY": "INR", "TARIFF_VERSION": "Telangana LT-I Domestic FY 2026-27", "np": np}
exec(compile(ast.Module(body=function_nodes, type_ignores=[]), str(BACKEND_MAIN), "exec"), namespace)
calculate_monthly_usage_projection = namespace["calculate_monthly_usage_projection"]
calculate_predicted_consumption_cost = namespace["calculate_predicted_consumption_cost"]
calculate_telangan_domestic_bill = namespace["calculate_telangan_domestic_bill"]
merge_personal_model_history = namespace["merge_personal_model_history"]

def test_single_logged_day_projects_across_december():
    result = calculate_monthly_usage_projection({"2026-12-06": 0.375}, 31)
    assert result["logged_days"] == 1
    assert result["month_to_date_kwh"] == 0.375
    assert result["average_logged_day_kwh"] == 0.375
    assert round(result["projected_monthly_kwh"], 2) == 11.62


def test_multiple_logged_days_use_distinct_day_average():
    result = calculate_monthly_usage_projection(
        {"2026-12-05": 0.375, "2026-12-06": 0.75}, 31
    )
    assert result["logged_days"] == 2
    assert result["month_to_date_kwh"] == 1.125
    assert result["average_logged_day_kwh"] == 0.5625
    assert result["projected_monthly_kwh"] == 17.4375


def test_no_logged_usage_projects_zero():
    result = calculate_monthly_usage_projection({}, 31)
    assert result["logged_days"] == 0
    assert result["projected_monthly_kwh"] == 0


def test_sample_bill_components_add_to_sample_total():
    # Arithmetic validation of the user-provided reference bill only. This is
    # not treated as the backend's energy-only tariff calculation.
    sample_total = 781 + 50 + 90 + 11.46 - 0.46
    assert round(sample_total, 2) == 932.00


def test_predicted_consumption_cost_is_energy_only():
    result = calculate_predicted_consumption_cost(11.625, 0.4993)
    assert result["predicted_kwh_for_target_hour"] == 0.4993
    assert result["predicted_bill"] == round(0.4993 * 1.95, 2)
    assert "Monthly fixed and customer charges are excluded" in result["billing_basis"]


def test_bill_estimate_returns_separate_bill_components():
    result = calculate_telangan_domestic_bill(191, 5)
    assert result["energy_charge"] == 776.8
    assert result["fixed_charge"] == 50.0
    assert result["customer_charge"] == 90.0
    assert result["estimated_bill"] == 916.8
    assert result["electricity_duty_included"] is False
    assert result["fsa_fca_included"] is False


def _base_model_features():
    return {
        "hour": 10, "weekday": 1, "is_weekend": 0, "month": 12,
        "lag_1": 1.0, "lag_24": 2.0, "lag_168": 3.0,
        "rolling_mean_24": 1.5, "rolling_mean_168": 2.5,
        "rolling_std_24": 0.4, "total_appliance_consumption": 900.0,
    }


def test_registered_user_saved_model_history_changes_prediction_features():
    rows = [{
        "lag_1": 2.0, "lag_24": 4.0, "lag_168": 6.0,
        "rolling_mean_24": 3.0, "rolling_mean_168": 5.0,
        "rolling_std_24": 0.8, "total_appliance_consumption": 500.0,
    }]
    result, info = merge_personal_model_history(_base_model_features(), rows, 1000.0)
    assert info["mode"] == "csv_plus_registered_user_history"
    assert info["records_used"] == 1
    assert info["history_weight"] == 0.05
    assert result["lag_1"] == 1.05
    assert result["total_appliance_consumption"] == 975.0


def test_personal_history_weight_grows_and_is_capped():
    row = {
        "lag_1": 2.0, "lag_24": 2.0, "lag_168": 2.0,
        "rolling_mean_24": 2.0, "rolling_mean_168": 2.0,
        "rolling_std_24": 0.8, "total_appliance_consumption": 600.0,
    }
    result, info = merge_personal_model_history(_base_model_features(), [row] * 12, 1000.0)
    assert info["records_used"] == 12
    assert info["history_weight"] == 0.35
    assert result["total_appliance_consumption"] == 860.0


def test_guest_or_new_user_uses_csv_baseline_without_personal_records():
    base = _base_model_features()
    result, info = merge_personal_model_history(base, [], 700.0)
    assert info["mode"] == "csv_only"
    assert info["records_used"] == 0
    assert result["lag_1"] == base["lag_1"]
    assert result["total_appliance_consumption"] == 700.0


def test_forecast_history_query_is_scoped_to_user_and_selected_house():
    forecast_source = next(
        node for node in module_ast.body
        if isinstance(node, ast.FunctionDef) and node.name == "create_forecast"
    )
    source_text = ast.get_source_segment(source, forecast_source)
    assert "ModelStorage.userid == current_user.user_id" in source_text
    assert "ModelStorage.houseid == selected_house" in source_text
    assert "merge_personal_model_history" in source_text
