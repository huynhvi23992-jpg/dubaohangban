"""Training engine: builds pipelines from a validated ModelSpec, tunes, evaluates and packages the best model.

The engine is deterministic for a given (spec, dataset, seed). AI never injects code here –
it only selects allow-listed options in the ModelSpec.
"""

from __future__ import annotations

import io
import platform
import time
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Any, Callable, Optional

import joblib
import numpy as np
import pandas as pd
import sklearn
from sklearn.base import clone
from sklearn.model_selection import GridSearchCV, KFold, RandomizedSearchCV, StratifiedKFold, TimeSeriesSplit, cross_val_score
from sklearn.pipeline import Pipeline
from sklearn.preprocessing import LabelEncoder

from . import algorithms, evaluation, preprocessing
from .drift import build_reference
from .recsys import ItemKNNRecommender, precision_at_k
from .schemas import LOWER_IS_BETTER, ModelSpec

Reporter = Callable[[float, str, Optional[dict[str, Any]]], None]
CancelCheck = Callable[[], bool]


class Cancelled(Exception):
    pass


@dataclass
class TrainOutput:
    result: dict[str, Any]
    bundle_bytes: bytes


def _noop_report(progress: float, message: str, event: Optional[dict[str, Any]] = None) -> None:  # pragma: no cover
    pass


def _better(metric: str, a: Optional[float], b: Optional[float]) -> bool:
    if a is None:
        return False
    if b is None:
        return True
    return a < b if metric in LOWER_IS_BETTER else a > b


def _versions() -> dict[str, str]:
    out = {"python": platform.python_version(), "sklearn": sklearn.__version__, "pandas": pd.__version__, "numpy": np.__version__}
    for mod in ("xgboost", "lightgbm"):
        try:
            out[mod] = __import__(mod).__version__
        except ImportError:
            pass
    return out


# ── time series helpers ────────────────────────────────────────────────────

LAGS = (1, 2, 3, 7, 14)


def make_lag_frame(df: pd.DataFrame, time_col: str, target: str) -> pd.DataFrame:
    out = df[[time_col, target]].copy()
    out[time_col] = pd.to_datetime(out[time_col], errors="coerce", format="mixed")
    out = out.dropna(subset=[time_col]).sort_values(time_col).reset_index(drop=True)
    y = pd.to_numeric(out[target], errors="coerce")
    for lag in LAGS:
        out[f"lag_{lag}"] = y.shift(lag)
    out["rolling_mean_3"] = y.shift(1).rolling(3).mean()
    out["rolling_mean_7"] = y.shift(1).rolling(7).mean()
    out[target] = y
    return out.dropna(subset=[target, "lag_1"]).reset_index(drop=True)


TS_FEATURES = [f"lag_{l}" for l in LAGS] + ["rolling_mean_3", "rolling_mean_7"]


# ── tuning ─────────────────────────────────────────────────────────────────

def _tune(pipe: Pipeline, X, y, candidate, spec: ModelSpec, scorer: str, cv, should_cancel: CancelCheck) -> tuple[Pipeline, dict[str, Any], Optional[float]]:
    strategy = spec.tuning.strategy
    space = algorithms.spec_search_space(candidate.searchSpace, candidate.algorithm, strategy)
    if strategy == "none" or not space:
        pipe.fit(X, y)
        return pipe, {}, None
    prefixed = {f"model__{k}": v for k, v in space.items()}

    if strategy == "grid":
        search = GridSearchCV(pipe, prefixed, scoring=scorer, cv=cv, n_jobs=1, refit=True, error_score=np.nan)
    elif strategy == "random":
        search = RandomizedSearchCV(pipe, prefixed, n_iter=spec.tuning.maxTrials, scoring=scorer, cv=cv, n_jobs=1, refit=True, random_state=spec.split.seed, error_score=np.nan)
    else:
        import optuna

        optuna.logging.set_verbosity(optuna.logging.WARNING)

        def objective(trial: "optuna.Trial") -> float:
            params = {}
            for name, dist in space.items():
                if dist[0] == "categorical":
                    params[name] = trial.suggest_categorical(name, dist[1])
                elif dist[0] == "int":
                    params[name] = trial.suggest_int(name, int(dist[1]), int(dist[2]), log=bool(dist[3]))
                else:
                    params[name] = trial.suggest_float(name, float(dist[1]), float(dist[2]), log=bool(dist[3]))
            trial_pipe = clone(pipe).set_params(**{f"model__{k}": v for k, v in params.items()})
            return float(np.nanmean(cross_val_score(trial_pipe, X, y, scoring=scorer, cv=cv, n_jobs=1)))

        def stop_if_cancelled(study: "optuna.Study", _trial) -> None:
            if should_cancel():
                study.stop()

        study = optuna.create_study(direction="maximize", sampler=optuna.samplers.TPESampler(seed=spec.split.seed))
        study.optimize(objective, n_trials=spec.tuning.maxTrials, timeout=spec.tuning.timeoutSec, callbacks=[stop_if_cancelled])
        if should_cancel():
            raise Cancelled()
        best = clone(pipe).set_params(**{f"model__{k}": v for k, v in study.best_params.items()})
        best.fit(X, y)
        return best, study.best_params, float(study.best_value)

    search.fit(X, y)
    best_params = {k.removeprefix("model__"): (v.item() if hasattr(v, "item") else v) for k, v in search.best_params_.items()}
    return search.best_estimator_, best_params, float(search.best_score_)


