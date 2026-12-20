"""Background job manager.

Each training / batch job runs in its own spawned process (crash isolation, hard cancellation via
terminate()). State and progress events are written to Redis so that any API replica can read them:

  mf:job:{id}              HASH   status, progress, message, error, result(json)
  mf:job:{id}:events       STREAM progress events (consumed by the API for SSE)
"""

from __future__ import annotations

import json
import multiprocessing as mp
import threading
import time
from typing import Any, Callable, Optional

import redis

from .config import get_settings

JOB_TTL_SEC = 7 * 24 * 3600
_ctx = mp.get_context("spawn")


def _redis() -> redis.Redis:
    return redis.Redis.from_url(get_settings().redis_url, decode_responses=True)


class JobStore:
    def __init__(self, client: Optional[redis.Redis] = None):
        self.r = client or _redis()

    def key(self, job_id: str) -> str:
        return f"mf:job:{job_id}"

    def init(self, job_id: str, kind: str) -> None:
        self.r.hset(self.key(job_id), mapping={"status": "QUEUED", "progress": 0, "message": "", "kind": kind, "createdAt": time.time()})
        self.r.expire(self.key(job_id), JOB_TTL_SEC)

    def update(self, job_id: str, **fields: Any) -> None:
        mapping = {k: (json.dumps(v) if isinstance(v, (dict, list)) else v) for k, v in fields.items() if v is not None}
        if mapping:
            self.r.hset(self.key(job_id), mapping=mapping)

    def event(self, job_id: str, payload: dict[str, Any]) -> None:
        self.r.xadd(f"{self.key(job_id)}:events", {"data": json.dumps(payload, default=str)}, maxlen=5000, approximate=True)
        self.r.expire(f"{self.key(job_id)}:events", JOB_TTL_SEC)

    def get(self, job_id: str) -> Optional[dict[str, Any]]:
        h = self.r.hgetall(self.key(job_id))
        if not h:
            return None
        return {
            "jobId": job_id,
            "status": h.get("status", "QUEUED"),
            "progress": float(h.get("progress", 0)),
            "message": h.get("message", ""),
            "error": h.get("error"),
            "result": json.loads(h["result"]) if h.get("result") else None,
        }

    def cancel_requested(self, job_id: str) -> bool:
        return self.r.hget(self.key(job_id), "cancel") == "1"


def _child(target: Callable[..., None], job_id: str, payload: dict[str, Any]) -> None:
    store = JobStore()
    store.update(job_id, status="RUNNING", startedAt=time.time())
    try:
        target(job_id, payload, store)
    except Exception as exc:  # noqa: BLE001
        from .training import Cancelled

        if isinstance(exc, Cancelled):
            store.update(job_id, status="CANCELLED", message="Đã huỷ")
            store.event(job_id, {"type": "cancelled"})
        else:
            store.update(job_id, status="FAILED", error=str(exc)[:2000])
            store.event(job_id, {"type": "failed", "error": str(exc)[:2000]})


class JobManager:
    def __init__(self, max_concurrent: int):
        self.max_concurrent = max_concurrent
        self.procs: dict[str, Any] = {}
        self.lock = threading.Lock()

    def running(self) -> int:
        with self.lock:
            for jid in [j for j, p in self.procs.items() if not p.is_alive()]:
                self.procs.pop(jid).join(timeout=0)
            return len(self.procs)

    def submit(self, job_id: str, kind: str, target: Callable[..., None], payload: dict[str, Any]) -> None:
        if self.running() >= self.max_concurrent:
            raise RuntimeError("busy")
        store = JobStore()
        store.init(job_id, kind)
        proc = _ctx.Process(target=_child, args=(target, job_id, payload), daemon=True, name=f"job-{job_id}")
        proc.start()
        with self.lock:
            self.procs[job_id] = proc

    def cancel(self, job_id: str) -> bool:
        store = JobStore()
        store.update(job_id, cancel="1")
        with self.lock:
            proc = self.procs.get(job_id)
        if proc is None:
            return False
        proc.join(timeout=10)  # cooperative cancel first
        if proc.is_alive():
            proc.terminate()
            store.update(job_id, status="CANCELLED", message="Đã huỷ (buộc dừng)")
            store.event(job_id, {"type": "cancelled"})
        return True
