"""Model loading (integrity-checked), input validation and prediction for all problem types."""

from __future__ import annotations

import hashlib
import io
import threading
from collections import OrderedDict
from typing import Any

import joblib
import numpy as np
import pandas as pd

from . import storage
from .config import get_settings
from .training import LAGS, TS_FEATURES


class IntegrityError(Exception):
    pass


class InputValidationError(ValueError):
    def __init__(self, errors: list[dict[str, Any]]):
        super().__init__("invalid input")
        self.errors = errors


class ModelCache:
    def __init__(self, size: int):
        self.size = size
        self._items: OrderedDict[str, dict[str, Any]] = OrderedDict()
        self._lock = threading.Lock()

    def get(self, uri: str, sha256: str) -> dict[str, Any]:
        key = f"{uri}#{sha256}"
        with self._lock:
            if key in self._items:
                self._items.move_to_end(key)
                return self._items[key]
        data = storage.read_bytes(uri)
        # Only deserialize artifacts whose digest matches the registry record.
        if hashlib.sha256(data).hexdigest() != sha256:
            raise IntegrityError("artifact checksum mismatch")
        bundle = joblib.load(io.BytesIO(data))
        if not isinstance(bundle, dict) or bundle.get("format") != "modelforge.bundle/v1":
            raise IntegrityError("unknown artifact format")
        with self._lock:
            self._items[key] = bundle
            while len(self._items) > self.size:
                self._items.popitem(last=False)
        return bundle


_cache: ModelCache | None = None


def cache() -> ModelCache:
    global _cache
    if _cache is None:
        _cache = ModelCache(get_settings().model_cache_size)
    return _cache


def _is_number(v: Any) -> bool:
    if isinstance(v, (int, float)):
        return True
    try:
        float(v)  # numeric strings are accepted
        return True
    except (TypeError, ValueError):
        return False


def validate_records(signature: dict[str, Any], records: list[dict[str, Any]]) -> pd.DataFrame:
    errors: list[dict[str, Any]] = []
    inputs = signature.get("inputs", [])
    names = {i["name"] for i in inputs}
    for idx, rec in enumerate(records):
        unknown = set(rec) - names
        if unknown and len(unknown) > 50:
            errors.append({"row": idx, "error": "too many unknown fields"})
        for inp in inputs:
            v = rec.get(inp["name"])
            if v is None:
                continue  # missing values are imputed by the pipeline
            if inp["type"] == "numeric" and (isinstance(v, bool) or not _is_number(v)):
                errors.append({"row": idx, "field": inp["name"], "error": "expected number"})
            if isinstance(v, str) and len(v) > 10_000:
                errors.append({"row": idx, "field": inp["name"], "error": "value too long"})
    if errors:
        raise InputValidationError(errors[:50])
    frame = pd.DataFrame.from_records(records)
    for inp in inputs:
        if inp["name"] not in frame.columns:
            frame[inp["name"]] = np.nan
        if inp["type"] == "numeric":
            frame[inp["name"]] = pd.to_numeric(frame[inp["name"]], errors="coerce")
    return frame[[i["name"] for i in inputs]]


def _forecast(bundle: dict[str, Any], records: list[dict[str, Any]]) -> list[dict[str, Any]]:
    sig = bundle["signature"]["timeseries"]
    tcol, target = sig["timeColumn"], sig["target"]
    hist = pd.DataFrame({tcol: pd.to_datetime(sig["history"]["times"], format="mixed"), target: sig["history"]["values"]})
    supplied = [r for r in records if r.get(target) is not None and r.get(tcol)]
    if supplied:
        extra = pd.DataFrame(supplied)[[tcol, target]]
        extra[tcol] = pd.to_datetime(extra[tcol], format="mixed", errors="coerce")
        hist = pd.concat([hist, extra]).dropna().drop_duplicates(subset=[tcol], keep="last").sort_values(tcol)
    values = list(pd.to_numeric(hist[target]).astype(float))
    times = list(hist[tcol])
    step = (times[-1] - times[-2]) if len(times) > 1 else pd.Timedelta(days=1)
    horizon = int(records[0].get("horizon") or sig.get("horizon") or 1) if records else sig.get("horizon", 1)
    horizon = max(1, min(horizon, 365))
    out = []
    pipe = bundle["pipeline"]
    for _ in range(horizon):
        nxt = times[-1] + step
        row = {f"lag_{l}": values[-l] if len(values) >= l else np.nan for l in LAGS}
        row["rolling_mean_3"] = float(np.mean(values[-3:]))
        row["rolling_mean_7"] = float(np.mean(values[-7:]))
        row[tcol] = nxt
        frame = pd.DataFrame([row])[TS_FEATURES + [tcol]]  # ColumnTransformer selects what it needs
        pred = float(pipe.predict(frame)[0])
        out.append({tcol: nxt.isoformat(), "forecast": round(pred, 6)})
        values.append(pred)
        times.append(nxt)
    return out


def predict(uri: str, sha256: str, records: list[dict[str, Any]]) -> dict[str, Any]:
    bundle = cache().get(uri, sha256)
    problem = bundle["problemType"]
    pipe = bundle["pipeline"]
    if problem == "timeseries_forecasting":
        return {"predictions": _forecast(bundle, records)}
    if problem == "recommendation":
        ucol = bundle["signature"]["inputs"][0]["name"]
        return {"predictions": [{"user": r.get(ucol), "items": pipe.recommend(r.get(ucol), int(r.get("n") or 10))} for r in records]}

    X = validate_records(bundle["signature"], records)
    if problem in ("classification", "text_classification"):
        classes = bundle["classes"]
        pred_idx = pipe.predict(X)
        proba = None
        if hasattr(pipe, "predict_proba"):
            try:
                proba = pipe.predict_proba(X)
            except Exception:  # noqa: BLE001
                proba = None
        preds = []
        for i, p in enumerate(pred_idx):
            item: dict[str, Any] = {"label": str(classes[int(p)])}
            if proba is not None:
                item["probabilities"] = {str(c): round(float(v), 6) for c, v in zip(classes, proba[i])}
            preds.append(item)
        return {"predictions": preds}
    if problem == "regression":
        return {"predictions": [{"value": round(float(v), 6)} for v in pipe.predict(X)]}
    if problem == "clustering":
        model = pipe.named_steps["model"]
        if hasattr(model, "predict"):
            labels = pipe.predict(X)
        else:  # DBSCAN cannot assign new points: use nearest core sample
            Xt = pipe.named_steps["pre"].transform(X)
            core = model.components_
            d = ((Xt[:, None, :] - core[None, :, :]) ** 2).sum(-1)
            labels = model.labels_[model.core_sample_indices_][d.argmin(1)]
        return {"predictions": [{"cluster": int(c)} for c in labels]}
    if problem == "anomaly_detection":
        scores = pipe.score_samples(X)
        flags = pipe.predict(X)
        return {"predictions": [{"anomaly": bool(f == -1), "score": round(float(-s), 6)} for f, s in zip(flags, scores)]}
    raise ValueError("unsupported problem type")


def flatten_prediction(p: dict[str, Any]) -> Any:
    for key in ("label", "value", "cluster", "anomaly", "forecast"):
        if key in p:
            return p[key]
    return None
