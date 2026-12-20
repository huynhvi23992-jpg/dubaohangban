import json

import numpy as np
import pandas as pd

from app.profiling import profile_dataframe


def test_profile_detects_quality_issues(churn_df):
    df = churn_df.copy()
    df["leak"] = (df["churned"] == "Yes").astype(int)
    df["churn_flag"] = df["leak"]
    p = profile_dataframe(df, target="churn_flag")
    cols = {c["name"]: c for c in p["columns"]}
    assert p["rowCount"] == len(df)
    assert cols["monthly_charges"]["missing"] == 30
    assert cols["customer_id"]["semanticType"] == "identifier"
    assert cols["signup_date"]["semanticType"] == "datetime"
    codes = {w["code"] for w in p["warnings"]}
    assert "leakage" in codes
    assert "identifier" in codes
    assert 0 <= p["qualityScore"] <= 100
    json.dumps(p)  # must be JSON-serializable (no NaN / numpy types)


def test_profile_imbalance_and_duplicates():
    df = pd.DataFrame({"x": np.arange(200) % 7, "y": ["a"] * 190 + ["b"] * 10})
    df = pd.concat([df, df.head(20)])
    p = profile_dataframe(df, target="y")
    codes = {w["code"] for w in p["warnings"]}
    assert {"imbalance", "duplicates"} <= codes
    assert any(r["step"] == "class_weight" for r in p["recommendations"])


def test_missing_target_is_reported(churn_df):
    p = profile_dataframe(churn_df, target="does_not_exist")
    assert any(w["code"] == "target_not_found" for w in p["warnings"])
