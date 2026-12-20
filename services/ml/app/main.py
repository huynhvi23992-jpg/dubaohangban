"""ModelForge ML service – internal API (only reachable from the NestJS API / workers)."""

from __future__ import annotations

import hmac
import logging
import time
import uuid
from contextlib import asynccontextmanager
from typing import Any

import pandas as pd
import structlog
from fastapi import Depends, FastAPI, HTTPException, Request
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import JSONResponse, Response
from prometheus_client import CONTENT_TYPE_LATEST, Counter, Histogram, generate_latest
from pydantic import BaseModel

from . import codegen, drift, sales_forecast, sandbox, serving, storage, workers
from .config import get_settings
from .jobs import JobManager, JobStore
from .profiling import profile_dataframe
from .schemas import BatchPredictRequest, CodegenRequest, DriftRequest, PredictRequest, ProfileRequest, SalesForecastRequest, SqlExtractRequest, TrainRequest

structlog.configure(processors=[structlog.contextvars.merge_contextvars, structlog.processors.add_log_level, structlog.processors.TimeStamper(fmt="iso"), structlog.processors.JSONRenderer()])
log = structlog.get_logger("ml")
logging.basicConfig(level=get_settings().log_level)

REQS = Counter("mf_ml_requests_total", "ML service requests", ["route", "status"])
LAT = Histogram("mf_ml_request_seconds", "ML service latency", ["route"])
PRED_LAT = Histogram("mf_ml_predict_seconds", "Prediction latency", buckets=(0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5))

manager: JobManager


@asynccontextmanager
async def lifespan(app: FastAPI):
    global manager
    s = get_settings()
    if s.env == "production" and len(s.ml_service_token) < 32:
        raise RuntimeError("ML_SERVICE_TOKEN must be set (>=32 chars) in production")
    manager = JobManager(s.max_concurrent_jobs)
    yield


app = FastAPI(title="ModelForge ML Service", version="0.1.0", lifespan=lifespan, docs_url=None if get_settings().env == "production" else "/docs")


@app.middleware("http")
async def context_middleware(request: Request, call_next):
    cid = request.headers.get("x-correlation-id") or str(uuid.uuid4())
    structlog.contextvars.bind_contextvars(correlation_id=cid, path=request.url.path)
    start = time.perf_counter()
    try:
        response = await call_next(request)
    except Exception:  # noqa: BLE001
        log.exception("unhandled_error")
        response = JSONResponse({"error": "internal_error", "correlationId": cid}, status_code=500)
    route = request.scope.get("route").path if request.scope.get("route") else request.url.path
    LAT.labels(route).observe(time.perf_counter() - start)
    REQS.labels(route, response.status_code).inc()
    response.headers["x-correlation-id"] = cid
    log.info("request", method=request.method, status=response.status_code, ms=round((time.perf_counter() - start) * 1000, 1))
    structlog.contextvars.clear_contextvars()
    return response


def require_token(request: Request) -> None:
    expected = get_settings().ml_service_token
    if not expected:
        if get_settings().env == "production":
            raise HTTPException(503, "service token not configured")
        return
    header = request.headers.get("authorization", "")
    supplied = header.removeprefix("Bearer ").strip()
    if not hmac.compare_digest(supplied.encode(), expected.encode()):
        raise HTTPException(401, "unauthorized")


auth = [Depends(require_token)]


@app.exception_handler(serving.InputValidationError)
async def _input_error(_: Request, exc: serving.InputValidationError):
    return JSONResponse({"error": "invalid_input", "details": exc.errors}, status_code=422)


@app.exception_handler(serving.IntegrityError)
async def _integrity_error(_: Request, exc: serving.IntegrityError):
    log.error("artifact_integrity_failure", detail=str(exc))
    return JSONResponse({"error": "artifact_integrity"}, status_code=409)


@app.exception_handler(sandbox.UnsafeCodeError)
async def _unsafe(_: Request, exc: sandbox.UnsafeCodeError):
    return JSONResponse({"error": "unsafe_code", "detail": str(exc)}, status_code=422)


@app.exception_handler(PermissionError)
async def _forbidden(_: Request, exc: PermissionError):
    return JSONResponse({"error": "forbidden_location"}, status_code=403)


@app.exception_handler(ValueError)
async def _value_error(_: Request, exc: ValueError):
    return JSONResponse({"error": "bad_request", "detail": str(exc)[:1000]}, status_code=400)


