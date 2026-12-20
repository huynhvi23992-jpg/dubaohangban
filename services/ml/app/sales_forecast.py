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
    bulkOrders: list[dict[str, Any]] = field(default_factory=list)
    bulkUnits: float = 0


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


def prepare_lines(
    lines: pd.DataFrame,
    level: Literal["model", "sku"] = "model",
    exclude_zero_price: bool = True,
    subtract_returns: bool = False,
    max_units_per_order: Optional[float] = 50,
) -> tuple[pd.DataFrame, PrepStats]:
    """``max_units_per_order``: orders with more sold units than this are bulk /
    wholesale outliers (e.g. one 2,000-unit order) and are left out, because a
    single such order would dominate weeks of normal retail demand."""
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
    if max_units_per_order:
        group = df["order_id"] if "order_id" in df else pd.Series(df.index.astype(str), index=df.index)
        per_order = df.groupby(group)["quantity"].transform("sum")
        bulk = per_order > max_units_per_order
        if bulk.any():
            agg = df[bulk].groupby(group[bulk]).agg(units=("quantity", "sum"), date=("date", "first")).sort_values("units", ascending=False)
            st.bulkUnits = float(agg["units"].sum())
            st.bulkOrders = [{"orderId": str(k), "date": v["date"].date().isoformat(), "units": float(v["units"])} for k, v in agg.head(20).iterrows()]
            df = df[~bulk]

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


def _weekday_shape(hist: np.ndarray, upto: int, dows: np.ndarray, horizon: int) -> np.ndarray:
    """Shop-wide weekday profile for the forecast days (sums to ``horizon``), so a
    weekly level is spread over busy and quiet days without changing totals."""
    lo = max(0, upto - 56)
    daily = np.nansum(hist[:, lo:upto], axis=0)
    wd = dows[lo:upto]
    prof = np.array([daily[wd == d].mean() if (wd == d).any() else np.nan for d in range(7)])
    if np.isnan(prof).any() or prof.mean() <= 0:
        return np.ones(horizon)
    shape = (prof / prof.mean())[dows[upto : upto + horizon]]
    return shape * (horizon / shape.sum()) if shape.sum() > 0 else np.ones(horizon)


N_LAGS = 12  # weekly lags used by the learned methods
MIN_LEARN_ORIGINS = 8


def _weekly_lags(h: np.ndarray, end: int, k: int = N_LAGS) -> np.ndarray:
    """``k`` x series matrix: units sold in the week ending at ``end`` (lag 1), the week before, ..."""
    return np.array([h[:, max(0, end - 7 * i) : max(0, end - 7 * (i - 1))].sum(axis=1) for i in range(1, k + 1)])


def _w4(lags: np.ndarray) -> np.ndarray:
    return 0.6 * lags[0] + 0.3 * lags[1] + 0.1 * lags[:4].mean(axis=0)


def _learned_weights(h: np.ndarray, upto: int, horizon: int) -> Optional[np.ndarray]:
    """Non-negative weights over the last 12 weeks, fitted on every past week
    (all products together) to predict the following ``horizon`` days."""
    from scipy.optimize import nnls

    origins = list(range(7 * 4, upto - horizon + 1, 7))
    if len(origins) < MIN_LEARN_ORIGINS:
        return None
    A = np.vstack([_weekly_lags(h, e).T for e in origins])
    b = np.concatenate([h[:, e : e + horizon].sum(axis=1) * 7 / horizon for e in origins])
    w, _ = nnls(A, b)
    return w


def _gbm_features(h: np.ndarray, started: np.ndarray, end: int, month: int) -> np.ndarray:
    lags = _weekly_lags(h, end, 8)
    m4, m8 = lags[:4].mean(axis=0), lags.mean(axis=0)
    shop1, shop2 = lags[0].sum(), lags[1].sum()
    age = (end - np.where(started[:, :end].any(axis=1), started[:, :end].argmax(axis=1), end)) / 7.0
    n = h.shape[0]
    return np.column_stack([*lags, m4, m8, lags[0] / (m4 + 1), age, np.full(n, shop1), np.full(n, shop1 / (shop2 + 1)), np.full(n, month)])


