"""Feature selection, leakage guards, train/validation/test split and the preprocessing ColumnTransformer."""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any, Optional

import numpy as np
import pandas as pd
from sklearn.compose import ColumnTransformer
from sklearn.feature_extraction.text import TfidfVectorizer
from sklearn.impute import SimpleImputer
from sklearn.model_selection import train_test_split
from sklearn.pipeline import Pipeline
from sklearn.preprocessing import FunctionTransformer, MinMaxScaler, OneHotEncoder, OrdinalEncoder, RobustScaler, StandardScaler

from .profiling import infer_semantic_type
from .schemas import ModelSpec
from .transformers import DateFeatures, IQRClipper, fill_text


@dataclass
class FeaturePlan:
    numeric: list[str] = field(default_factory=list)
    categorical: list[str] = field(default_factory=list)
    datetime: list[str] = field(default_factory=list)
    text: Optional[str] = None
    dropped: dict[str, str] = field(default_factory=dict)

    @property
    def inputs(self) -> list[str]:
        cols = self.numeric + self.categorical + self.datetime
        return cols + ([self.text] if self.text else [])


def plan_features(df: pd.DataFrame, spec: ModelSpec) -> FeaturePlan:
    plan = FeaturePlan()
    reserved = {c for c in (spec.target, spec.userColumn, spec.itemColumn) if c}
    if spec.problemType == "timeseries_forecasting" and spec.timeColumn:
        reserved.add(spec.timeColumn)
    missing = [c for c in spec.features if c not in df.columns]
    if missing:
        raise ValueError(f"Các cột không tồn tại trong dữ liệu: {missing[:10]}")
    candidates = spec.features or [c for c in df.columns if c not in reserved]
    for col in candidates:
        if col in reserved or col in spec.excludeColumns:
            continue
        if spec.problemType == "text_classification" and col == spec.textColumn:
            plan.text = col
            continue
        sem = infer_semantic_type(df[col])
        if sem == "empty":
            plan.dropped[col] = "empty"
        elif sem == "identifier" and not spec.features:
            plan.dropped[col] = "identifier"
        elif sem == "numeric":
            plan.numeric.append(col)
        elif sem == "boolean":
            plan.categorical.append(col)
        elif sem == "datetime":
            if spec.preprocessing.dateFeatures:
                plan.datetime.append(col)
            else:
                plan.dropped[col] = "datetime_disabled"
        elif sem == "text":
            if spec.problemType == "text_classification" and plan.text is None:
                plan.text = col
            else:
                plan.dropped[col] = "free_text"
        else:
            plan.categorical.append(col)

    # Leakage guard: drop numeric features that (almost) equal the target.
    if spec.target and spec.target in df.columns and pd.api.types.is_numeric_dtype(df[spec.target]):
        for col in list(plan.numeric):
            corr = df[col].corr(df[spec.target])
            if pd.notna(corr) and abs(corr) > 0.995:
                plan.numeric.remove(col)
                plan.dropped[col] = "target_leakage"
    if spec.problemType == "text_classification" and plan.text is None:
        raise ValueError("Không tìm thấy cột văn bản")
    if not plan.inputs:
        raise ValueError("Không còn đặc trưng nào sau khi lọc")
    return plan


def build_preprocessor(plan: FeaturePlan, spec: ModelSpec) -> ColumnTransformer:
    pp = spec.preprocessing
    transformers: list[tuple[str, Any, Any]] = []

    num_strategy = "median" if pp.missingNumeric == "drop" else pp.missingNumeric
    scaler = {"standard": StandardScaler(), "minmax": MinMaxScaler(), "robust": RobustScaler(), "none": "passthrough"}[pp.scaling]
    num_steps: list[tuple[str, Any]] = [("impute", SimpleImputer(strategy=num_strategy, fill_value=0 if num_strategy == "constant" else None))]
    if pp.outliers == "clip_iqr":
        num_steps.append(("clip", IQRClipper()))
    num_steps.append(("scale", scaler))
    if plan.numeric:
        transformers.append(("num", Pipeline(num_steps), plan.numeric))

    if plan.categorical:
        imp = SimpleImputer(strategy=pp.missingCategorical, fill_value="__missing__" if pp.missingCategorical == "constant" else None)
        enc = (
            OneHotEncoder(handle_unknown="infrequent_if_exist", max_categories=pp.maxCategories, sparse_output=False)
            if pp.encoding == "onehot"
            else OrdinalEncoder(handle_unknown="use_encoded_value", unknown_value=-1)
        )
        to_str = FunctionTransformer(_to_str, feature_names_out="one-to-one")
        transformers.append(("cat", Pipeline([("str", to_str), ("impute", imp), ("encode", enc)]), plan.categorical))

    if plan.datetime:
        transformers.append(("date", Pipeline([("parts", DateFeatures()), ("impute", SimpleImputer(strategy="median", keep_empty_features=True))]), plan.datetime))

    if plan.text:
        transformers.append(
            (
                "text",
                Pipeline([("fill", FunctionTransformer(fill_text)), ("tfidf", TfidfVectorizer(max_features=30_000, ngram_range=(1, 2), sublinear_tf=True, min_df=2))]),
                plan.text,
            )
        )
    return ColumnTransformer(transformers, remainder="drop", sparse_threshold=0.3 if plan.text else 0.0, verbose_feature_names_out=True)


