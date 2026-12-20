import numpy as np
import pandas as pd
import pytest

from app import serving, storage
from app.schemas import ModelSpec
from app.training import Cancelled, train


def _spec(**kw) -> ModelSpec:
    base = {"objective": "test", "tuning": {"strategy": "none", "cvFolds": 3}}
    base.update(kw)
    return ModelSpec.model_validate(base)


def _deploy(out, storage_root, name):
    uri = f"file://{storage_root}/{name}/model.joblib"
    sha = storage.write_bytes(uri, out.bundle_bytes)
    return uri, sha


def test_classification_end_to_end(churn_df, storage_root):
    spec = _spec(
        problemType="classification",
        target="churned",
        candidates=[{"algorithm": "logistic_regression"}, {"algorithm": "random_forest", "params": {"n_estimators": 50}}, {"algorithm": "lightgbm", "params": {"n_estimators": 50}}],
        metrics={"primary": "f1", "additional": ["roc_auc"]},
        preprocessing={"imbalance": "class_weight"},
    )
    events = []
    out = train(churn_df, spec, lambda p, m, e=None: events.append((p, m)))
    r = out.result
    assert r["best"]["algorithm"] in {"logistic_regression", "random_forest", "lightgbm"}
    assert all(c["status"] == "ok" for c in r["candidates"])
    assert r["best"]["confusionMatrix"]["labels"] == ["No", "Yes"]
    assert 0 <= r["best"]["testMetrics"]["roc_auc"] <= 1
    assert r["dataSplit"]["test"] > 0 and r["dataSplit"]["validation"] > 0
    assert "customer_id" in r["signature"]["droppedColumns"]  # identifier removed
    assert events and events[-1][0] >= 0.9

    uri, sha = _deploy(out, storage_root, "clf")
    pred = serving.predict(uri, sha, [{"tenure": 2, "monthly_charges": 99.0, "contract": "month", "support_calls": 6, "signup_date": "2024-02-01"}, {"tenure": 70, "contract": "unknown_value"}])
    assert len(pred["predictions"]) == 2
    probs = pred["predictions"][0]["probabilities"]
    assert set(probs) == {"No", "Yes"} and abs(sum(probs.values()) - 1) < 1e-6


def test_training_is_reproducible(churn_df):
    spec = _spec(problemType="classification", target="churned", candidates=[{"algorithm": "random_forest", "params": {"n_estimators": 30}}], metrics={"primary": "f1"})
    a = train(churn_df, spec).result["best"]["testMetrics"]
    b = train(churn_df, spec).result["best"]["testMetrics"]
    assert a == b


@pytest.mark.parametrize("strategy", ["grid", "random", "bayesian"])
def test_tuning_strategies(regression_df, strategy):
    spec = _spec(
        problemType="regression",
        target="price",
        candidates=[{"algorithm": "ridge"}],
        metrics={"primary": "rmse"},
        tuning={"strategy": strategy, "maxTrials": 4, "cvFolds": 3},
    )
    r = train(regression_df, spec).result
    assert r["best"]["algorithm"] == "ridge"
    assert "alpha" in r["best"]["params"]
    assert r["best"]["testMetrics"]["r2"] > 0.8


def test_regression_picks_lowest_rmse(regression_df, storage_root):
    spec = _spec(problemType="regression", target="price", candidates=[{"algorithm": "linear_regression"}, {"algorithm": "knn", "params": {"n_neighbors": 50}}], metrics={"primary": "rmse"})
    r = train(regression_df, spec).result
    ok = [c for c in r["candidates"] if c["status"] == "ok"]
    best_rmse = min(c["metrics"]["rmse"] for c in ok)
    assert r["best"]["validationMetrics"]["rmse"] == best_rmse
    out = train(regression_df, spec)
    uri, sha = _deploy(out, storage_root, "reg")
    with pytest.raises(serving.InputValidationError):
        serving.predict(uri, sha, [{"area": "not-a-number", "rooms": 2, "city": "HN"}])
    with pytest.raises(serving.IntegrityError):
        serving.predict(uri, "0" * 64, [{"area": 50}])


