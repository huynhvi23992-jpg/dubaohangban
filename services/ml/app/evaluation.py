"""Metric computation, confusion matrices, ROC curves and feature importance."""

from __future__ import annotations

import math
from typing import Any, Optional

import numpy as np
from sklearn import metrics as skm

CLASSIFICATION_SCORERS = {
    "accuracy": "accuracy",
    "precision": "precision_weighted",
    "recall": "recall_weighted",
    "f1": "f1_weighted",
    "roc_auc": "roc_auc_ovr_weighted",
    "log_loss": "neg_log_loss",
}
REGRESSION_SCORERS = {
    "rmse": "neg_root_mean_squared_error",
    "mae": "neg_mean_absolute_error",
    "r2": "r2",
    "mape": "neg_mean_absolute_percentage_error",
}


def sklearn_scorer(metric: str, problem: str, binary: bool) -> str:
    if problem in ("classification", "text_classification"):
        if binary:
            return {"f1": "f1", "precision": "precision", "recall": "recall", "roc_auc": "roc_auc"}.get(metric, CLASSIFICATION_SCORERS.get(metric, "f1"))
        return CLASSIFICATION_SCORERS.get(metric, "f1_weighted")
    return REGRESSION_SCORERS.get(metric, "neg_root_mean_squared_error")


def _f(x: Any) -> Optional[float]:
    try:
        v = float(x)
    except (TypeError, ValueError):
        return None
    return None if math.isnan(v) or math.isinf(v) else round(v, 6)


def scores_for(model, X) -> Optional[np.ndarray]:
    if hasattr(model, "predict_proba"):
        try:
            return model.predict_proba(X)
        except Exception:  # noqa: BLE001 - some estimators expose but cannot compute proba
            pass
    if hasattr(model, "decision_function"):
        return model.decision_function(X)
    return None


def classification_metrics(y_true, y_pred, y_score, labels: list[Any]) -> dict[str, Any]:
    binary = len(labels) == 2
    avg = "binary" if binary else "weighted"
    out: dict[str, Any] = {
        "accuracy": _f(skm.accuracy_score(y_true, y_pred)),
        "precision": _f(skm.precision_score(y_true, y_pred, average=avg, zero_division=0)),
        "recall": _f(skm.recall_score(y_true, y_pred, average=avg, zero_division=0)),
        "f1": _f(skm.f1_score(y_true, y_pred, average=avg, zero_division=0)),
    }
    if y_score is not None:
        try:
            if binary:
                pos = y_score[:, 1] if y_score.ndim == 2 else y_score
                out["roc_auc"] = _f(skm.roc_auc_score(y_true, pos))
                fpr, tpr, _ = skm.roc_curve(y_true, pos)
                step = max(1, len(fpr) // 100)
                out["rocCurve"] = {"fpr": [_f(v) for v in fpr[::step]], "tpr": [_f(v) for v in tpr[::step]]}
            elif y_score.ndim == 2:
                out["roc_auc"] = _f(skm.roc_auc_score(y_true, y_score, multi_class="ovr", average="weighted", labels=list(range(len(labels)))))
            if y_score.ndim == 2 and np.all(y_score >= 0):
                out["log_loss"] = _f(skm.log_loss(y_true, y_score, labels=list(range(len(labels)))))
        except ValueError:
            pass
    cm = skm.confusion_matrix(y_true, y_pred, labels=list(range(len(labels))))
    out["confusionMatrix"] = {"labels": [str(l) for l in labels], "matrix": cm.tolist()}
    return out


def regression_metrics(y_true, y_pred) -> dict[str, Any]:
    y_true = np.asarray(y_true, dtype=float)
    y_pred = np.asarray(y_pred, dtype=float)
    nonzero = np.abs(y_true) > 1e-9
    residuals = y_true - y_pred
    return {
        "rmse": _f(math.sqrt(skm.mean_squared_error(y_true, y_pred))),
        "mae": _f(skm.mean_absolute_error(y_true, y_pred)),
        "r2": _f(skm.r2_score(y_true, y_pred)) if len(y_true) > 1 else None,
        "mape": _f(np.mean(np.abs(residuals[nonzero] / y_true[nonzero]))) if nonzero.any() else None,
        "residuals": {"mean": _f(residuals.mean()), "std": _f(residuals.std())},
    }


def clustering_metrics(X, labels) -> dict[str, Any]:
    labels = np.asarray(labels)
    n_clusters = len(set(labels) - {-1})
    out: dict[str, Any] = {"n_clusters": n_clusters, "noise_ratio": _f(np.mean(labels == -1))}
    if 1 < n_clusters < len(labels):
        n = X.shape[0]
        idx = np.random.default_rng(0).choice(n, size=min(n, 5000), replace=False)
        Xs = X[idx]
        out["silhouette"] = _f(skm.silhouette_score(Xs, labels[idx]))
        dense = Xs.toarray() if hasattr(Xs, "toarray") else Xs
        out["davies_bouldin"] = _f(skm.davies_bouldin_score(dense, labels[idx]))
    sizes = {str(k): int(v) for k, v in zip(*np.unique(labels, return_counts=True))}
    out["clusterSizes"] = sizes
    return out


def feature_importance(pipeline, top_k: int = 25) -> list[dict[str, Any]]:
    """Map model importances back to transformed and original feature names."""
    model = pipeline.named_steps.get("model")
    pre = pipeline.named_steps.get("pre")
    if model is None or pre is None:
        return []
    raw = None
    if hasattr(model, "feature_importances_"):
        raw = np.asarray(model.feature_importances_, dtype=float)
    elif hasattr(model, "coef_"):
        coef = np.asarray(model.coef_, dtype=float)
        raw = np.abs(coef).mean(axis=0) if coef.ndim == 2 else np.abs(coef)
    if raw is None:
        return []
    try:
        names = [str(n) for n in pre.get_feature_names_out()]
    except Exception:  # noqa: BLE001
        names = [f"f{i}" for i in range(len(raw))]
    if len(names) != len(raw):
        names = [f"f{i}" for i in range(len(raw))]
    total = raw.sum() or 1.0
    pairs = sorted(zip(names, raw / total), key=lambda p: -p[1])[:top_k]
    return [{"feature": n.split("__", 1)[-1], "importance": _f(v)} for n, v in pairs]
