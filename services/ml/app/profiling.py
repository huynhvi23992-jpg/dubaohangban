"""Automatic data profiling: types, missing values, duplicates, outliers, imbalance, correlations, warnings."""

from __future__ import annotations

import math
from typing import Any, Optional

import numpy as np
import pandas as pd


def infer_semantic_type(s: pd.Series) -> str:
    if pd.api.types.is_bool_dtype(s):
        return "boolean"
    if pd.api.types.is_datetime64_any_dtype(s):
        return "datetime"
    if pd.api.types.is_numeric_dtype(s):
        return "numeric"
    non_null = s.dropna().astype(str)
    if non_null.empty:
        return "empty"
    sample = non_null.sample(min(500, len(non_null)), random_state=0)
    parsed = pd.to_datetime(sample, errors="coerce", format="mixed")
    if parsed.notna().mean() > 0.9 and sample.str.len().median() >= 6:
        return "datetime"
    nunique = non_null.nunique()
    avg_len = sample.str.len().mean()
    if avg_len > 40 and sample.str.contains(" ").mean() > 0.5:
        return "text"
    if nunique / max(len(non_null), 1) > 0.95 and nunique > 50:
        return "identifier"
    return "categorical"


def _finite(x: Any) -> Any:
    if isinstance(x, (float, np.floating)):
        return None if (math.isnan(x) or math.isinf(x)) else float(x)
    if isinstance(x, np.integer):
        return int(x)
    return x


def _histogram(values: pd.Series, bins: int = 20) -> dict[str, list[float]]:
    v = values.dropna().to_numpy(dtype=float)
    if v.size == 0:
        return {"edges": [], "counts": []}
    counts, edges = np.histogram(v, bins=bins)
    return {"edges": [float(e) for e in edges], "counts": [int(c) for c in counts]}


def profile_dataframe(df: pd.DataFrame, target: Optional[str] = None) -> dict[str, Any]:
    n_rows, n_cols = df.shape
    warnings: list[dict[str, str]] = []
    columns: list[dict[str, Any]] = []
    numeric_cols: list[str] = []

    duplicate_rows = int(df.duplicated().sum()) if n_rows else 0
    if n_rows and duplicate_rows / n_rows > 0.01:
        warnings.append({"severity": "warning", "code": "duplicates", "message": f"{duplicate_rows} dòng trùng lặp ({duplicate_rows / n_rows:.1%})"})

    for col in df.columns:
        s = df[col]
        sem = infer_semantic_type(s)
        missing = int(s.isna().sum())
        info: dict[str, Any] = {
            "name": str(col),
            "dtype": str(s.dtype),
            "semanticType": sem,
            "missing": missing,
            "missingPct": _finite(missing / n_rows) if n_rows else 0.0,
            "unique": int(s.nunique(dropna=True)),
        }
        if sem == "numeric":
            numeric_cols.append(col)
            desc = s.describe()
            q1, q3 = s.quantile(0.25), s.quantile(0.75)
            iqr = q3 - q1
            outliers = int(((s < q1 - 1.5 * iqr) | (s > q3 + 1.5 * iqr)).sum()) if iqr > 0 else 0
            info.update(
                {
                    "mean": _finite(desc.get("mean")),
                    "std": _finite(desc.get("std")),
                    "min": _finite(desc.get("min")),
                    "p25": _finite(q1),
                    "median": _finite(s.median()),
                    "p75": _finite(q3),
                    "max": _finite(desc.get("max")),
                    "skew": _finite(s.skew()) if s.notna().sum() > 2 else None,
                    "outliers": outliers,
                    "histogram": _histogram(s),
                }
            )
            if n_rows and outliers / n_rows > 0.05:
                warnings.append({"severity": "info", "code": "outliers", "column": str(col), "message": f"Cột '{col}' có {outliers} giá trị ngoại lai (IQR)"})
        elif sem in ("categorical", "boolean", "identifier"):
            top = s.astype(str).value_counts(dropna=True).head(10)
            info["topValues"] = [{"value": str(k)[:200], "count": int(v)} for k, v in top.items()]
            if sem == "identifier" and col != target:
                warnings.append({"severity": "info", "code": "identifier", "column": str(col), "message": f"Cột '{col}' trông như mã định danh – nên loại khỏi đặc trưng"})
            if sem == "categorical" and info["unique"] > 100:
                warnings.append({"severity": "info", "code": "high_cardinality", "column": str(col), "message": f"Cột '{col}' có {info['unique']} giá trị khác nhau"})
        elif sem == "text":
            lens = s.dropna().astype(str).str.len()
            info["avgLength"] = _finite(lens.mean())

        if n_rows and missing / n_rows > 0.3:
            warnings.append({"severity": "warning", "code": "missing", "column": str(col), "message": f"Cột '{col}' thiếu {missing / n_rows:.0%} giá trị"})
        if info["unique"] <= 1 and n_rows > 1:
            warnings.append({"severity": "warning", "code": "constant", "column": str(col), "message": f"Cột '{col}' chỉ có một giá trị – không mang thông tin"})
        columns.append(info)

    correlations: dict[str, Any] = {"columns": [], "matrix": []}
    if 1 < len(numeric_cols) <= 60:
        corr = df[numeric_cols].corr(numeric_only=True).round(4)
        correlations = {"columns": [str(c) for c in corr.columns], "matrix": [[_finite(v) for v in row] for row in corr.to_numpy()]}
        for i, a in enumerate(numeric_cols):
            for j in range(i + 1, len(numeric_cols)):
                v = corr.iloc[i, j]
                if pd.notna(v) and abs(v) > 0.95:
                    warnings.append({"severity": "info", "code": "collinear", "message": f"'{a}' và '{numeric_cols[j]}' tương quan rất cao ({v:.2f})"})

    target_info: Optional[dict[str, Any]] = None
    if target and target in df.columns:
        t = df[target]
        if infer_semantic_type(t) != "numeric" or t.nunique() <= 20:
            dist = t.astype(str).value_counts(normalize=True)
            target_info = {"kind": "categorical", "distribution": {str(k): float(v) for k, v in dist.items()}}
            if len(dist) >= 2 and dist.min() < 0.1:
                warnings.append({"severity": "warning", "code": "imbalance", "column": target, "message": f"Mất cân bằng lớp: lớp nhỏ nhất chỉ chiếm {dist.min():.1%}"})
        else:
            target_info = {"kind": "numeric", "histogram": _histogram(t)}
        if numeric_cols and target in numeric_cols:
            leak = df[numeric_cols].corrwith(df[target]).drop(labels=[target]).abs()
            for col, v in leak[leak > 0.98].items():
                warnings.append({"severity": "critical", "code": "leakage", "column": str(col), "message": f"Cột '{col}' gần như trùng biến mục tiêu – nguy cơ rò rỉ dữ liệu"})
        if t.isna().any():
            warnings.append({"severity": "warning", "code": "target_missing", "column": target, "message": f"Biến mục tiêu thiếu {int(t.isna().sum())} giá trị – các dòng này sẽ bị loại"})
    elif target:
        warnings.append({"severity": "critical", "code": "target_not_found", "message": f"Không tìm thấy cột mục tiêu '{target}'"})

    score = 100.0
    for w in warnings:
        score -= {"critical": 25, "warning": 8, "info": 2}[w["severity"]]
    return {
        "rowCount": int(n_rows),
        "columnCount": int(n_cols),
        "duplicateRows": duplicate_rows,
        "memoryBytes": int(df.memory_usage(deep=True).sum()),
        "columns": columns,
        "correlations": correlations,
        "target": target_info,
        "warnings": warnings,
        "qualityScore": max(0.0, round(score, 1)),
        "recommendations": recommend_preprocessing(columns, target_info),
    }