def _gbm_weekly(h: np.ndarray, started: np.ndarray, days: pd.DatetimeIndex, upto: int, horizon: int, step: int) -> Optional[np.ndarray]:
    """Direct model: one gradient-boosting regressor for all products predicting
    the next-``horizon``-day total from weekly lags, trend and product age."""
    from sklearn.ensemble import HistGradientBoostingRegressor

    origins = list(range(56, upto - horizon + 1, step))
    if len(origins) < MIN_LEARN_ORIGINS * 7 // step:
        return None
    X, y = [], []
    for e in origins:
        act = started[:, :e].any(axis=1)
        X.append(_gbm_features(h, started, e, days[e].month)[act])
        y.append(h[act, e : e + horizon].sum(axis=1) * 7 / horizon)
    model = HistGradientBoostingRegressor(loss="poisson", learning_rate=0.05, max_iter=200, max_leaf_nodes=15, min_samples_leaf=40, l2_regularization=1.0, random_state=0)
    model.fit(np.vstack(X), np.concatenate(y))
    month = (days[upto - 1] + pd.Timedelta(days=1)).month
    pred = np.clip(model.predict(_gbm_features(h, started, upto, month)), 0, None)
    return np.where(started[:, :upto].any(axis=1), pred, 0.0)


METHOD_LABELS = {
    "last_week": "Bằng tuần gần nhất",
    "avg_2w": "Trung bình 2 tuần gần nhất",
    "weighted_4w": "Trung bình có trọng số 4 tuần (60% / 30% / 10%)",
    "learned_12w": "Trọng số 12 tuần học từ lịch sử bán",
    "blend": "Kết hợp trọng số 4 tuần và trọng số học từ lịch sử",
    "gbm_weekly": "Gradient Boosting chung cho mọi sản phẩm (Poisson)",
}
SIMPLICITY = {k: i for i, k in enumerate(METHOD_LABELS)}


def _weekly_levels(h: np.ndarray, started: np.ndarray, days: pd.DatetimeIndex, upto: int, horizon: int, gbm_step: int) -> dict[str, np.ndarray]:
    """Expected units per 7 days for every series, from data before ``upto``."""
    lags = _weekly_lags(h, upto)
    out = {"last_week": lags[0], "avg_2w": lags[:2].mean(axis=0), "weighted_4w": _w4(lags)}
    w = _learned_weights(h, upto, horizon)
    if w is not None:
        out["learned_12w"] = w @ lags
        out["blend"] = (out["weighted_4w"] + out["learned_12w"]) / 2
    g = _gbm_weekly(h, started, days, upto, horizon, gbm_step)
    if g is not None:
        out["gbm_weekly"] = g
    return {k: np.clip(v, 0, None) for k, v in out.items()}


def _summarize(parts: list[tuple[np.ndarray, np.ndarray]]) -> dict[str, float]:
    actual = np.concatenate([a for a, _ in parts])
    pred = np.concatenate([p for _, p in parts])
    tot = float(actual.sum())
    shop_err = sum(abs(float(a.sum()) - float(p.sum())) for a, p in parts)
    if not tot:
        return {"weeklyWape": 0.0, "totalError": 0.0, "bias": 0.0}
    return {
        "weeklyWape": round(float(np.abs(actual - pred).sum()) / tot, 4),
        "totalError": round(shop_err / tot, 4),
        "bias": round((float(pred.sum()) - tot) / tot, 4),
    }


BUCKETS = (2, 5, 15, np.inf)  # below 2 units the Poisson spread is used


def _interval_table(parts: list[tuple[np.ndarray, np.ndarray]]) -> list[dict[str, float]]:
    """Empirical spread of actual sales around the forecast, from the backtest,
    by forecast size: quantiles of actual / forecast (10%, 80%, 90%)."""
    actual = np.concatenate([a for a, _ in parts])
    pred = np.concatenate([p for _, p in parts])
    table = []
    for lo, hi in zip(BUCKETS[:-1], BUCKETS[1:]):
        m = (pred >= lo) & (pred < hi)
        if m.sum() >= 20:
            r = actual[m] / np.maximum(pred[m], 0.5)
            q10, q80, q90 = np.quantile(r, [0.1, 0.8, 0.9])
            cover = float(np.mean((actual[m] >= q10 * pred[m]) & (actual[m] <= q90 * pred[m])))
            table.append({"min": float(lo), "max": float(hi), "q10": round(float(q10), 3), "q80": round(float(q80), 3), "q90": round(float(q90), 3), "n": int(m.sum()), "coverage": round(cover, 3)})
    return table


