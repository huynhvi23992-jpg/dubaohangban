"""Writes the server-side (Python) forecast for the shared Sapo-like fixture, with
the Gradient Boosting candidate disabled, so test/parity.test.ts can check that
the in-browser port gives the same answer.

    cd services/ml && .venv/bin/python ../../apps/forecast-web/test/make_expected.py
"""

import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(ROOT / "services/ml"))

from app import sales_forecast as sf  # noqa: E402

sf._gbm_weekly = lambda *a, **k: None  # the browser version has no GBM
data = (ROOT / "apps/web/e2e/fixtures/sapo-orders.xlsx").read_bytes()
out = {}
for level in ("model", "sku"):
    for horizon in (7, 14):
        out[f"{level}-{horizon}"] = sf.run(data, "excel", level=level, horizon=horizon)
# A longer plain CSV (200 days, 6 products) so the learned-weights methods run.
import numpy as np  # noqa: E402
import pandas as pd  # noqa: E402

rng = np.random.default_rng(7)
days = pd.date_range("2026-01-01", periods=200)
rows = []
for t, d in enumerate(days):
    for p in range(6):
        rate = (1 + p) * (1.3 if d.day_of_week >= 5 else 1.0) * (1 + 0.004 * t * (p % 3 - 1))
        for _ in range(rng.poisson(max(rate, 0.1))):
            rows.append({"date": d.strftime("%d/%m/%Y 10:00:00"), "order_id": f"O{len(rows)}", "sku": f"P{p}-{'SML'[rng.integers(0, 3)]}", "name": f"Sản phẩm {p} - size", "quantity": 1, "amount": 100000})
rows.append({"date": "15/03/2026 09:00:00", "order_id": "BULK1", "sku": "P1-S", "name": "Sản phẩm 1 - size", "quantity": 900, "amount": 1})
csv = pd.DataFrame(rows).to_csv(index=False)
(Path(__file__).parent / "long.csv").write_text(csv)
for level in ("model", "sku"):
    out[f"long-{level}"] = sf.run(csv.encode(), "csv", level=level, horizon=7)


def finite(o):  # same as the ML API (pydantic): inf/nan -> null
    if isinstance(o, dict):
        return {k: finite(v) for k, v in o.items()}
    if isinstance(o, list):
        return [finite(v) for v in o]
    if isinstance(o, float) and not np.isfinite(o):
        return None
    return o


(Path(__file__).parent / "expected.json").write_text(json.dumps(finite(out), ensure_ascii=False, default=float))
print("ok", {k: v["method"] for k, v in out.items()})
