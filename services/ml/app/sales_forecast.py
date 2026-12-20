"""Multi-product sales forecasting from raw order-line exports (Sapo or a plain table).

Pipeline:
1. ``normalize_export`` finds the real header row of a sales-platform export
   (Sapo puts ~30 rows of filter metadata above it), keeps a whitelist of
   order/product columns and drops everything else, so customer names, phones
   and addresses never leave this function.
2. ``prepare_lines`` filters cancelled orders and zero-priced lines (gifts,
   packaging) and maps each line to a series: a product *model* (the SKU prefix
   before the first ``-``) or the full SKU.
3. ``forecast_sales`` aggregates units per series per day, backtests a global
   gradient-boosting model (one model shared by every product, Poisson loss)
   against two simple baselines on the most recent days, keeps whichever is
   more accurate and forecasts the next ``horizon`` days recursively.
"""

from __future__ import annotations

import io
import re
import unicodedata
from dataclasses import dataclass, field
from typing import Any, Literal, Optional

import numpy as np
import pandas as pd

# Canonical column -> accepted header spellings (compared after accent/space folding).
ORDER_COLUMNS: dict[str, tuple[str, ...]] = {
    "order_id": ("Mã ĐH", "Mã đơn hàng", "order_id", "order id"),
    "date": ("Ngày chứng từ", "Ngày tạo", "Ngày đặt hàng", "order_date", "date", "ngay"),
    "source": ("Nguồn", "Kênh bán hàng", "source", "channel"),
    "status": ("Trạng thái đơn hàng", "status", "order_status"),
    "return_status": ("Trạng thái trả hàng",),
    "sku": ("Mã hàng", "Mã SKU", "SKU", "Mã sản phẩm", "product_code", "sku"),
    "name": ("Tên hàng", "Tên sản phẩm", "product_name", "product"),
    "quantity": ("Số lượng", "quantity", "qty", "so_luong"),
    "amount": ("Tổng tiền hàng", "Thành tiền", "amount", "revenue"),
    "return_sku": ("Mã hàng trả",),
}
REQUIRED = ("date", "sku", "quantity")
LAGS = (1, 2, 3, 7, 14)
CANCELLED = ("huy", "cancel")
MAX_SERIES = 2000
MIN_HISTORY_DAYS = 21


def _fold(text: Any) -> str:
    s = unicodedata.normalize("NFD", str(text)).replace("đ", "d").replace("Đ", "D")
    s = "".join(c for c in s if unicodedata.category(c) != "Mn")
    return re.sub(r"[\s_]+", " ", s).strip().lower()


_ALIASES = {canon: {_fold(a) for a in names} for canon, names in ORDER_COLUMNS.items()}


def _map_headers(headers: list[Any]) -> dict[str, int]:
    """Canonical name -> column position. First match wins, except the returned
    quantity, which is the first "Số lượng" after "Mã hàng trả"."""
    folded = [_fold(h) for h in headers]
    out: dict[str, int] = {}
    for idx, h in enumerate(folded):
        for canon, aliases in _ALIASES.items():
            if canon not in out and h in aliases:
                out[canon] = idx
                break
    if "return_sku" in out:
        qty = _ALIASES["quantity"]
        for idx in range(out["return_sku"] + 1, len(folded)):
            if folded[idx] in qty:
                out["return_quantity"] = idx
                break
    return out


def is_order_export(headers: list[Any]) -> bool:
    found = _map_headers(headers)
    return all(c in found for c in REQUIRED)


def find_header_row(raw: pd.DataFrame, scan_rows: int = 80) -> Optional[int]:
    for i in range(min(scan_rows, len(raw))):
        if is_order_export(raw.iloc[i].tolist()):
            return i
    return None


def normalize_export(raw: pd.DataFrame) -> pd.DataFrame:
    """``raw`` is a frame read with ``header=None``. Returns order lines with
    canonical columns only (no personal data)."""
    h = find_header_row(raw)
    if h is None:
        raise ValueError("Không tìm thấy dòng tiêu đề có cột ngày, mã hàng và số lượng")
    mapping = _map_headers(raw.iloc[h].tolist())
    body = raw.iloc[h + 1 :]
    out = pd.DataFrame({canon: body.iloc[:, idx].to_numpy() for canon, idx in mapping.items()})
    return out.dropna(how="all").reset_index(drop=True)


