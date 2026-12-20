"""Object-storage abstraction: s3:// (AWS S3, MinIO, R2) and file:// (dev/tests)."""

from __future__ import annotations

import hashlib
import io
import os
from pathlib import Path
from urllib.parse import urlparse

import pandas as pd

from .config import get_settings


def _s3():
    import boto3

    s = get_settings()
    return boto3.client(
        "s3",
        endpoint_url=s.s3_endpoint or None,
        region_name=s.s3_region,
        aws_access_key_id=s.s3_access_key_id,
        aws_secret_access_key=s.s3_secret_access_key,
    )


def _local_path(uri: str) -> Path:
    root = Path(get_settings().local_storage_root).resolve()
    path = Path(urlparse(uri).path).resolve()
    if root != path and root not in path.parents:
        raise PermissionError("file:// uri outside of local storage root")
    return path


def read_bytes(uri: str) -> bytes:
    if uri.startswith("file://"):
        return _local_path(uri).read_bytes()
    if uri.startswith("s3://"):
        p = urlparse(uri)
        obj = _s3().get_object(Bucket=p.netloc, Key=p.path.lstrip("/"))
        return obj["Body"].read()
    raise ValueError("unsupported uri")


def write_bytes(uri: str, data: bytes, content_type: str = "application/octet-stream") -> str:
    """Write and return the sha256 of the content."""
    if uri.startswith("file://"):
        path = _local_path(uri)
        path.parent.mkdir(parents=True, exist_ok=True)
        tmp = path.with_suffix(path.suffix + ".tmp")
        tmp.write_bytes(data)
        os.replace(tmp, path)
    elif uri.startswith("s3://"):
        p = urlparse(uri)
        _s3().put_object(Bucket=p.netloc, Key=p.path.lstrip("/"), Body=data, ContentType=content_type)
    else:
        raise ValueError("unsupported uri")
    return hashlib.sha256(data).hexdigest()


def join(prefix: str, name: str) -> str:
    return prefix.rstrip("/") + "/" + name


def read_dataframe(uri: str, fmt: str, nrows: int | None = None) -> pd.DataFrame:
    raw = io.BytesIO(read_bytes(uri))
    if fmt in ("csv", "excel"):
        from .sales_forecast import maybe_normalize

        # Sales-platform exports (e.g. Sapo) carry filter rows above the real
        # header and customer contact columns: keep only the order lines.
        df = pd.read_csv(raw, nrows=nrows, low_memory=False) if fmt == "csv" else pd.read_excel(raw, nrows=nrows)
        return maybe_normalize(df)
    if fmt == "json":
        df = pd.read_json(raw)
        return df.head(nrows) if nrows else df
    if fmt == "parquet":
        df = pd.read_parquet(raw)
        return df.head(nrows) if nrows else df
    raise ValueError(f"unsupported format {fmt}")


def write_dataframe(uri: str, df: pd.DataFrame) -> str:
    if uri.endswith(".parquet"):
        buf = io.BytesIO()
        df.to_parquet(buf, index=False)
        return write_bytes(uri, buf.getvalue(), "application/vnd.apache.parquet")
    return write_bytes(uri, df.to_csv(index=False).encode(), "text/csv")
