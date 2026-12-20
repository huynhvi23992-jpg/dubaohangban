"""Job bodies executed inside spawned worker processes."""

from __future__ import annotations

from typing import Any

import pandas as pd

from . import codegen, sandbox, serving, storage, training
from .config import get_settings
from .jobs import JobStore
from .schemas import BatchPredictRequest, TrainRequest


def train_job(job_id: str, payload: dict[str, Any], store: JobStore) -> None:
    req = TrainRequest.model_validate(payload)
    settings = get_settings()

    def report(progress: float, message: str, event: dict[str, Any] | None = None) -> None:
        store.update(job_id, progress=round(progress, 4), message=message)
        store.event(job_id, {"progress": round(progress, 4), "message": message, **(event or {})})

    report(0.01, "Đang tải dữ liệu", {"type": "loading"})
    df = storage.read_dataframe(req.dataset.uri, req.dataset.format)

    if req.customFeatureCode:
        report(0.05, "Chạy mã đặc trưng tuỳ chỉnh trong sandbox", {"type": "sandbox"})
        df = sandbox.run_transform(req.customFeatureCode, df, settings.sandbox_timeout_sec, settings.sandbox_memory_mb).df

    out = training.train(df, req.spec, report, lambda: store.cancel_requested(job_id))

    artifact_uri = storage.join(req.outputPrefix, "model.joblib")
    sha = storage.write_bytes(artifact_uri, out.bundle_bytes)
    files = codegen.render_all(req.spec, req.dataset.format, out.result, req.spec.objective[:60])
    generated = {}
    for name, content in files.items():
        uri = storage.join(req.outputPrefix, f"generated/{name}")
        generated[name] = {"uri": uri, "sha256": storage.write_bytes(uri, content.encode(), "text/plain; charset=utf-8"), "sizeBytes": len(content.encode())}

    result = {**out.result, "artifact": {"uri": artifact_uri, "sha256": sha, "sizeBytes": len(out.bundle_bytes)}, "generated": generated}
    store.update(job_id, status="SUCCEEDED", progress=1, message="Hoàn tất", result=result)
    store.event(job_id, {"type": "succeeded", "progress": 1, "best": out.result["best"]["algorithm"]})


def batch_job(job_id: str, payload: dict[str, Any], store: JobStore) -> None:
    req = BatchPredictRequest.model_validate(payload)
    df = storage.read_dataframe(req.input.uri, req.input.format)
    chunk = 1000
    outputs: list[Any] = []
    total = max(len(df), 1)
    for start in range(0, len(df), chunk):
        if store.cancel_requested(job_id):
            store.update(job_id, status="CANCELLED")
            return
        records = df.iloc[start : start + chunk].astype(object).where(df.notna(), None).to_dict("records")
        preds = serving.predict(req.artifactUri, req.artifactSha256, records)["predictions"]
        outputs.extend(serving.flatten_prediction(p) for p in preds)
        store.update(job_id, progress=round(min(start + chunk, total) / total, 4), message=f"{min(start + chunk, total)}/{total} dòng")
    result_df = df.copy()
    result_df["prediction"] = outputs
    sha = storage.write_dataframe(req.outputUri, result_df)
    store.update(job_id, status="SUCCEEDED", progress=1, result={"outputUri": req.outputUri, "sha256": sha, "rowCount": len(result_df)})


def extract_sql(connection_string: str, query: str, output_uri: str, max_rows: int) -> dict[str, Any]:
    """Run a read-only SELECT and store the result as Parquet."""
    from sqlalchemy import create_engine, text

    engine = create_engine(connection_string.replace("postgres://", "postgresql+psycopg://").replace("postgresql://", "postgresql+psycopg://"), pool_pre_ping=True)
    with engine.connect() as conn:
        if engine.dialect.name == "postgresql":
            conn.execute(text("SET TRANSACTION READ ONLY"))
            conn.execute(text("SET statement_timeout = 120000"))
        df = pd.read_sql_query(text(f"SELECT * FROM ({query}) AS q LIMIT :n"), conn, params={"n": max_rows})
    sha = storage.write_dataframe(output_uri, df)
    return {"uri": output_uri, "sha256": sha, "rowCount": len(df), "columnCount": df.shape[1]}
