"""Custom, picklable sklearn transformers used inside every trained pipeline."""

from __future__ import annotations

import numpy as np
import pandas as pd
from sklearn.base import BaseEstimator, TransformerMixin

DATE_PARTS = ("year", "month", "day", "dayofweek", "hour")


class DateFeatures(BaseEstimator, TransformerMixin):
    """Expands datetime-like columns into numeric calendar features."""

    def fit(self, X, y=None):
        self.columns_ = list(X.columns) if hasattr(X, "columns") else [f"date{i}" for i in range(np.asarray(X).shape[1])]
        self.n_features_in_ = len(self.columns_)
        return self

    def transform(self, X):
        frame = X if isinstance(X, pd.DataFrame) else pd.DataFrame(np.asarray(X), columns=self.columns_)
        out: dict[str, pd.Series] = {}
        for c in self.columns_:
            d = pd.to_datetime(frame[c], errors="coerce", utc=True, format="mixed")
            for part in DATE_PARTS:
                out[f"{c}_{part}"] = getattr(d.dt, part).astype("float64")
        return pd.DataFrame(out).to_numpy(dtype=float)

    def get_feature_names_out(self, input_features=None):
        return np.array([f"{c}_{p}" for c in self.columns_ for p in DATE_PARTS], dtype=object)


class IQRClipper(BaseEstimator, TransformerMixin):
    """Clips numeric values to [Q1 - k*IQR, Q3 + k*IQR] learned on the training split only."""

    def __init__(self, k: float = 1.5):
        self.k = k

    def fit(self, X, y=None):
        arr = np.asarray(X, dtype=float)
        q1 = np.nanpercentile(arr, 25, axis=0)
        q3 = np.nanpercentile(arr, 75, axis=0)
        iqr = q3 - q1
        self.lower_ = q1 - self.k * iqr
        self.upper_ = q3 + self.k * iqr
        self.n_features_in_ = arr.shape[1]
        return self

    def transform(self, X):
        return np.clip(np.asarray(X, dtype=float), self.lower_, self.upper_)

    def get_feature_names_out(self, input_features=None):
        if input_features is not None:
            return np.asarray(input_features, dtype=object)
        return np.array([f"x{i}" for i in range(self.n_features_in_)], dtype=object)


def fill_text(x):
    """Module-level so pipelines stay picklable."""
    if isinstance(x, pd.DataFrame):
        x = x.iloc[:, 0]
    return pd.Series(x).fillna("").astype(str)