# ── supervised (classification / regression / text / timeseries) ──────────

def _train_supervised(df: pd.DataFrame, spec: ModelSpec, report: Reporter, should_cancel: CancelCheck, started: float) -> TrainOutput:
    problem = spec.problemType
    is_clf = problem in ("classification", "text_classification")
    ts = problem == "timeseries_forecasting"

    if ts:
        frame = make_lag_frame(df, spec.timeColumn, spec.target)  # type: ignore[arg-type]
        plan = preprocessing.FeaturePlan(numeric=list(TS_FEATURES), datetime=[spec.timeColumn] if spec.preprocessing.dateFeatures else [])  # type: ignore[list-item]
        spec = spec.model_copy(update={"split": spec.split.model_copy(update={"strategy": "time"})})
    else:
        plan = preprocessing.plan_features(df, spec)
        frame = preprocessing.clean_for_training(df, spec, plan)

    y_raw = frame[spec.target]  # type: ignore[index]
    encoder: Optional[LabelEncoder] = None
    if is_clf:
        encoder = LabelEncoder().fit(y_raw.astype(str))
        y = pd.Series(encoder.transform(y_raw.astype(str)), index=frame.index)
        if len(encoder.classes_) < 2:
            raise ValueError("Biến mục tiêu chỉ có một lớp")
    else:
        y = pd.to_numeric(y_raw, errors="coerce")
        keep = y.notna()
        frame, y = frame[keep], y[keep]

    splits = preprocessing.split_data(frame, spec, plan, y)
    X_train, y_train = splits.X_train, splits.y_train
    if is_clf and spec.preprocessing.imbalance == "undersample":
        X_train, y_train = preprocessing.undersample(X_train, y_train, spec.split.seed)  # type: ignore[arg-type]
    report(0.1, f"Chia dữ liệu: train={len(X_train)}, val={len(splits.X_val)}, test={len(splits.X_test)}", {"type": "split"})

    labels = list(encoder.classes_) if encoder is not None else []
    binary = len(labels) == 2
    scorer = evaluation.sklearn_scorer(spec.metrics.primary, problem, binary)
    folds = spec.tuning.cvFolds
    if ts:
        cv = TimeSeriesSplit(n_splits=folds)
    elif is_clf and y_train.value_counts().min() >= folds:  # type: ignore[union-attr]
        cv = StratifiedKFold(n_splits=folds, shuffle=True, random_state=spec.split.seed)
    else:
        cv = KFold(n_splits=folds, shuffle=True, random_state=spec.split.seed)

    class_weight = "balanced" if spec.preprocessing.imbalance == "class_weight" else None
    spw = None
    if binary and class_weight:
        counts = np.bincount(y_train.to_numpy())  # type: ignore[union-attr]
        spw = float(counts[0] / max(counts[1], 1))

    has_val = len(splits.X_val) > 0
    X_eval, y_eval = (splits.X_val, splits.y_val) if has_val else (splits.X_test, splits.y_test)

    candidates_out: list[dict[str, Any]] = []
    best: Optional[dict[str, Any]] = None
    n = len(spec.candidates)
    for i, cand in enumerate(spec.candidates):
        if should_cancel():
            raise Cancelled()
        if time.time() - started > spec.tuning.timeoutSec * max(n, 1):
            candidates_out.append({"algorithm": cand.algorithm, "status": "skipped", "error": "time budget exceeded"})
            continue
        report(0.1 + 0.75 * i / n, f"Huấn luyện {cand.algorithm} ({i + 1}/{n})", {"type": "candidate_started", "algorithm": cand.algorithm})
        t0 = time.time()
        try:
            if cand.algorithm == "mlp_torch":
                from .deep import torch_available

                if not torch_available():
                    candidates_out.append({"algorithm": cand.algorithm, "status": "skipped", "error": "PyTorch chưa được cài"})
                    continue
            est = algorithms.make_estimator(cand.algorithm, problem, cand.params, seed=spec.split.seed, class_weight=class_weight, scale_pos_weight=spw)
            pipe = Pipeline([("pre", preprocessing.build_preprocessor(plan, spec)), ("model", est)])
            fitted, best_params, cv_score = _tune(pipe, X_train, y_train, cand, spec, scorer, cv, should_cancel)
            preds = fitted.predict(X_eval)
            if is_clf:
                m = evaluation.classification_metrics(y_eval, preds, evaluation.scores_for(fitted, X_eval), labels)
            else:
                m = evaluation.regression_metrics(y_eval, preds)
            entry = {
                "algorithm": cand.algorithm,
                "status": "ok",
                "params": {**algorithms.sanitize_params(cand.algorithm, cand.params), **best_params},
                "cvScore": cv_score,
                "metrics": {k: v for k, v in m.items() if k not in ("confusionMatrix", "rocCurve")},
                "confusionMatrix": m.get("confusionMatrix"),
                "trainingTimeSec": round(time.time() - t0, 3),
                "featureImportance": evaluation.feature_importance(fitted),
            }
            candidates_out.append(entry)
            report(0.1 + 0.75 * (i + 1) / n, f"{cand.algorithm}: {spec.metrics.primary}={m.get(spec.metrics.primary)}", {"type": "candidate_finished", "candidate": entry})
            if best is None or _better(spec.metrics.primary, m.get(spec.metrics.primary), best["metrics"].get(spec.metrics.primary)):
                best = {**entry, "_pipeline": fitted}
        except Cancelled:
            raise
        except Exception as exc:  # noqa: BLE001 - one failing candidate must not kill the run
            candidates_out.append({"algorithm": cand.algorithm, "status": "failed", "error": str(exc)[:500], "trainingTimeSec": round(time.time() - t0, 3)})
            report(0.1 + 0.75 * (i + 1) / n, f"{cand.algorithm} lỗi: {str(exc)[:200]}", {"type": "candidate_failed", "algorithm": cand.algorithm})

    if best is None:
        raise RuntimeError("Không có mô hình ứng viên nào huấn luyện thành công")

    # Refit the winner on train+validation, then report unbiased metrics on the untouched test set.
    report(0.88, f"Huấn luyện lại {best['algorithm']} trên train+validation", {"type": "refit"})
    final = clone(best["_pipeline"])
    X_full = pd.concat([X_train, splits.X_val])
    y_full = pd.concat([y_train, splits.y_val])  # type: ignore[list-item]
    final.fit(X_full, y_full)
    test_pred = final.predict(splits.X_test)
    if is_clf:
        test_metrics = evaluation.classification_metrics(splits.y_test, test_pred, evaluation.scores_for(final, splits.X_test), labels)
    else:
        test_metrics = evaluation.regression_metrics(splits.y_test, test_pred)

    reference = build_reference(X_full, plan.numeric, plan.categorical, final.predict(X_full.head(20_000)))
    signature = {
        "problemType": problem,
        "inputs": [{"name": c, "type": t} for t, cols in (("numeric", plan.numeric), ("categorical", plan.categorical), ("datetime", plan.datetime)) for c in cols]
        + ([{"name": plan.text, "type": "text"}] if plan.text else []),
        "target": spec.target,
        "classes": [str(c) for c in labels] or None,
        "timeseries": {"timeColumn": spec.timeColumn, "target": spec.target, "lags": list(LAGS), "horizon": spec.forecastHorizon} if ts else None,
        "droppedColumns": plan.dropped,
    }
    if ts:
        hist = frame[[spec.timeColumn, spec.target]].tail(max(LAGS) + 7)  # type: ignore[list-item]
        signature["timeseries"]["history"] = {"times": hist[spec.timeColumn].astype(str).tolist(), "values": hist[spec.target].astype(float).tolist()}  # type: ignore[index]
        signature["inputs"] = [{"name": spec.timeColumn, "type": "datetime"}]

    return _package(spec, final, encoder, signature, reference, candidates_out, best, test_metrics, splits, started, report)