@app.get("/health")
def health() -> dict[str, Any]:
    return {"status": "ok"}


@app.get("/ready")
def ready() -> dict[str, Any]:
    try:
        JobStore().r.ping()
    except Exception as exc:  # noqa: BLE001
        raise HTTPException(503, f"redis unavailable: {exc.__class__.__name__}") from exc
    return {"status": "ready", "runningJobs": manager.running()}


@app.get("/metrics")
def metrics() -> Response:
    return Response(generate_latest(), media_type=CONTENT_TYPE_LATEST)


@app.post("/v1/profile", dependencies=auth)
async def profile(req: ProfileRequest) -> dict[str, Any]:
    def work():
        df = storage.read_dataframe(req.dataset.uri, req.dataset.format, nrows=req.sampleRows if req.dataset.format in ("csv", "excel") else None)
        if len(df) > req.sampleRows:
            df = df.sample(req.sampleRows, random_state=0)
        return profile_dataframe(df, req.targetColumn)

    return await run_in_threadpool(work)


@app.post("/v1/forecast/sales", dependencies=auth)
async def forecast_sales(req: SalesForecastRequest) -> dict[str, Any]:
    def work():
        data = storage.read_bytes(req.dataset.uri)
        return sales_forecast.run(data, req.dataset.format, level=req.level, horizon=req.horizon, exclude_zero_price=req.excludeZeroPrice, subtract_returns=req.subtractReturns, max_units_per_order=req.maxUnitsPerOrder)

    return await run_in_threadpool(work)


@app.post("/v1/extract/sql", dependencies=auth)
async def extract_sql(req: SqlExtractRequest) -> dict[str, Any]:
    return await run_in_threadpool(workers.extract_sql, req.connectionString, req.query, req.outputUri, req.maxRows)


@app.post("/v1/jobs/train", status_code=202, dependencies=auth)
def submit_train(req: TrainRequest) -> dict[str, Any]:
    if req.customFeatureCode:
        sandbox.validate_code(req.customFeatureCode)  # fail fast before queueing
    try:
        manager.submit(req.runId, "train", workers.train_job, req.model_dump(mode="json"))
    except RuntimeError as exc:
        raise HTTPException(429, "worker at capacity, retry later") from exc
    return {"jobId": req.runId, "status": "QUEUED"}


@app.post("/v1/jobs/batch", status_code=202, dependencies=auth)
def submit_batch(req: BatchPredictRequest) -> dict[str, Any]:
    try:
        manager.submit(req.jobId, "batch", workers.batch_job, req.model_dump(mode="json"))
    except RuntimeError as exc:
        raise HTTPException(429, "worker at capacity, retry later") from exc
    return {"jobId": req.jobId, "status": "QUEUED"}


@app.get("/v1/jobs/{job_id}", dependencies=auth)
def job_status(job_id: str) -> dict[str, Any]:
    st = JobStore().get(job_id)
    if st is None:
        raise HTTPException(404, "job not found")
    return st


@app.post("/v1/jobs/{job_id}/cancel", dependencies=auth)
def cancel_job(job_id: str) -> dict[str, Any]:
    return {"jobId": job_id, "cancelled": manager.cancel(job_id)}


@app.post("/v1/predict", dependencies=auth)
async def predict(req: PredictRequest) -> dict[str, Any]:
    start = time.perf_counter()
    out = await run_in_threadpool(serving.predict, req.artifactUri, req.artifactSha256, req.records)
    PRED_LAT.observe(time.perf_counter() - start)
    return out


@app.post("/v1/drift", dependencies=auth)
async def drift_check(req: DriftRequest) -> dict[str, Any]:
    bundle = await run_in_threadpool(serving.cache().get, req.artifactUri, req.artifactSha256)
    return drift.compute_drift(bundle["reference"], pd.DataFrame.from_records(req.records), req.predictions)


@app.post("/v1/codegen", dependencies=auth)
def generate(req: CodegenRequest) -> dict[str, str]:
    return codegen.render_all(req.spec, req.datasetFormat, req.results, req.modelName)


class ValidateCodeRequest(BaseModel):
    code: str


@app.post("/v1/sandbox/validate", dependencies=auth)
def validate_snippet(req: ValidateCodeRequest) -> dict[str, Any]:
    sandbox.validate_code(req.code)
    return {"ok": True}
