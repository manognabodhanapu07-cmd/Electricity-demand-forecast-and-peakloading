"""
PeakWise database configuration and SQLAlchemy models.

This file maps the EXISTING MySQL tables. It does not create, drop,
or migrate tables. Run your SQL changes separately in MySQL.

Current schema expected:
- users.user_id INT primary key; users.houseid VARCHAR(50) nullable
- houses.houseid VARCHAR(50) primary key (user enters this ID)
- user_houses(userid INT, houseid VARCHAR(50))
- readings.userid INT, readings.houseid VARCHAR(50)
- predictions.userid INT, predictions.houseid VARCHAR(50)
- model_storage.userid INT, model_storage.houseid VARCHAR(50)
"""

import os
from datetime import datetime

from sqlalchemy import (
    Boolean,
    CheckConstraint,
    Column,
    Date,
    DateTime,
    DECIMAL,
    ForeignKey,
    Integer,
    BigInteger,
    String,
    UniqueConstraint,
    Index,
    create_engine,
)
from sqlalchemy.orm import declarative_base, sessionmaker
from sqlalchemy.engine import URL


DB_HOST = os.getenv("DB_HOST", "localhost")
DB_PORT = int(os.getenv("DB_PORT", "3306"))
DB_USER = os.getenv("DB_USER", "root")
DB_PASSWORD = os.getenv("DB_PASSWORD", "manogna@123")
DB_NAME = os.getenv("DB_NAME", "peakwise_db")

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
DB_SSL_CA = os.path.join(BASE_DIR, "isrgrootx1.pem")




DATABASE_URL = URL.create(
    drivername="mysql+pymysql",
    username=DB_USER,
    password=DB_PASSWORD,
    host=DB_HOST,
    port=DB_PORT,
    database=DB_NAME,
    query={"charset": "utf8mb4"},
)

engine = create_engine(
    DATABASE_URL,
    connect_args={
        "ssl": {
            "ca": DB_SSL_CA
        }
    },
    pool_pre_ping=True,
    pool_recycle=3600,
    future=True,
)

SessionLocal = sessionmaker(
    bind=engine,
    autocommit=False,
    autoflush=False,
    expire_on_commit=False,
    future=True,
)

Base = declarative_base()


class User(Base):
    __tablename__ = "users"

    user_id = Column(Integer, primary_key=True, autoincrement=True)
    uname = Column(String(100), nullable=False, unique=True)
    password_hash = Column(String(255), nullable=False)
    created_at = Column(DateTime, default=datetime.utcnow)
    houseid = Column(
        String(50),
        ForeignKey("houses.houseid", name="fk_users_house"),
        nullable=True,
    )


class House(Base):
    __tablename__ = "houses"

    # The current live database defines this as VARCHAR(50), not AUTO_INCREMENT.
    houseid = Column(String(50), primary_key=True)
    created_at = Column(DateTime, default=datetime.utcnow)


class UserHouse(Base):
    __tablename__ = "user_houses"

    userid = Column(
        Integer,
        ForeignKey("users.user_id", ondelete="CASCADE"),
        primary_key=True,
        nullable=False,
    )
    houseid = Column(
        String(50),
        ForeignKey("houses.houseid", ondelete="CASCADE"),
        primary_key=True,
        nullable=False,
    )


class Appliance(Base):
    __tablename__ = "appliances"

    aname = Column(String(100), primary_key=True)
    avg_power_watts = Column(DECIMAL(10, 2), nullable=False)


class Reading(Base):
    __tablename__ = "readings"

    reading_id = Column(BigInteger, primary_key=True, autoincrement=True)
    userid = Column(
        Integer,
        ForeignKey("users.user_id", ondelete="CASCADE"),
        nullable=False,
    )
    houseid = Column(
        String(50),
        ForeignKey("houses.houseid", ondelete="CASCADE"),
        nullable=False,
    )
    aname = Column(
        String(100),
        ForeignKey("appliances.aname"),
        nullable=False,
    )
    usage_hours = Column(DECIMAL(6, 2), nullable=False)
    number_of_appliances = Column(Integer, nullable=False, default=1)
    created_at = Column(DateTime, default=datetime.utcnow)