def maybe_normalize(df: pd.DataFrame) -> pd.DataFrame:
    """Used by generic dataset reading: if ``df`` (read with a default header)
    is really an order export with metadata rows above the header, return the
    sanitized order lines; otherwise return ``df`` unchanged."""
    if is_order_export(list(df.columns)):
        return df
    raw = pd.concat([pd.DataFrame([list(df.columns)], columns=df.columns), df], ignore_index=True)
    raw.columns = range(raw.shape[1])
    if find_header_row(raw) is None:
        return df
    lines = normalize_export(raw)
    return lines.rename(columns=CANONICAL_LABELS)


CANONICAL_LABELS = {
    "order_id": "Mã ĐH",
    "date": "Ngày chứng từ",
    "source": "Nguồn",
    "status": "Trạng thái đơn hàng",
    "return_status": "Trạng thái trả hàng",
    "sku": "Mã hàng",
    "name": "Tên hàng",
    "quantity": "Số lượng",
    "amount": "Tổng tiền hàng",
    "return_sku": "Mã hàng trả",
    "return_quantity": "Số lượng trả",
}


def read_order_lines(data: bytes, fmt: str) -> pd.DataFrame:
    buf = io.BytesIO(data)
    if fmt == "excel":
        raw = pd.read_excel(buf, header=None, dtype=object)
    elif fmt == "csv":
        raw = pd.read_csv(buf, header=None, dtype=str, keep_default_na=True, skip_blank_lines=False, on_bad_lines="skip", engine="python")
    elif fmt == "parquet":
        df = pd.read_parquet(buf)
        raw = pd.concat([pd.DataFrame([list(df.columns)]), pd.DataFrame(df.to_numpy())], ignore_index=True)
    elif fmt == "json":
        df = pd.read_json(buf)
        raw = pd.concat([pd.DataFrame([list(df.columns)]), pd.DataFrame(df.to_numpy())], ignore_index=True)
    else:
        raise ValueError(f"unsupported format {fmt}")
    return normalize_export(raw)


# ── Cleaning ────────────────────────────────────────────────────────────────


def _parse_dates(s: pd.Series) -> pd.Series:
    if pd.api.types.is_datetime64_any_dtype(s):
        return s
    txt = s.astype(str).str.strip()
    out = pd.to_datetime(txt, format="%d/%m/%Y %H:%M:%S", errors="coerce")
    for fmt in ("%d/%m/%Y %H:%M", "%d/%m/%Y", "%Y-%m-%d %H:%M:%S", "%Y-%m-%d"):
        miss = out.isna()
        if not miss.any():
            break
        out[miss] = pd.to_datetime(txt[miss], format=fmt, errors="coerce")
    miss = out.isna()
    if miss.any():
        out[miss] = pd.to_datetime(txt[miss], errors="coerce", dayfirst=True)
    return out


def _num(s: pd.Series) -> pd.Series:
    if pd.api.types.is_numeric_dtype(s):
        return s.astype(float)
    return pd.to_numeric(s.astype(str).str.replace(r"[^\d.\-]", "", regex=True).replace("", np.nan), errors="coerce")


@dataclass
class PrepStats:
    lines: int = 0
    orders: int = 0
    cancelledOrders: int = 0
    cancelledLines: int = 0
    zeroPriceLines: int = 0
    invalidLines: int = 0
    returnedUnits: float = 0
    usedLines: int = 0
    usedUnits: float = 0
    excludedTopItems: list[dict[str, Any]] = field(default_factory=list)


def series_key(sku: str, level: str) -> str:
    sku = str(sku).strip()
    if level == "model":
        return sku.split("-", 1)[0].strip() or sku
    return sku


def series_name(name: Any, level: str) -> str:
    name = "" if name is None or (isinstance(name, float) and np.isnan(name)) else str(name).strip()
    if level == "model":
        return name.split(" - ", 1)[0].strip()
    return name