def recommend_preprocessing(columns: list[dict[str, Any]], target_info: Optional[dict[str, Any]]) -> list[dict[str, str]]:
    recs: list[dict[str, str]] = []
    skewed = [c["name"] for c in columns if c.get("skew") is not None and abs(c["skew"]) > 2]
    if any(c["missing"] for c in columns if c["semanticType"] == "numeric"):
        recs.append({"step": "impute_numeric", "detail": "Điền giá trị thiếu số bằng median (bền với ngoại lai)"})
    if any(c["missing"] for c in columns if c["semanticType"] == "categorical"):
        recs.append({"step": "impute_categorical", "detail": "Điền giá trị thiếu phân loại bằng giá trị phổ biến nhất"})
    if any(c["semanticType"] == "categorical" for c in columns):
        recs.append({"step": "encode", "detail": "One-hot encoding, gộp nhóm hiếm thành 'other'"})
    if skewed:
        recs.append({"step": "robust_scaling", "detail": f"Dùng RobustScaler vì các cột lệch mạnh: {', '.join(skewed[:5])}"})
    if any(c.get("outliers", 0) for c in columns):
        recs.append({"step": "clip_outliers", "detail": "Cắt ngoại lai theo IQR trước khi huấn luyện mô hình tuyến tính"})
    if any(c["semanticType"] == "identifier" for c in columns):
        recs.append({"step": "drop_identifiers", "detail": "Loại cột định danh để tránh học vẹt"})
    if any(c["semanticType"] == "datetime" for c in columns):
        recs.append({"step": "date_features", "detail": "Tách năm/tháng/thứ/ngày từ cột thời gian"})
    if target_info and target_info.get("kind") == "categorical":
        dist = target_info.get("distribution", {})
        if dist and min(dist.values()) < 0.1:
            recs.append({"step": "class_weight", "detail": "Dùng class_weight='balanced' và chia tập stratified"})
    return recs
