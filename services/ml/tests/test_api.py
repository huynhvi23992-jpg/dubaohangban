import os

import great_expectations as gx
import pandas as pd
import pytest
from fastapi.testclient import TestClient

from app import storage
from app.main import app
from app.schemas import ModelSpec
from app.training import train

TOKEN = os.environ["ML_SERVICE_TOKEN"]
H = {"Authorization": f"Bearer {TOKEN}"}


@pytest.fixture(scope="module")
def client():
    with TestClient(app) as c:
        yield c


def test_health_and_metrics_are_public(client):
    assert client.get("/health").json() == {"status": "ok"}
    assert "mf_ml_requests_total" in client.get("/metrics").text


def test_internal_routes_require_token(client):
    assert client.post("/v1/profile", json={}).status_code == 401
    assert client.post("/v1/profile", json={}, headers={"Authorization": "Bearer wrong"}).status_code == 401


def test_profile_endpoint_and_path_traversal(client, churn_df, write_csv):
    uri = write_csv(churn_df, "api/churn.csv")
    r = client.post("/v1/profile", json={"dataset": {"uri": uri, "format": "csv"}, "targetColumn": "churned"}, headers=H)
    assert r.status_code == 200, r.text
    assert r.json()["rowCount"] == len(churn_df)
    assert r.headers["x-correlation-id"]
    bad = client.post("/v1/profile", json={"dataset": {"uri": "file:///etc/passwd", "format": "csv"}}, headers=H)
    assert bad.status_code == 403
    traversal = client.post("/v1/profile", json={"dataset": {"uri": f"{uri}/../../x", "format": "csv"}}, headers=H)
    assert traversal.status_code == 422


def test_predict_codegen_and_sandbox_endpoints(client, regression_df, storage_root):
    spec = ModelSpec.model_validate({"problemType": "regression", "objective": "giá nhà", "target": "price", "candidates": [{"algorithm": "ridge"}], "metrics": {"primary": "rmse"}, "tuning": {"strategy": "none"}})
    out = train(regression_df, spec)
    uri = f"file://{storage_root}/api/model.joblib"
    sha = storage.write_bytes(uri, out.bundle_bytes)
    r = client.post("/v1/predict", json={"artifactUri": uri, "artifactSha256": sha, "records": [{"area": 80, "rooms": 3, "city": "HCM"}]}, headers=H)
    assert r.status_code == 200 and r.json()["predictions"][0]["value"] > 0
    r = client.post("/v1/predict", json={"artifactUri": uri, "artifactSha256": sha, "records": [{"area": "abc"}]}, headers=H)
    assert r.status_code == 422 and r.json()["error"] == "invalid_input"
    r = client.post("/v1/drift", json={"artifactUri": uri, "artifactSha256": sha, "records": regression_df.head(200).to_dict("records")}, headers=H)
    assert r.status_code == 200 and r.json()["datasetDrift"] is False
    r = client.post("/v1/codegen", json={"spec": spec.model_dump(), "results": out.result, "modelName": "Giá nhà"}, headers=H)
    assert {"train.py", "model_card.md", "evaluation_report.md", "deployment.yaml"} <= set(r.json())
    assert client.post("/v1/sandbox/validate", json={"code": "import os\ndef transform(df): return df"}, headers=H).status_code == 422


def test_spec_rejects_unknown_algorithm(client):
    with pytest.raises(ValueError):
        ModelSpec.model_validate({"problemType": "regression", "objective": "x", "target": "y", "candidates": [{"algorithm": "kmeans"}], "metrics": {"primary": "rmse"}})


def test_great_expectations_on_prediction_output(regression_df):
    """Data contract on batch-prediction output: no nulls, finite, plausible range."""
    spec = ModelSpec.model_validate({"problemType": "regression", "objective": "x", "target": "price", "candidates": [{"algorithm": "ridge"}], "metrics": {"primary": "rmse"}, "tuning": {"strategy": "none"}})
    out = train(regression_df, spec)
    import io

    import joblib

    pipe = joblib.load(io.BytesIO(out.bundle_bytes))["pipeline"]
    df = regression_df.drop(columns=["price"]).copy()
    df["prediction"] = pipe.predict(df)
    ctx = gx.get_context(mode="ephemeral")
    batch = ctx.data_sources.add_pandas("p").add_dataframe_asset("preds").add_batch_definition_whole_dataframe("all").get_batch(batch_parameters={"dataframe": pd.DataFrame(df)})
    assert batch.validate(gx.expectations.ExpectColumnValuesToNotBeNull(column="prediction")).success
    assert batch.validate(gx.expectations.ExpectColumnValuesToBeBetween(column="prediction", min_value=-5000, max_value=20000)).success