def prepare_lines(lines: pd.DataFrame, level: Literal["model", "sku"] = "model", exclude_zero_price: bool = True, subtract_returns: bool = False) -> tuple[pd.DataFrame, PrepStats]:
    df = lines.copy()
    st = PrepStats(lines=len(df))
    if "order_id" in df:
        df["order_id"] = df["order_id"].ffill()
    df["date"] = _parse_dates(df["date"]) if "date" in df else pd.NaT
    if "order_id" in df:
        df["date"] = df.groupby("order_id")["date"].transform(lambda s: s.ffill().bfill())
        if "status" in df:
            df["status"] = df.groupby("order_id")["status"].transform(lambda s: s.ffill().bfill())
        st.orders = int(df["order_id"].nunique())
    df["quantity"] = _num(df["quantity"])

    returned = pd.DataFrame(columns=["date", "sku", "quantity"])
    if subtract_returns and "return_sku" in df and "return_quantity" in df:
        r = df[df["return_sku"].notna()][["date", "return_sku", "return_quantity"]].copy()
        r.columns = ["date", "sku", "quantity"]
        r["quantity"] = _num(r["quantity"]).fillna(0)
        returned = r[r["quantity"] > 0]

    df = df[df["sku"].notna() & (df["sku"].astype(str).str.strip() != "")]
    if "status" in df:
        cancelled = df["status"].map(lambda v: any(k in _fold(v) for k in CANCELLED) if isinstance(v, str) else False)
        st.cancelledLines = int(cancelled.sum())
        if "order_id" in df:
            st.cancelledOrders = int(df.loc[cancelled, "order_id"].nunique())
            if len(returned):
                returned = returned[~returned.index.isin(df.index[cancelled])]
        df = df[~cancelled]
    if exclude_zero_price and "amount" in df:
        amt = _num(df["amount"])
        zero = amt.fillna(0) <= 0
        st.zeroPriceLines = int(zero.sum())
        if zero.any():
            top = df[zero].assign(n=df.loc[zero, "quantity"].fillna(1)).groupby(df.loc[zero, "name"] if "name" in df else df.loc[zero, "sku"])["n"].sum().sort_values(ascending=False).head(8)
            st.excludedTopItems = [{"name": str(k), "units": float(v)} for k, v in top.items()]
        df = df[~zero]
    bad = df["date"].isna() | df["quantity"].isna() | (df["quantity"] <= 0)
    st.invalidLines = int(bad.sum())
    df = df[~bad]

    out = pd.DataFrame(
        {
            "day": df["date"].dt.normalize(),
            "key": df["sku"].map(lambda s: series_key(s, level)),
            "name": (df["name"] if "name" in df else df["sku"]).map(lambda n: series_name(n, level)),
            "units": df["quantity"].astype(float),
        }
    )
    if len(returned):
        returned = returned[returned["date"].notna()]
        neg = pd.DataFrame({"day": returned["date"].dt.normalize(), "key": returned["sku"].map(lambda s: series_key(s, level)), "name": "", "units": -returned["quantity"].astype(float)})
        neg = neg[neg["key"].isin(set(out["key"]))]
        st.returnedUnits = float(-neg["units"].sum())
        out = pd.concat([out, neg], ignore_index=True)
    st.usedLines = int((out["units"] > 0).sum())
    st.usedUnits = float(out["units"].sum())
    return out, st


# ── Forecasting ─────────────────────────────────────────────────────────────