def _apply_interval(pred: np.ndarray, table: list[dict[str, float]]) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """10%-90% range and the 80% quantile ("enough stock 8 times out of 10")."""
    from scipy.stats import poisson

    lo, hi = poisson.ppf(0.1, pred).astype(float), poisson.ppf(0.9, pred).astype(float)
    p80 = poisson.ppf(0.8, pred).astype(float)
    for i, v in enumerate(pred):
        row = next((t for t in table if t["min"] <= v < t["max"]), None)
        if row is None and table and v >= BUCKETS[0]:
            row = table[-1] if v >= table[-1]["min"] else table[0]
        if row is not None:
            lo[i], p80[i], hi[i] = row["q10"] * v, row["q80"] * v, row["q90"] * v
    p80 = np.maximum(p80, pred)  # never suggest less than the forecast itself
    return np.nan_to_num(lo), np.nan_to_num(p80), np.nan_to_num(hi)


def _stock_coverage(parts: list[tuple[np.ndarray, np.ndarray]], table: list[dict[str, float]]) -> Optional[float]:
    """Share of product-weeks (with a non-zero forecast) in the backtest where the
    suggested stock would have covered actual sales."""
    if not parts:
        return None
    a = np.concatenate([x for x, _ in parts])
    p = np.concatenate([y for _, y in parts])
    m = p > 0
    if not m.any():
        return None
    _, p80, _ = _apply_interval(p[m], table)
    return round(float(np.mean(a[m] <= np.ceil(p80 - 1e-9))), 3)


