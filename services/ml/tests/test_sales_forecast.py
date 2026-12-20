import os

import numpy as np
import pandas as pd
import pytest
from fastapi.testclient import TestClient

from app import sales_forecast as sf
from app import storage
from app.main import app

from .sapo_fixture import BULK_UNITS, FAKE_PHONE, build_raw, to_xlsx

H = {"Authorization": f"Bearer {os.environ['ML_SERVICE_TOKEN']}"}


@pytest.fixture(scope="module")
def raw():
    return build_raw()


@pytest.fixture(scope="module")
def xlsx_bytes(raw, tmp_path_factory):
    path = tmp_path_factory.mktemp("sapo") / "orders.xlsx"
    to_xlsx(raw, str(path))
    return path.read_bytes()


def test_normalize_finds_header_and_drops_personal_data(xlsx_bytes):
    lines = sf.read_order_lines(xlsx_bytes, "excel")
    assert {"order_id", "date", "sku", "quantity", "amount", "status", "return_sku", "return_quantity"} <= set(lines.columns)
    dump = lines.astype(str).to_csv()
    assert FAKE_PHONE not in dump and "Khách " not in dump and "Đường Giả" not in dump
    # The returned quantity is the "Số lượng" after "Mã hàng trả", not the sold one.
    assert lines.columns.tolist().count("quantity") == 1


def test_prepare_filters_cancelled_gifts_and_groups_by_model(xlsx_bytes, raw):
    lines = sf.read_order_lines(xlsx_bytes, "excel")
    prepared, st = sf.prepare_lines(lines, level="model")
    body = raw.iloc[8:]
    sold = body[(body[14] != "55") & (body[6] != "Đã hủy") & (body[17] != BULK_UNITS)]
    assert prepared["units"].sum() == pytest.approx(sold[17].astype(float).sum())
    assert st.bulkUnits == BULK_UNITS and st.bulkOrders[0]["units"] == BULK_UNITS
    with_bulk, st_all = sf.prepare_lines(lines, level="model", max_units_per_order=None)
    assert with_bulk["units"].sum() == pytest.approx(prepared["units"].sum() + BULK_UNITS) and not st_all.bulkOrders
    assert set(prepared["key"]) == {"101", "102", "103"}
    assert prepared.groupby("key")["name"].first()["101"] == "ÁO POLO TEST"
    assert st.cancelledOrders > 0 and st.zeroPriceLines > 0
    assert st.excludedTopItems[0]["name"] == "BAO TEST"

    by_sku, _ = sf.prepare_lines(lines, level="sku")
    assert by_sku["key"].nunique() == 12

    net, st2 = sf.prepare_lines(lines, level="model", subtract_returns=True)
    assert st2.returnedUnits > 0
    assert net["units"].sum() == pytest.approx(prepared["units"].sum() - st2.returnedUnits)


def test_forecast_shapes_totals_and_trend(xlsx_bytes):
    out = sf.run(xlsx_bytes, "excel", level="model", horizon=7)
    assert out["horizon"] == 7 and len(out["forecastDates"]) == 7
    assert pd.Timestamp(out["forecastDates"][0]) == pd.Timestamp(out["dataEnd"]) + pd.Timedelta(days=1)
    assert out["method"] in out["backtest"]["scores"]
    assert 3 <= out["backtest"]["windows"] <= 16
    assert set(out["backtest"]["scores"]) >= {"last_week", "avg_2w", "weighted_4w"}
    assert out["method"] in out["backtest"]["scores"] and not out["backtest"]["scores"][out["method"]].get("partial")
    assert 0 < out["backtest"]["stockCoverage"] <= 1
    assert "_internal" not in out
    assert out["totals"]["low"] <= out["totals"]["forecastTotal"] <= out["totals"]["high"]
    keys = [s["key"] for s in out["series"]]
    assert keys[0] == "101"  # the growing best-seller is ranked first
    for s in out["series"]:
        assert len(s["forecast"]) == 7 and min(s["forecast"]) >= 0
        assert s["forecastTotal"] == pytest.approx(sum(s["forecast"]), abs=0.2)
        assert s["dormant"] is False
        assert s["low"] <= s["forecastTotal"] + 0.1 and s["stock80"] >= s["forecastTotal"] - 0.1
        assert len(s["history"]) == 28
    assert out["totals"]["forecastTotal"] == pytest.approx(sum(s["forecastTotal"] for s in out["series"]), abs=0.5)
    # Forecast of the best seller is in the same ballpark as its last week.
    top = out["series"][0]
    assert 0.5 * top["last7Total"] <= top["forecastTotal"] <= 1.6 * top["last7Total"] + 3
    assert "Khách" not in str(out) and FAKE_PHONE not in str(out)