def daily_matrix(prepared: pd.DataFrame) -> tuple[np.ndarray, pd.DatetimeIndex, list[str], dict[str, str]]:
    """Series x day matrix of units. Days before a product's first sale are NaN
    (product not yet on sale), later days without sales are 0."""
    if prepared.empty:
        raise ValueError("Không còn dòng bán hàng hợp lệ sau khi lọc")
    days = pd.date_range(prepared["day"].min(), prepared["day"].max(), freq="D")
    grid = prepared.groupby(["key", "day"])["units"].sum().unstack(fill_value=0.0).reindex(columns=days, fill_value=0.0)
    names = prepared[prepared["name"] != ""].groupby("key")["name"].agg(lambda s: s.value_counts().index[0]).to_dict()
    keys = list(grid.index.astype(str))
    if len(keys) > MAX_SERIES:
        raise ValueError(f"Quá nhiều sản phẩm ({len(keys)}); tối đa {MAX_SERIES}. Hãy dự báo theo mẫu thay vì từng mã")
    mat = grid.to_numpy(dtype=float).clip(min=0)
    positive = mat > 0
    first = np.where(positive.any(axis=1), positive.argmax(axis=1), mat.shape[1])
    for i, f in enumerate(first):
        mat[i, :f] = np.nan
    return mat, days, keys, {k: names.get(k, k) for k in keys}


def _features(hist: np.ndarray, t: int, dows: np.ndarray, series_mean: np.ndarray, start: np.ndarray) -> np.ndarray:
    """Feature rows for predicting column ``t`` of ``hist`` for every series."""
    n = hist.shape[0]
    cols = []
    for lag in LAGS:
        cols.append(hist[:, t - lag] if t - lag >= 0 else np.full(n, np.nan))
    for w in (7, 14, 28):
        lo = max(0, t - w)
        win = hist[:, lo:t]
        with np.errstate(all="ignore"):
            cols.append(np.nanmean(win, axis=1) if win.shape[1] else np.full(n, np.nan))
    cols.append(np.full(n, float(dows[t])))
    cols.append(series_mean)
    cols.append((t - start).astype(float))
    return np.column_stack(cols)


def _series_stats(hist: np.ndarray, upto: int) -> tuple[np.ndarray, np.ndarray]:
    part = hist[:, :upto]
    started = ~np.isnan(part)
    start = np.where(started.any(axis=1), started.argmax(axis=1), upto)
    with np.errstate(all="ignore"):
        mean = np.nanmean(part, axis=1)
    return np.nan_to_num(mean, nan=0.0), start


def _fit(hist: np.ndarray, upto: int, dows: np.ndarray, seed: int = 0):
    from sklearn.ensemble import HistGradientBoostingRegressor

    mean, start = _series_stats(hist, upto)
    X, y = [], []
    for t in range(1, upto):
        active = ~np.isnan(hist[:, t])
        if not active.any():
            continue
        X.append(_features(hist, t, dows, mean, start)[active])
        y.append(hist[active, t])
    if not X:
        raise ValueError("Chưa đủ dữ liệu để huấn luyện")
    model = HistGradientBoostingRegressor(loss="poisson", learning_rate=0.05, max_iter=300, max_leaf_nodes=15, min_samples_leaf=20, l2_regularization=1.0, random_state=seed)
    model.fit(np.vstack(X), np.concatenate(y))
    return model, mean, start


def _predict_recursive(model, hist: np.ndarray, upto: int, horizon: int, dows: np.ndarray, mean: np.ndarray, start: np.ndarray) -> np.ndarray:
    work = np.concatenate([hist[:, :upto], np.full((hist.shape[0], horizon), np.nan)], axis=1)
    active = start < upto
    for h in range(horizon):
        t = upto + h
        pred = np.clip(model.predict(_features(work, t, dows, mean, start)), 0, None)
        work[:, t] = np.where(active, pred, np.nan)
    return np.nan_to_num(work[:, upto:], nan=0.0)


def _weekday_shape(hist: np.ndarray, upto: int, dows: np.ndarray, horizon: int) -> np.ndarray:
    """Shop-wide weekday profile (mean 1.0) for the forecast days, so flat
    baselines still follow the usual busy/quiet days without changing totals."""
    daily = np.nansum(hist[:, :upto], axis=0)
    wd = dows[:upto]
    prof = np.array([daily[wd == d].mean() if (wd == d).any() else np.nan for d in range(7)])
    if np.isnan(prof).any() or prof.mean() <= 0:
        return np.ones(horizon)
    prof = prof / prof.mean()
    shape = prof[dows[upto : upto + horizon]]
    return shape * (horizon / shape.sum()) if shape.sum() > 0 else np.ones(horizon)