# ── unsupervised ───────────────────────────────────────────────────────────

def _train_clustering(df: pd.DataFrame, spec: ModelSpec, report: Reporter, should_cancel: CancelCheck, started: float) -> TrainOutput:
    plan = preprocessing.plan_features(df, spec)
    frame = preprocessing.clean_for_training(df, spec, plan)
    X = frame[plan.inputs]
    candidates_out: list[dict[str, Any]] = []
    best: Optional[dict[str, Any]] = None
    primary = spec.metrics.primary if spec.metrics.primary in ("silhouette", "davies_bouldin") else "silhouette"
    trials: list[tuple[str, dict[str, Any]]] = []
    for c in spec.candidates:
        if c.algorithm == "kmeans" and "n_clusters" not in c.params and spec.tuning.strategy != "none":
            trials += [("kmeans", {**c.params, "n_clusters": k}) for k in range(2, 11)]
        else:
            trials.append((c.algorithm, dict(c.params)))
    for i, (algo, params) in enumerate(trials):
        if should_cancel():
            raise Cancelled()
        t0 = time.time()
        pre = preprocessing.build_preprocessor(plan, spec)
        Xt = pre.fit_transform(X)
        model = algorithms.make_estimator(algo, "clustering", params, seed=spec.split.seed)
        labels = model.fit_predict(Xt)
        m = evaluation.clustering_metrics(Xt, labels)
        entry = {"algorithm": algo, "status": "ok", "params": algorithms.sanitize_params(algo, params), "metrics": m, "trainingTimeSec": round(time.time() - t0, 3), "featureImportance": []}
        candidates_out.append(entry)
        report(0.1 + 0.8 * (i + 1) / len(trials), f"{algo} {params}: {primary}={m.get(primary)}", {"type": "candidate_finished", "candidate": entry})
        if best is None or _better(primary, m.get(primary), best["metrics"].get(primary)):
            best = {**entry, "_pipeline": Pipeline([("pre", pre), ("model", model)])}
    assert best is not None
    reference = build_reference(X, plan.numeric, plan.categorical)
    signature = {"problemType": "clustering", "inputs": [{"name": c, "type": "numeric" if c in plan.numeric else "categorical"} for c in plan.inputs], "target": None, "classes": None, "droppedColumns": plan.dropped}
    return _package(spec, best["_pipeline"], None, signature, reference, candidates_out, best, best["metrics"], None, started, report, rows=len(X))


