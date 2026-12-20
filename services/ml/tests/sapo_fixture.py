"""Synthetic order export laid out like a Sapo "Danh sách đơn hàng" file.

All names, phones and addresses are fake. Used by the tests and to build the
web e2e fixture (``python -m tests.sapo_fixture out.xlsx``).
"""

from __future__ import annotations

import sys

import numpy as np
import pandas as pd

HEADER = [
    "STT", "Mã ĐH", "Ngày chứng từ", "Ngày duyệt đơn", "Nguồn", "Thanh toán dự kiến", "Trạng thái đơn hàng",
    "Trạng thái xử lý", "Trạng thái đóng gói", "Trạng thái thanh toán", "Trạng thái trả hàng", "Tên khách hàng",
    "Điện thoại KH", "Nhân viên tạo đơn", "Mã hàng", "Tên hàng", "Loại sản phẩm", "Số lượng", "Tổng tiền hàng",
    "Phí vận chuyển", "Khách phải trả", "Người nhận hàng", "Số điện thoại", "Địa chỉ giao hàng", "Tỉnh thành",
    "Mã hàng trả", "Tên hàng trả", "Số lượng", "Giá hàng trả",
]
PRODUCTS = {
    "101": ("ÁO POLO TEST", 350_000, 4.0, 0.03),
    "102": ("QUẦN JEAN TEST", 450_000, 2.5, 0.0),
    "103": ("ÁO SƠ MI TEST", 400_000, 1.0, -0.01),
}
COLORS = ["DEN", "TRANG"]
SIZES = ["M", "L"]
FAKE_PHONE = "0900000"
BULK_UNITS = 500


def build_raw(days: int = 56, seed: int = 0, start: str = "2026-10-01") -> pd.DataFrame:
    rng = np.random.default_rng(seed)
    rows: list[list[object]] = []
    order_no = 1
    dates = pd.date_range(start, periods=days, freq="D")
    for t, day in enumerate(dates):
        weekend = 1.3 if day.day_of_week >= 5 else 1.0
        for code, (name, price, base, growth) in PRODUCTS.items():
            for _ in range(rng.poisson(base * weekend * (1 + growth) ** t)):
                color, size = rng.choice(COLORS), rng.choice(SIZES)
                status = "Đã hủy" if rng.random() < 0.1 else "Hoàn thành"
                returned = status == "Hoàn thành" and rng.random() < 0.05
                oid = f"SON{order_no:05d}"
                when = day + pd.Timedelta(minutes=int(rng.integers(0, 1439)))
                stamp = when.strftime("%d/%m/%Y %H:%M:%S")
                cust = f"Khách {order_no}"
                phone = f"{FAKE_PHONE}{order_no % 1000:03d}"
                sku = f"{code}-{color}-{size}"
                line = [order_no, oid, stamp, stamp, "HAFOS FB", "", status, "", "", "", "Trả hàng toàn bộ" if returned else "Chưa trả hàng", cust, phone, "NV A",
                        sku, f"{name} - {color} - {size}", "Sản phẩm thường", 1, price, 30_000, price + 30_000, cust, phone, f"{order_no} Đường Giả", "TP HCM",
                        sku if returned else None, f"{name} - {color} - {size}" if returned else None, 1 if returned else None, price if returned else None]
                gift = [None, oid, stamp, stamp, "HAFOS FB", "", status, "", "", "", "Chưa trả hàng", cust, phone, "NV A",
                        "55", "BAO TEST", "Sản phẩm thường", 1, 0, None, None, cust, phone, f"{order_no} Đường Giả", "TP HCM", None, None, None, None]
                rows += [line, gift]
                order_no += 1
        if t == days // 2:  # one wholesale order that must not count as retail demand
            stamp = (day + pd.Timedelta(hours=10)).strftime("%d/%m/%Y %H:%M:%S")
            rows.append([order_no, f"SON{order_no:05d}", stamp, stamp, "Hỏa Tốc", "", "Hoàn thành", "", "", "", "Chưa trả hàng", "Khách sỉ", f"{FAKE_PHONE}999", "NV A",
                         "101-DEN-M", "ÁO POLO TEST - DEN - M", "Sản phẩm thường", BULK_UNITS, 350_000 * BULK_UNITS, 0, 0, "Khách sỉ", f"{FAKE_PHONE}999", "Kho sỉ", "TP HCM", None, None, None, None])
            order_no += 1
    width = len(HEADER)
    meta = [[None] * width for _ in range(6)]
    meta[0][1] = "Danh sách đơn hàng"
    meta[2][2], meta[2][3] = "Chi nhánh", "KHO TEST"
    meta[3][2], meta[3][3], meta[3][4] = "Ngày tạo", "Từ", dates[0].strftime("%d/%m/%Y")
    meta[4][2] = "Sản phẩm"
    return pd.DataFrame(meta + [[None] * width, HEADER] + rows)


def to_xlsx(raw: pd.DataFrame, path: str) -> None:
    raw.to_excel(path, header=False, index=False)


if __name__ == "__main__":
    to_xlsx(build_raw(), sys.argv[1])