def _flat(daily_rate: np.ndarray, shape: np.ndarray) -> np.ndarray:
    return np.nan_to_num(daily_rate, nan=0.0)[:, None] * shape[None, :]


def _baseline_mean(hist: np.ndarray, upto: int, horizon: int, shape: np.ndarray, window: int = 7) -> np.ndarray:
    with np.errstate(all="ignore"):
        m = np.nanmean(hist[:, max(0, upto - window) : upto], axis=1)
    return _flat(m, shape)


def _baseline_weighted(hist: np.ndarray, upto: int, horizon: int, shape: np.ndarray) -> np.ndarray:
    """Weighted weekly level: 60% last week, 30% the week before, 10% the
    4-week average. Robust to one-off spikes while still following trends."""
    h = np.nan_to_num(hist[:, :upto], nan=0.0)
    w1 = h[:, max(0, upto - 7) :].sum(axis=1)
    w2 = h[:, max(0, upto - 14) : max(0, upto - 7)].sum(axis=1)
    w4 = h[:, max(0, upto - 28) :].sum(axis=1) / 4
    return _flat((0.6 * w1 + 0.3 * w2 + 0.1 * w4) / 7, shape)


def _baseline_seasonal(hist: np.ndarray, upto: int, horizon: int) -> np.ndarray:
    out = np.zeros((hist.shape[0], horizon))
    for h in range(horizon):
        src = upto - 7 + (h % 7)
        out[:, h] = np.nan_to_num(hist[:, src], nan=0.0) if src >= 0 else 0.0
    return out


def _score(actual: np.ndarray, pred: np.ndarray) -> dict[str, float]:
    """Errors for one backtest window. ``weeklyWape`` compares each product's
    window total (what matters for restocking); ``wape`` compares day by day."""
    a = np.nan_to_num(actual, nan=0.0)
    total = float(np.abs(a).sum())
    return {
        "actual": total,
        "dailyErr": float(np.abs(a - pred).sum()),
        "weeklyErr": float(np.abs(a.sum(axis=1) - pred.sum(axis=1)).sum()),
        "totalErr": abs(float(pred.sum()) - total),
        "cells": float(a.size),
    }


def _summarize(parts: list[dict[str, float]]) -> dict[str, float]:
    tot = sum(p["actual"] for p in parts)
    cells = sum(p["cells"] for p in parts) or 1.0
    ratio = (lambda k: round(sum(p[k] for p in parts) / tot, 4) if tot else 0.0)
    return {"weeklyWape": ratio("weeklyErr"), "wape": ratio("dailyErr"), "totalError": ratio("totalErr"), "mae": round(sum(p["dailyErr"] for p in parts) / cells, 4)}


METHOD_LABELS = {
    "gbm_global": "Gradient Boosting chung cho mọi sản phẩm (Poisson)",
    "blend": "Kết hợp Gradient Boosting và trung bình 7 ngày",
    "mean_7d": "Trung bình 7 ngày gần nhất",
    "weighted_4w": "Trung bình có trọng số 4 tuần gần nhất",
    "seasonal_7d": "Lặp lại tuần trước (cùng thứ)",
}


def _candidates(mat: np.ndarray, cut: int, horizon: int, dows: np.ndarray) -> dict[str, np.ndarray]:
    shape = _weekday_shape(mat, cut, dows, horizon)
    model, mean, start = _fit(mat, cut, dows)
    gbm = _predict_recursive(model, mat, cut, horizon, dows, mean, start)
    avg = _baseline_mean(mat, cut, horizon, shape)
    return {
        "gbm_global": gbm,
        "blend": (gbm + avg) / 2,
        "mean_7d": avg,
        "weighted_4w": _baseline_weighted(mat, cut, horizon, shape),
        "seasonal_7d": _baseline_seasonal(mat, cut, horizon),
    }


