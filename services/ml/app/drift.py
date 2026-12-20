"""Reference statistics captured at training time and drift detection (PSI) at serving time."""

from __future__ import annotations

from typing import Any, Optional

import numpy as np
import pandas as pd

EPS = 1e-4


def _psi(expected: np.ndarray, actual: np.ndarray) -> float:
    e = np.clip(expected, EPS, None)
    a = np.clip(actual, EPS, None)
    e, a = e / e.sum(), a / a.sum()
    return float(np.sum((a - e) * np.log(a / e)))


def _numeric_ref(s: pd.Series, bins: int = 10) -> Optional[dict[str, Any]]:
    v = pd.to_numeric(s, errors="coerce").dropna().to_numpy(dtype=float)
    if v.size == 0:
        return None
    edges = np.unique(np.quantile(v, np.linspace(0, 1, bins + 1)))
    if edges.size < 2:
        edges = np.array([v.min() - 0.5, v.max() + 0.5])
    counts, _ = np.histogram(np.clip(v, edges[0], edges[-1]), bins=edges)
    return {"type": "numeric", "edges": edges.tolist(), "proportions": (counts / counts.sum()).tolist(), "mean": float(v.mean()), "std": float(v.std())}


def _categorical_ref(s: pd.Series, top: int = 20) -> dict[str, Any]:
    vc = s.astype(str).value_counts(normalize=True)
    head = vc.head(top)
    props = {str(k): float(v) for k, v in head.items()}
    other = float(vc.iloc[top:].sum()) if len(vc) > top else 0.0
    return {"type": "categorical", "proportions": props, "other": other}


def build_reference(X: pd.DataFrame, numeric: list[str], categorical: list[str], predictions: Optional[np.ndarray] = None) -> dict[str, Any]:
    ref: dict[str, Any] = {"features": {}, "rowCount": int(len(X))}
    for c in numeric:
        r = _numeric_ref(X[c])
        if r:
            ref["features"][c] = r
    for c in categorical:
        ref["features"][c] = _categorical_ref(X[c])
    if predictions is not None:
        p = pd.Series(np.asarray(predictions).ravel())
        ref["prediction"] = _numeric_ref(p) if pd.api.types.is_numeric_dtype(p) and p.nunique() > 20 else _categorical_ref(p)
    return ref


def _actual_props(series: pd.Series, ref: dict[str, Any]) -> np.ndarray:
    if ref["type"] == "numeric":
        v = pd.to_numeric(series, errors="coerce").dropna().to_numpy(dtype=float)
        edges = np.asarray(ref["edges"])
        counts, _ = np.histogram(np.clip(v, edges[0], edges[-1]), bins=edges)
        return counts / max(counts.sum(), 1)
    vc = series.astype(str).value_counts(normalize=True)
    keys = list(ref["proportions"].keys())
    props = [float(vc.get(k, 0.0)) for k in keys]
    props.append(float(1 - sum(props)))
    return np.asarray(props)


def _expected_props(ref: dict[str, Any]) -> np.ndarray:
    if ref["type"] == "numeric":
        return np.asarray(ref["proportions"])
    return np.asarray(list(ref["proportions"].values()) + [ref.get("other", 0.0)])


def severity(psi: float) -> str:
    return "high" if psi >= 0.25 else "moderate" if psi >= 0.1 else "none"


def compute_drift(reference: dict[str, Any], current: pd.DataFrame, predictions: Optional[list[Any]] = None) -> dict[str, Any]:
    features: dict[str, Any] = {}
    for name, ref in reference.get("features", {}).items():
        if name not in current.columns:
            features[name] = {"psi": None, "severity": "missing"}
            continue
        psi = _psi(_expected_props(ref), _actual_props(current[name], ref))
        features[name] = {"psi": round(psi, 5), "severity": severity(psi)}
    pred_drift = None
    if predictions is not None and reference.get("prediction"):
        psi = _psi(_expected_props(reference["prediction"]), _actual_props(pd.Series(predictions), reference["prediction"]))
        pred_drift = {"psi": round(psi, 5), "severity": severity(psi)}
    scored = [f["psi"] for f in features.values() if f["psi"] is not None]
    drifted = [k for k, f in features.items() if f["severity"] == "high"]
    return {
        "features": features,
        "prediction": pred_drift,
        "driftedFeatures": drifted,
        "shareDrifted": round(len(drifted) / max(len(scored), 1), 4),
        "maxPsi": round(max(scored), 5) if scored else None,
        "sampleSize": int(len(current)),
        "datasetDrift": len(drifted) / max(len(scored), 1) >= 0.3,
    }