def test_text_classification():
    rng = np.random.default_rng(0)
    pos = ["sản phẩm rất tốt giao hàng nhanh", "chất lượng tuyệt vời sẽ mua lại", "rất hài lòng đóng gói đẹp"]
    neg = ["hàng lỗi giao chậm thất vọng", "chất lượng kém không như mô tả", "đóng gói tệ sản phẩm hỏng"]
    texts = [rng.choice(pos) + f" {i}" for i in range(80)] + [rng.choice(neg) + f" {i}" for i in range(80)]
    df = pd.DataFrame({"review": texts, "label": ["pos"] * 80 + ["neg"] * 80})
    spec = _spec(problemType="text_classification", target="label", textColumn="review", candidates=[{"algorithm": "naive_bayes"}, {"algorithm": "linear_svc_text"}], metrics={"primary": "f1"})
    r = train(df, spec).result
    assert r["best"]["testMetrics"]["f1"] > 0.9


def test_timeseries_forecast(storage_root):
    t = pd.date_range("2023-01-01", periods=200, freq="D")
    y = 100 + 10 * np.sin(np.arange(200) * 2 * np.pi / 7) + np.arange(200) * 0.2
    df = pd.DataFrame({"date": t.astype(str), "sales": y})
    spec = _spec(problemType="timeseries_forecasting", target="sales", timeColumn="date", forecastHorizon=7, candidates=[{"algorithm": "lag_gradient_boosting"}, {"algorithm": "ridge"}], metrics={"primary": "mae"}, split={"strategy": "time"})
    out = train(df, spec)
    assert out.result["best"]["testMetrics"]["mae"] < 10
    uri, sha = _deploy(out, storage_root, "ts")
    fc = serving.predict(uri, sha, [{"horizon": 7}])["predictions"]
    assert len(fc) == 7 and fc[0]["date"].startswith("2023-07-20")


def test_clustering_and_anomaly(regression_df, storage_root):
    spec = _spec(problemType="clustering", candidates=[{"algorithm": "kmeans"}], metrics={"primary": "silhouette"}, tuning={"strategy": "random"})
    r = train(regression_df.drop(columns=["price"]), spec).result
    assert len(r["candidates"]) == 9 and r["best"]["testMetrics"]["silhouette"] > 0

    data = regression_df.copy()
    data.loc[:4, "area"] = 5000
    spec = _spec(problemType="anomaly_detection", candidates=[{"algorithm": "isolation_forest", "params": {"contamination": 0.02}}], metrics={"primary": "anomaly_rate"})
    out = train(data, spec)
    uri, sha = _deploy(out, storage_root, "anom")
    preds = serving.predict(uri, sha, [{"area": 9000, "rooms": 3, "city": "HN", "price": 1}])["predictions"]
    assert preds[0]["anomaly"] is True


def test_recommendation(storage_root):
    rng = np.random.default_rng(0)
    rows = []
    for u in range(150):
        group = u % 3
        items = rng.choice(range(group * 20, group * 20 + 20), 8, replace=False)
        rows += [{"user": f"u{u}", "item": f"i{i}"} for i in items]
    df = pd.DataFrame(rows)
    spec = _spec(problemType="recommendation", userColumn="user", itemColumn="item", candidates=[{"algorithm": "item_knn", "params": {"k": 20, "top_n": 5}}], metrics={"primary": "precision_at_k"})
    out = train(df, spec)
    assert out.result["best"]["testMetrics"]["precision_at_k"] > 0.05
    uri, sha = _deploy(out, storage_root, "rec")
    recs = serving.predict(uri, sha, [{"user": "u0"}, {"user": "new-user"}])["predictions"]
    assert all(int(r["item"][1:]) < 20 for r in recs[0]["items"])
    assert recs[1]["items"][0]["reason"] == "popular"


def test_cancellation(churn_df):
    spec = _spec(problemType="classification", target="churned", candidates=[{"algorithm": "logistic_regression"}], metrics={"primary": "f1"})
    with pytest.raises(Cancelled):
        train(churn_df, spec, should_cancel=lambda: True)


def test_failed_candidate_does_not_abort_run(churn_df):
    spec = _spec(problemType="classification", target="churned", candidates=[{"algorithm": "logistic_regression", "params": {"penalty": "invalid"}}, {"algorithm": "random_forest", "params": {"n_estimators": 20}}], metrics={"primary": "f1"})
    r = train(churn_df, spec).result
    statuses = {c["algorithm"]: c["status"] for c in r["candidates"]}
    assert statuses == {"logistic_regression": "failed", "random_forest": "ok"}


def test_unsafe_params_are_dropped():
    from app.algorithms import sanitize_params

    assert sanitize_params("random_forest", {"n_estimators": 10**9, "__class__": "x", "n_jobs": 999}) == {"n_estimators": 2000}