def _to_str(x):
    frame = pd.DataFrame(x)
    return frame.astype(object).where(frame.notna(), np.nan).map(lambda v: v if v is np.nan else str(v))


@dataclass
class Splits:
    X_train: pd.DataFrame
    X_val: pd.DataFrame
    X_test: pd.DataFrame
    y_train: Optional[pd.Series]
    y_val: Optional[pd.Series]
    y_test: Optional[pd.Series]


def clean_for_training(df: pd.DataFrame, spec: ModelSpec, plan: FeaturePlan) -> pd.DataFrame:
    """Row-level cleaning that must happen before the split: drop missing targets & exact duplicates."""
    out = df.copy()
    if spec.target:
        out = out[out[spec.target].notna()]
    # Exact duplicates across train/test leak information; drop before splitting.
    out = out.drop_duplicates()
    if spec.preprocessing.missingNumeric == "drop" and plan.numeric:
        out = out.dropna(subset=plan.numeric)
    if spec.timeColumn and spec.timeColumn in out.columns:
        out = out.assign(**{spec.timeColumn: pd.to_datetime(out[spec.timeColumn], errors="coerce", format="mixed")})
        out = out.sort_values(spec.timeColumn)
    return out.reset_index(drop=True)


def split_data(df: pd.DataFrame, spec: ModelSpec, plan: FeaturePlan, y: Optional[pd.Series]) -> Splits:
    s = spec.split
    X = df[plan.inputs]
    if len(df) < 20:
        raise ValueError("Cần ít nhất 20 dòng dữ liệu để huấn luyện")
    if s.strategy == "time" or spec.problemType == "timeseries_forecasting":
        n = len(df)
        n_test = max(1, int(n * s.testSize))
        n_val = int(n * s.validationSize)
        tr, va = n - n_test - n_val, n - n_test
        sl = lambda a, i, j: None if a is None else a.iloc[i:j]  # noqa: E731
        return Splits(X.iloc[:tr], X.iloc[tr:va], X.iloc[va:], sl(y, 0, tr), sl(y, tr, va), sl(y, va, n))

    stratify = y if (s.strategy == "stratified" and y is not None and spec.problemType in ("classification", "text_classification") and y.value_counts().min() >= 3) else None
    X_rest, X_test, y_rest, y_test = train_test_split(X, y if y is not None else np.zeros(len(X)), test_size=s.testSize, random_state=s.seed, stratify=stratify)
    if s.validationSize > 0:
        rel = s.validationSize / (1 - s.testSize)
        strat2 = y_rest if stratify is not None else None
        X_train, X_val, y_train, y_val = train_test_split(X_rest, y_rest, test_size=rel, random_state=s.seed, stratify=strat2)
    else:
        X_train, X_val, y_train, y_val = X_rest, X_rest.iloc[:0], y_rest, y_rest[:0]
    if y is None:
        return Splits(X_train, X_val, X_test, None, None, None)
    return Splits(X_train, X_val, X_test, pd.Series(y_train), pd.Series(y_val), pd.Series(y_test))


def undersample(X: pd.DataFrame, y: pd.Series, seed: int) -> tuple[pd.DataFrame, pd.Series]:
    counts = y.value_counts()
    n_min = counts.min()
    idx = np.concatenate([y[y == cls].sample(n=n_min, random_state=seed).index.to_numpy() for cls in counts.index])
    rng = np.random.default_rng(seed)
    rng.shuffle(idx)
    return X.loc[idx], y.loc[idx]