def _train_anomaly(df: pd.DataFrame, spec: ModelSpec, report: Reporter, should_cancel: CancelCheck, started: float) -> TrainOutput:
    label_col = spec.target
    spec_nt = spec.model_copy(update={"target": None, "excludeColumns": spec.excludeColumns + ([label_col] if label_col else [])})
    plan = preprocessing.plan_features(df, spec_nt)
    frame = preprocessing.clean_for_training(df, spec_nt, plan)
    X = frame[plan.inputs]
    cand = spec.candidates[0]
    t0 = time.time()
    pipe = Pipeline([("pre", preprocessing.build_preprocessor(plan, spec_nt)), ("model", algorithms.make_estimator("isolation_forest", "anomaly_detection", cand.params, seed=spec.split.seed))])
    pipe.fit(X)
    flags = (pipe.predict(X) == -1).astype(int)
    m: dict[str, Any] = {"anomaly_rate": round(float(flags.mean()), 6)}
    if label_col and label_col in frame.columns:
        truth = pd.to_numeric(frame[label_col], errors="coerce").fillna(0).astype(int).clip(0, 1)
        from sklearn.metrics import f1_score, precision_score, recall_score

        m.update(precision=float(precision_score(truth, flags, zero_division=0)), recall=float(recall_score(truth, flags, zero_division=0)), f1=float(f1_score(truth, flags, zero_division=0)))
    entry = {"algorithm": "isolation_forest", "status": "ok", "params": algorithms.sanitize_params("isolation_forest", cand.params), "metrics": m, "trainingTimeSec": round(time.time() - t0, 3), "featureImportance": []}
    report(0.9, f"Isolation Forest: tỉ lệ bất thường {m['anomaly_rate']:.2%}", {"type": "candidate_finished", "candidate": entry})
    signature = {"problemType": "anomaly_detection", "inputs": [{"name": c, "type": "numeric" if c in plan.numeric else "categorical"} for c in plan.inputs], "target": None, "classes": None, "droppedColumns": plan.dropped}
    return _package(spec, pipe, None, signature, build_reference(X, plan.numeric, plan.categorical), [entry], {**entry, "_pipeline": pipe}, m, None, started, report, rows=len(X))