def test_sku_level_splits_model_forecast_by_share(xlsx_bytes):
    model = sf.run(xlsx_bytes, "excel", level="model")
    sku = sf.run(xlsx_bytes, "excel", level="sku")
    assert sku["seriesCount"] == 12 and all("-" in s["key"] for s in sku["series"])
    by_group: dict[str, float] = {}
    for s in sku["series"]:
        by_group[s["group"]] = by_group.get(s["group"], 0) + s["forecastTotal"]
    for m in model["series"]:
        assert by_group[m["key"]] == pytest.approx(m["forecastTotal"], abs=0.3)
    assert sku["backtest"]["scores"][sku["method"]]["weeklyWape"] >= 0
    assert "màu/size" in sku["methodLabel"]


def test_learned_methods_need_enough_history():
    rng = np.random.default_rng(3)
    days = pd.date_range("2026-01-01", periods=160)
    rows = [{"date": d.strftime("%Y-%m-%d"), "sku": f"M{p}-X", "quantity": int(rng.poisson(2 + p))} for d in days for p in range(4)]
    out = sf.run(pd.DataFrame(rows).to_csv(index=False).encode(), "csv", level="model")
    assert {"learned_12w", "blend", "gbm_weekly"} <= set(out["backtest"]["scores"])
    assert out["backtest"]["windows"] == 16


def test_plain_csv_without_metadata_rows():
    rng = np.random.default_rng(1)
    days = pd.date_range("2026-01-01", periods=40)
    rows = [{"date": d.strftime("%Y-%m-%d"), "sku": f"P{p}", "quantity": int(rng.poisson(3 + p))} for d in days for p in range(3)]
    data = pd.DataFrame(rows).to_csv(index=False).encode()
    out = sf.run(data, "csv", level="sku", horizon=5)
    assert out["seriesCount"] == 3 and len(out["forecastDates"]) == 5


def test_requires_enough_days_and_columns():
    short = pd.DataFrame({"date": ["2026-01-01", "2026-01-02"], "sku": ["A", "A"], "quantity": [1, 2]}).to_csv(index=False).encode()
    with pytest.raises(ValueError, match="ít nhất"):
        sf.run(short, "csv")
    with pytest.raises(ValueError, match="tiêu đề"):
        sf.run(pd.DataFrame({"x": [1]}).to_csv(index=False).encode(), "csv")


def test_generic_reader_sanitizes_exports(storage_root, raw):
    path = storage_root / "sapo" / "orders.xlsx"
    path.parent.mkdir(parents=True, exist_ok=True)
    to_xlsx(raw, str(path))
    df = storage.read_dataframe(f"file://{path}", "excel")
    assert "Mã hàng" in df.columns and "Ngày chứng từ" in df.columns
    assert not set(df.columns) & {"Tên khách hàng", "Điện thoại KH", "Số điện thoại", "Địa chỉ giao hàng", "Người nhận hàng"}
    assert FAKE_PHONE not in df.astype(str).to_csv()
    # A normal dataset is untouched.
    plain = storage_root / "sapo" / "plain.csv"
    pd.DataFrame({"a": [1, 2], "b": ["x", "y"]}).to_csv(plain, index=False)
    assert storage.read_dataframe(f"file://{plain}", "csv").columns.tolist() == ["a", "b"]


def test_endpoint(storage_root, raw):
    path = storage_root / "sapo" / "api.xlsx"
    path.parent.mkdir(parents=True, exist_ok=True)
    to_xlsx(raw, str(path))
    with TestClient(app) as c:
        body = {"dataset": {"uri": f"file://{path}", "format": "excel"}, "level": "model", "horizon": 7}
        assert c.post("/v1/forecast/sales", json=body).status_code == 401
        r = c.post("/v1/forecast/sales", json=body, headers=H)
        assert r.status_code == 200, r.text
        assert r.json()["seriesCount"] == 3 and r.json()["prep"]["cancelledOrders"] > 0
        assert c.post("/v1/forecast/sales", json={**body, "horizon": 99}, headers=H).status_code == 422
        bad = c.post("/v1/forecast/sales", json={**body, "dataset": {"uri": "file:///etc/passwd", "format": "csv"}}, headers=H)
        assert bad.status_code == 403