class Prediction(Base):
    __tablename__ = "predictions"
    __table_args__ = (
        CheckConstraint(
            "horizon_hours IN (1, 12, 24)",
            name="predictions_chk_1",
        ),
    )

    prediction_id = Column(BigInteger, primary_key=True, autoincrement=True)
    userid = Column(
        Integer,
        ForeignKey("users.user_id", ondelete="CASCADE"),
        nullable=False,
    )
    houseid = Column(
        String(50),
        ForeignKey("houses.houseid", ondelete="CASCADE"),
        nullable=False,
    )
    horizon_hours = Column(Integer, nullable=False)
    predicted_kwh = Column(DECIMAL(10, 4), nullable=False)
    predicted_bill = Column(DECIMAL(10, 2), nullable=True)
    tariff_per_kwh = Column(DECIMAL(10, 4), nullable=True)
    currency = Column(String(10), default="INR")
    prediction_date = Column(DateTime, default=datetime.utcnow)


class ModelStorage(Base):
    __tablename__ = "model_storage"

    storage_id = Column(BigInteger, primary_key=True, autoincrement=True)
    userid = Column(
        Integer,
        ForeignKey("users.user_id", ondelete="CASCADE"),
        nullable=False,
    )
    houseid = Column(
        String(50),
        ForeignKey("houses.houseid", ondelete="CASCADE"),
        nullable=False,
    )
    prediction_id = Column(
        BigInteger,
        ForeignKey("predictions.prediction_id", ondelete="SET NULL"),
        nullable=True,
    )
    hour = Column(Integer, nullable=True)
    weekday = Column(Integer, nullable=True)
    is_weekend = Column(Boolean, nullable=True)
    month = Column(Integer, nullable=True)
    lag_1 = Column(DECIMAL(10, 4), nullable=True)
    lag_24 = Column(DECIMAL(10, 4), nullable=True)
    lag_168 = Column(DECIMAL(10, 4), nullable=True)
    rolling_mean_24 = Column(DECIMAL(10, 4), nullable=True)
    rolling_mean_168 = Column(DECIMAL(10, 4), nullable=True)
    rolling_std_24 = Column(DECIMAL(10, 4), nullable=True)
    total_appliance_consumption = Column(DECIMAL(10, 4), nullable=True)
    created_at = Column(DateTime, default=datetime.utcnow)



class DailyApplianceUsage(Base):
    __tablename__ = "daily_appliance_usage"
    __table_args__ = (
        UniqueConstraint(
            "userid", "houseid", "aname", "usage_date",
            name="uq_daily_usage",
        ),
        Index("idx_daily_usage_house_date", "userid", "houseid", "usage_date"),
    )

    usage_id = Column(BigInteger, primary_key=True, autoincrement=True)
    userid = Column(Integer, ForeignKey("users.user_id", ondelete="CASCADE"), nullable=False)
    houseid = Column(String(50), ForeignKey("houses.houseid", ondelete="CASCADE"), nullable=False)
    aname = Column(String(100), ForeignKey("appliances.aname"), nullable=False)
    usage_date = Column(Date, nullable=False)
    number_of_appliances = Column(Integer, nullable=False)
    usage_hours = Column(DECIMAL(6, 2), nullable=False)
    avg_power_watts = Column(DECIMAL(10, 2), nullable=False)
    daily_kwh = Column(DECIMAL(10, 4), nullable=False)
    created_at = Column(DateTime, default=datetime.utcnow)
    updated_at = Column(DateTime, default=datetime.utcnow, onupdate=datetime.utcnow)


class ActualBillConsumption(Base):
    __tablename__ = "actual_bill_consumption"
    __table_args__ = (
        UniqueConstraint(
            "userid", "houseid", "period_start", "period_end",
            name="uq_actual_bill_period",
        ),
        Index("idx_actual_bill_house_period", "userid", "houseid", "period_start"),
    )

    bill_id = Column(BigInteger, primary_key=True, autoincrement=True)
    userid = Column(Integer, ForeignKey("users.user_id", ondelete="CASCADE"), nullable=False)
    houseid = Column(String(50), ForeignKey("houses.houseid", ondelete="CASCADE"), nullable=False)
    period_start = Column(Date, nullable=False)
    period_end = Column(Date, nullable=False)
    actual_kwh = Column(DECIMAL(10, 3), nullable=False)
    bill_amount = Column(DECIMAL(10, 2), nullable=True)
    original_filename = Column(String(255), nullable=False)
    stored_filename = Column(String(255), nullable=False)
    uploaded_at = Column(DateTime, default=datetime.utcnow)


def get_db():
    """FastAPI dependency: provide one database session per request."""
    db = SessionLocal()
    try:
        yield db
    finally:
        db.close()