def _train_recommendation(df: pd.DataFrame, spec: ModelSpec, report: Reporter, should_cancel: CancelCheck, started: float) -> TrainOutput:
    uc, ic = spec.userColumn, spec.itemColumn
    data = df[[c for c in (uc, ic, spec.target) if c]].dropna(subset=[uc, ic]).drop_duplicates()  # type: ignore[list-item]
    test = data.sample(frac=spec.split.testSize, random_state=spec.split.seed)
    train = data.drop(test.index)
    test = test[test[uc].isin(train[uc])]
    cand = spec.candidates[0]
    t0 = time.time()
    params = algorithms.sanitize_params("item_knn", cand.params)
    model = ItemKNNRecommender(**params).fit(train[uc], train[ic], train[spec.target] if spec.target else None)
    k = int(params.get("top_n", 10))
    m = {"precision_at_k": round(precision_at_k(model, test, uc, ic, k), 6), "k": k, "users": int(train[uc].nunique()), "items": int(len(model.items_))}  # type: ignore[arg-type]
    entry = {"algorithm": "item_knn", "status": "ok", "params": params, "metrics": m, "trainingTimeSec": round(time.time() - t0, 3), "featureImportance": []}
    report(0.9, f"ItemKNN precision@{k}={m['precision_at_k']}", {"type": "candidate_finished", "candidate": entry})
    final = ItemKNNRecommender(**params).fit(data[uc], data[ic], data[spec.target] if spec.target else None)
    signature = {"problemType": "recommendation", "inputs": [{"name": uc, "type": "categorical"}], "target": None, "classes": None, "itemColumn": ic}
    return _package(spec, final, None, signature, {"features": {}}, [entry], {**entry, "_pipeline": final}, m, None, started, report, rows=len(data))


# ── packaging ──────────────────────────────────────────────────────────────

def _package(spec, pipeline, encoder, signature, reference, candidates_out, best, test_metrics, splits, started, report, rows: Optional[int] = None) -> TrainOutput:
    report(0.95, "Đóng gói artifact mô hình", {"type": "packaging"})
    bundle = {
        "format": "modelforge.bundle/v1",
        "problemType": spec.problemType,
        "pipeline": pipeline,
        "classes": list(encoder.classes_) if encoder is not None else None,
        "signature": signature,
        "reference": reference,
        "spec": spec.model_dump(),
        "createdAt": datetime.now(timezone.utc).isoformat(),
        "versions": _versions(),
    }
    buf = io.BytesIO()
    joblib.dump(bundle, buf, compress=3)
    data = buf.getvalue()
    split_sizes = {"train": len(splits.X_train), "validation": len(splits.X_val), "test": len(splits.X_test)} if splits is not None else {"train": rows, "validation": 0, "test": 0}
    result = {
        "candidates": candidates_out,
        "best": {
            "algorithm": best["algorithm"],
            "params": best.get("params", {}),
            "validationMetrics": best["metrics"],
            "testMetrics": {k: v for k, v in test_metrics.items() if k not in ("confusionMatrix", "rocCurve")},
            "confusionMatrix": test_metrics.get("confusionMatrix"),
            "rocCurve": test_metrics.get("rocCurve"),
            "featureImportance": best.get("featureImportance", []),
        },
        "primaryMetric": spec.metrics.primary,
        "signature": signature,
        "reference": reference,
        "dataSplit": split_sizes,
        "seed": spec.split.seed,
        "durationSec": round(time.time() - started, 3),
        "versions": _versions(),
    }
    return TrainOutput(result=result, bundle_bytes=data)


def train(df: pd.DataFrame, spec: ModelSpec, report: Reporter = _noop_report, should_cancel: CancelCheck = lambda: False) -> TrainOutput:
    np.random.seed(spec.split.seed)
    started = time.time()
    report(0.02, f"Bắt đầu huấn luyện ({spec.problemType}, {len(df)} dòng)", {"type": "started"})
    if spec.problemType in ("classification", "regression", "text_classification", "timeseries_forecasting"):
        return _train_supervised(df, spec, report, should_cancel, started)
    if spec.problemType == "clustering":
        return _train_clustering(df, spec, report, should_cancel, started)
    if spec.problemType == "anomaly_detection":
        return _train_anomaly(df, spec, report, should_cancel, started)
    if spec.problemType == "recommendation":
        return _train_recommendation(df, spec, report, should_cancel, started)
    raise ValueError(f"unsupported problem type {spec.problemType}")