def forecast_sales(prepared: pd.DataFrame, horizon: int = 7, history_days: int = 28, backtest_windows: int = 3) -> dict[str, Any]:
    if not 1 <= horizon <= 28:
        raise ValueError("horizon must be between 1 and 28")
    mat, days, keys, names = daily_matrix(prepared)
    n_days = mat.shape[1]
    if n_days < MIN_HISTORY_DAYS:
        raise ValueError(f"Cần ít nhất {MIN_HISTORY_DAYS} ngày dữ liệu (hiện có {n_days} ngày)")
    future_days = pd.date_range(days[-1] + pd.Timedelta(days=1), periods=horizon, freq="D")
    dows = days.append(future_days).dayofweek.to_numpy()

    # Rolling-origin backtest: forecast each of the last few weeks from the data
    # available before it, then keep the method with the lowest per-product
    # weekly error (ties favour the simpler method).
    bt = min(horizon, 7)
    cuts = [n_days - bt * (w + 1) for w in range(backtest_windows)]
    cuts = [c for c in cuts if c >= MIN_HISTORY_DAYS - 7] or [n_days - bt]
    parts: dict[str, list[dict[str, float]]] = {}
    for cut in cuts:
        actual = mat[:, cut : cut + bt]
        for name, pred in _candidates(mat, cut, bt, dows).items():
            parts.setdefault(name, []).append(_score(actual, pred))
    scores = {name: _summarize(p) for name, p in parts.items()}
    simplicity = {"mean_7d": 0, "seasonal_7d": 1, "weighted_4w": 2, "blend": 3, "gbm_global": 4}
    best = min(scores, key=lambda k: (scores[k]["weeklyWape"], simplicity[k]))

    fc = _candidates(mat, n_days, horizon, dows)[best]

    hist = np.nan_to_num(mat, nan=0.0)
    h0 = max(0, n_days - history_days)
    last7 = hist[:, max(0, n_days - 7) :].sum(axis=1)
    prev7 = hist[:, max(0, n_days - 14) : max(0, n_days - 7)].sum(axis=1)
    active_days = (~np.isnan(mat)).sum(axis=1)
    series = []
    for i, k in enumerate(keys):
        total = float(fc[i].sum())
        series.append(
            {
                "key": k,
                "name": names.get(k, k),
                "history": [round(float(v), 2) for v in hist[i, h0:]],
                "forecast": [round(float(v), 2) for v in fc[i]],
                "forecastTotal": round(total, 1),
                "last7Total": float(last7[i]),
                "prev7Total": float(prev7[i]),
                "totalUnits": float(hist[i].sum()),
                "activeDays": int(active_days[i]),
                "lowData": bool(active_days[i] < 14 or hist[i].sum() < 10),
            }
        )
    series.sort(key=lambda s: (-s["forecastTotal"], -s["totalUnits"], s["key"]))
    return {
        "horizon": horizon,
        "dataStart": days[0].date().isoformat(),
        "dataEnd": days[-1].date().isoformat(),
        "dataDays": n_days,
        "historyDates": [d.date().isoformat() for d in days[h0:]],
        "forecastDates": [d.date().isoformat() for d in future_days],
        "method": best,
        "methodLabel": METHOD_LABELS[best],
        "backtest": {"days": bt, "windows": len(cuts), "from": days[min(cuts)].date().isoformat(), "to": days[-1].date().isoformat(), "scores": scores, "labels": METHOD_LABELS},
        "totals": {
            "history": [round(float(v), 2) for v in hist[:, h0:].sum(axis=0)],
            "forecast": [round(float(v), 2) for v in fc.sum(axis=0)],
            "forecastTotal": round(float(fc.sum()), 1),
            "last7Total": float(last7.sum()),
            "prev7Total": float(prev7.sum()),
        },
        "seriesCount": len(series),
        "series": series,
    }


def run(data: bytes, fmt: str, level: Literal["model", "sku"] = "model", horizon: int = 7, exclude_zero_price: bool = True, subtract_returns: bool = False) -> dict[str, Any]:
    lines = read_order_lines(data, fmt)
    prepared, stats = prepare_lines(lines, level=level, exclude_zero_price=exclude_zero_price, subtract_returns=subtract_returns)
    result = forecast_sales(prepared, horizon=horizon)
    result["level"] = level
    result["options"] = {"excludeZeroPrice": exclude_zero_price, "subtractReturns": subtract_returns}
    result["prep"] = stats.__dict__
    return result