def forecast_sales(prepared: pd.DataFrame, horizon: int = 7, history_days: int = 28, max_windows: int = 16) -> dict[str, Any]:
    if not 1 <= horizon <= 28:
        raise ValueError("horizon must be between 1 and 28")
    mat, days, keys, names = daily_matrix(prepared)
    n_days = mat.shape[1]
    if n_days < MIN_HISTORY_DAYS:
        raise ValueError(f"Cần ít nhất {MIN_HISTORY_DAYS} ngày dữ liệu (hiện có {n_days} ngày)")
    h = np.nan_to_num(mat, nan=0.0)
    started = ~np.isnan(mat)
    future_days = pd.date_range(days[-1] + pd.Timedelta(days=1), periods=horizon, freq="D")
    dows = days.append(future_days).dayofweek.to_numpy()
    gbm_step = 1 if len(keys) <= 150 else (3 if len(keys) <= 600 else 7)

    # Rolling-origin backtest: for each of the most recent weeks, forecast the
    # next `bt` days using only earlier data, and compare with what was sold.
    bt = min(horizon, max(1, n_days - 14))
    cuts = [c for c in range(n_days - bt, 13, -7)][:max_windows]
    cuts.reverse()
    per_method: dict[str, list[tuple[np.ndarray, np.ndarray]]] = {}
    seen: list[set[str]] = []
    levels_by_cut: dict[int, dict[str, np.ndarray]] = {}
    for cut in cuts:
        levels = _weekly_levels(h, started, days, cut, bt, gbm_step)
        levels_by_cut[cut] = levels
        actual = h[:, cut : cut + bt].sum(axis=1)
        active = started[:, :cut].any(axis=1)
        seen.append(set(levels))
        for name, lvl in levels.items():
            per_method.setdefault(name, []).append((actual[active], (lvl * bt / 7)[active]))
    # Compare methods only on windows where every method could run.
    common = set.intersection(*seen) if seen else {"weighted_4w"}
    windows = sum(1 for s in seen if common <= s)
    scores = {}
    for name in common:
        parts = per_method[name][-windows:]
        scores[name] = _summarize(parts)
    best = min(scores, key=lambda k: (scores[k]["weeklyWape"], SIMPLICITY[k]))
    for name in set(per_method) - common:  # report partially evaluated methods too
        scores[name] = {**_summarize(per_method[name]), "partial": True}
    interval = _interval_table(per_method[best][-windows:])
    shop_ratio = np.array([a.sum() / p.sum() for a, p in per_method[best][-windows:] if p.sum() > 0])
    shop_q = np.quantile(shop_ratio, [0.1, 0.9]) if len(shop_ratio) >= 5 else np.array([0.7, 1.3])

    levels = _weekly_levels(h, started, days, n_days, horizon, gbm_step)
    level = levels[best]
    shape = _weekday_shape(mat, n_days, dows, horizon)
    fc = (level / 7)[:, None] * shape[None, :]
    totals_fc = fc.sum(axis=1)
    lo, p80, hi = _apply_interval(totals_fc, interval)

    h0 = max(0, n_days - history_days)
    last7 = h[:, max(0, n_days - 7) :].sum(axis=1)
    prev7 = h[:, max(0, n_days - 14) : max(0, n_days - 7)].sum(axis=1)
    active_days = started.sum(axis=1)
    series = []
    for i, k in enumerate(keys):
        series.append(
            {
                "key": k,
                "name": names.get(k, k),
                "history": [round(float(v), 2) for v in h[i, h0:]],
                "forecast": [round(float(v), 2) for v in fc[i]],
                "forecastTotal": round(float(totals_fc[i]), 1),
                "low": round(float(lo[i]), 1),
                "high": round(float(hi[i]), 1),
                "stock80": int(np.ceil(p80[i] - 1e-9)) if totals_fc[i] > 0 else 0,
                "last7Total": float(last7[i]),
                "prev7Total": float(prev7[i]),
                "totalUnits": float(h[i].sum()),
                "activeDays": int(active_days[i]),
                "lowData": bool(active_days[i] < 28 or h[i].sum() < 10),
                "dormant": bool(h[i, max(0, n_days - 56) :].sum() == 0),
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
        "backtest": {
            "days": bt,
            "windows": windows,
            "from": days[cuts[-windows]].date().isoformat() if windows else days[0].date().isoformat(),
            "to": days[min(n_days - 1, cuts[-1] + bt - 1)].date().isoformat() if cuts else days[-1].date().isoformat(),
            "scores": scores,
            "labels": METHOD_LABELS,
            "interval": interval,
            "stockCoverage": _stock_coverage(per_method[best][-windows:], interval),
        },
        "totals": {
            "history": [round(float(v), 2) for v in h[:, h0:].sum(axis=0)],
            "forecast": [round(float(v), 2) for v in fc.sum(axis=0)],
            "forecastTotal": round(float(fc.sum()), 1),
            "low": round(float(fc.sum()) * float(shop_q[0]), 1),
            "high": round(float(fc.sum()) * float(shop_q[1]), 1),
            "last7Total": float(last7.sum()),
            "prev7Total": float(prev7.sum()),
        },
        "seriesCount": len(series),
        "series": series,
        # Internal, removed before the result leaves this module.
        "_internal": {"keys": keys, "cuts": cuts[-windows:] if windows else [], "bt": bt, "levelsByCut": {c: levels_by_cut[c][best] for c in (cuts[-windows:] if windows else [])}, "fc": fc},
    }


def _sku_shares(h: np.ndarray, groups: np.ndarray, upto: int, weeks: int = 8, decay: float = 0.85, prior: float = 0.1) -> np.ndarray:
    """Share of each SKU within its product model, from the last ``weeks`` weeks
    (recent weeks weigh more). SKUs with no sale in that period get no share."""
    lags = _weekly_lags(h, upto, weeks)
    w = decay ** np.arange(weeks)
    recent = (lags * w[:, None]).sum(axis=0)
    score = np.where(recent > 0, recent + prior, 0.0)
    totals = np.bincount(groups, weights=score)
    share = np.divide(score, totals[groups], out=np.zeros_like(score), where=totals[groups] > 0)
    # A model whose SKUs all sold nothing recently: split evenly over SKUs ever sold.
    empty = totals[groups] == 0
    if empty.any():
        ever = h[:, :upto].sum(axis=1) > 0
        cnt = np.bincount(groups, weights=ever.astype(float))
        share = np.where(empty & ever, 1.0 / np.maximum(cnt[groups], 1), share)
    return share


def split_to_skus(model_result: dict[str, Any], prepared_sku: pd.DataFrame, history_days: int = 28) -> dict[str, Any]:
    """SKU forecast = product-model forecast x the SKU's recent share. SKU
    totals add up exactly to the model totals, and this avoids the systematic
    under-forecast that direct per-SKU methods show on sparse colour/size data."""
    internal = model_result["_internal"]
    model_keys: list[str] = internal["keys"]
    midx = {k: i for i, k in enumerate(model_keys)}
    mat, days, keys, names = daily_matrix(prepared_sku)
    h = np.nan_to_num(mat, nan=0.0)
    if days[-1].date().isoformat() != model_result["dataEnd"]:
        raise ValueError("SKU and model data cover different periods")
    groups_keys = [series_key(k, "model") for k in keys]
    keep = np.array([g in midx for g in groups_keys])
    groups = np.array([midx.get(g, 0) for g in groups_keys])
    n_days = h.shape[1]
    horizon = model_result["horizon"]

    # Backtest of the split on the same windows as the model-level selection.
    bt = internal["bt"]
    parts = []
    for cut in internal["cuts"]:
        lvl = internal["levelsByCut"][cut] * bt / 7
        pred = lvl[groups] * _sku_shares(h, groups, cut)
        active = keep & (mat[:, :cut] >= 0).any(axis=1)
        parts.append((h[active, cut : cut + bt].sum(axis=1), pred[active]))
    score = _summarize(parts) if parts else None

    share = _sku_shares(h, groups, n_days) * keep
    fc = internal["fc"][groups] * share[:, None]
    totals_fc = fc.sum(axis=1)
    sku_table = _interval_table(parts) if parts else []
    lo, p80, hi = _apply_interval(totals_fc, sku_table)
    h0 = max(0, n_days - history_days)
    last7 = h[:, max(0, n_days - 7) :].sum(axis=1)
    prev7 = h[:, max(0, n_days - 14) : max(0, n_days - 7)].sum(axis=1)
    active_days = (~np.isnan(mat)).sum(axis=1)
    series = []
    for i, k in enumerate(keys):
        if not keep[i] or (totals_fc[i] <= 0 and h[i, max(0, n_days - 56) :].sum() == 0):
            continue  # SKUs not sold for 8 weeks are left out of the table
        series.append(
            {
                "key": k,
                "name": names.get(k, k),
                "group": groups_keys[i],
                "share": round(float(share[i]), 4),
                "history": [round(float(v), 2) for v in h[i, h0:]],
                "forecast": [round(float(v), 2) for v in fc[i]],
                "forecastTotal": round(float(totals_fc[i]), 1),
                "low": round(float(lo[i]), 1),
                "high": round(float(hi[i]), 1),
                "stock80": int(np.ceil(p80[i] - 1e-9)) if totals_fc[i] > 0 else 0,
                "last7Total": float(last7[i]),
                "prev7Total": float(prev7[i]),
                "totalUnits": float(h[i].sum()),
                "activeDays": int(active_days[i]),
                "lowData": bool(active_days[i] < 28 or h[i].sum() < 10),
            }
        )
    series.sort(key=lambda s: (-s["forecastTotal"], -s["totalUnits"], s["key"]))
    out = {k: v for k, v in model_result.items() if k != "_internal"}
    out["series"] = series
    out["seriesCount"] = len(series)
    out["methodLabel"] = f"{model_result['methodLabel']}, chia theo tỷ lệ bán của từng màu/size 8 tuần gần nhất"
    out["backtest"] = {**model_result["backtest"], "modelLevelScores": model_result["backtest"]["scores"]}
    out["backtest"]["interval"] = sku_table
    out["backtest"]["stockCoverage"] = _stock_coverage(parts, sku_table)
    if score:
        # Only the chosen method was split to SKUs; it is the score that applies.
        out["backtest"]["scores"] = {model_result["method"]: score}
    return out


def run(
    data: bytes,
    fmt: str,
    level: Literal["model", "sku"] = "model",
    horizon: int = 7,
    exclude_zero_price: bool = True,
    subtract_returns: bool = False,
    max_units_per_order: Optional[float] = 50,
) -> dict[str, Any]:
    lines = read_order_lines(data, fmt)
    opts = dict(exclude_zero_price=exclude_zero_price, subtract_returns=subtract_returns, max_units_per_order=max_units_per_order)
    prepared, stats = prepare_lines(lines, level="model", **opts)
    result = forecast_sales(prepared, horizon=horizon)
    if level == "sku":
        prepared_sku, _ = prepare_lines(lines, level="sku", **opts)
        result = split_to_skus(result, prepared_sku)
    else:
        result.pop("_internal")
    result["level"] = level
    result["options"] = {"excludeZeroPrice": exclude_zero_price, "subtractReturns": subtract_returns, "maxUnitsPerOrder": max_units_per_order}
    result["prep"] = stats.__dict__
    return result
