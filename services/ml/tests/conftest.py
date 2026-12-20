import os
import tempfile
from pathlib import Path

import numpy as np
import pandas as pd
import pytest

ROOT = Path(tempfile.mkdtemp(prefix="mf-test-"))
os.environ["ML_LOCAL_STORAGE_ROOT"] = str(ROOT)
os.environ["ML_SERVICE_TOKEN"] = "test-token-" + "x" * 32
os.environ["NODE_ENV"] = "test"


@pytest.fixture(scope="session")
def storage_root() -> Path:
    return ROOT


def make_churn(n: int = 600, seed: int = 0) -> pd.DataFrame:
    rng = np.random.default_rng(seed)
    tenure = rng.integers(1, 72, n)
    monthly = rng.normal(70, 25, n).round(2)
    contract = rng.choice(["month", "one_year", "two_year"], n, p=[0.55, 0.25, 0.2])
    support = rng.integers(0, 8, n)
    logit = -1.2 - 0.04 * tenure + 0.02 * (monthly - 70) + 1.4 * (contract == "month") + 0.25 * support
    churn = rng.random(n) < 1 / (1 + np.exp(-logit))
    df = pd.DataFrame(
        {
            "customer_id": [f"C{i:05d}" for i in range(n)],
            "tenure": tenure,
            "monthly_charges": monthly,
            "contract": contract,
            "support_calls": support,
            "signup_date": pd.date_range("2022-01-01", periods=n, freq="D").astype(str),
            "churned": np.where(churn, "Yes", "No"),
        }
    )
    df.loc[rng.choice(n, 30, replace=False), "monthly_charges"] = np.nan
    return df


def make_regression(n: int = 400, seed: int = 1) -> pd.DataFrame:
    rng = np.random.default_rng(seed)
    area = rng.uniform(30, 200, n)
    rooms = rng.integers(1, 6, n)
    city = rng.choice(["HN", "HCM", "DN"], n)
    price = 20 * area + 150 * rooms + np.where(city == "HCM", 800, 0) + rng.normal(0, 120, n)
    return pd.DataFrame({"area": area, "rooms": rooms, "city": city, "price": price})


@pytest.fixture
def churn_df() -> pd.DataFrame:
    return make_churn()


@pytest.fixture
def regression_df() -> pd.DataFrame:
    return make_regression()


@pytest.fixture
def write_csv(storage_root):
    def _write(df: pd.DataFrame, name: str) -> str:
        path = storage_root / name
        path.parent.mkdir(parents=True, exist_ok=True)
        df.to_csv(path, index=False)
        return f"file://{path}"

    return _write
