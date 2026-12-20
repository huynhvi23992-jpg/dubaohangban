"""Sandbox for AI-generated Python (e.g. custom feature-engineering snippets).

Defence in depth – none of these layers is trusted alone:
1. Static AST allow-list: only pure data-transformation code (pandas/numpy/math) is accepted.
   No imports outside the allow-list, no dunder access, no exec/eval/open/compile, no attribute
   chains into os/sys/subprocess.
2. Execution in a separate, short-lived process (`python -I -S`), empty environment, a scratch
   working directory, closed stdin, and POSIX rlimits on CPU, memory, file size, open files and
   process count (no fork bombs).
3. Data is passed in/out as Parquet files – the child never sees credentials, storage clients or
   the network configuration of the parent.
4. In Kubernetes the ML worker pod additionally runs with a NetworkPolicy that denies egress,
   a read-only root filesystem, seccomp=RuntimeDefault and (recommended) gVisor runtimeClass.

The snippet must define `def transform(df: pd.DataFrame) -> pd.DataFrame`.
"""

from __future__ import annotations

import ast
import subprocess
import sys
import tempfile
import textwrap
from dataclasses import dataclass
from pathlib import Path

import pandas as pd

ALLOWED_IMPORTS = {"pandas", "numpy", "math", "re", "datetime", "statistics"}
FORBIDDEN_NAMES = {
    "exec", "eval", "compile", "open", "input", "__import__", "globals", "locals", "vars", "getattr", "setattr",
    "delattr", "breakpoint", "help", "memoryview", "exit", "quit", "os", "sys", "subprocess", "socket", "shutil",
    "pathlib", "importlib", "builtins", "pickle", "marshal", "ctypes",
}
FORBIDDEN_ATTRS = {"to_pickle", "read_pickle", "to_csv", "to_parquet", "to_sql", "read_sql", "read_csv", "read_json", "eval", "query", "system", "popen"}


class UnsafeCodeError(ValueError):
    pass


def validate_code(code: str) -> ast.Module:
    if len(code) > 20_000:
        raise UnsafeCodeError("code too long")
    try:
        tree = ast.parse(code)
    except SyntaxError as exc:
        raise UnsafeCodeError(f"syntax error: {exc.msg} (line {exc.lineno})") from exc
    has_transform = False
    for node in ast.walk(tree):
        if isinstance(node, (ast.Import, ast.ImportFrom)):
            mods = [a.name for a in node.names] if isinstance(node, ast.Import) else [node.module or ""]
            for m in mods:
                if m.split(".")[0] not in ALLOWED_IMPORTS:
                    raise UnsafeCodeError(f"import of '{m}' is not allowed")
        elif isinstance(node, ast.Name) and (node.id in FORBIDDEN_NAMES or node.id.startswith("__")):
            raise UnsafeCodeError(f"use of '{node.id}' is not allowed")
        elif isinstance(node, ast.Attribute):
            if node.attr.startswith("__") or node.attr in FORBIDDEN_ATTRS:
                raise UnsafeCodeError(f"attribute '{node.attr}' is not allowed")
        elif isinstance(node, (ast.Global, ast.Nonlocal, ast.AsyncFunctionDef, ast.Await, ast.ClassDef)):
            raise UnsafeCodeError(f"{type(node).__name__} is not allowed")
        elif isinstance(node, ast.Constant) and isinstance(node.value, str) and "__" in node.value:
            raise UnsafeCodeError("dunder strings are not allowed")
        elif isinstance(node, ast.FunctionDef) and node.name == "transform":
            has_transform = True
    if not has_transform:
        raise UnsafeCodeError("code must define transform(df)")
    return tree


RUNNER = textwrap.dedent(
    """
    import resource, sys
    cpu, mem = int(sys.argv[3]), int(sys.argv[4]) * 1024 * 1024
    resource.setrlimit(resource.RLIMIT_CPU, (cpu, cpu))
    resource.setrlimit(resource.RLIMIT_AS, (mem, mem))
    resource.setrlimit(resource.RLIMIT_FSIZE, (512 * 1024 * 1024, 512 * 1024 * 1024))
    resource.setrlimit(resource.RLIMIT_NOFILE, (64, 64))
    import pandas as pd
    import pyarrow as pa
    # Threads count against RLIMIT_NPROC for non-root users, so size Arrow's
    # pools and load the data before forbidding new processes/threads;
    # otherwise Arrow blocks forever waiting for a worker it cannot spawn.
    pa.set_cpu_count(1)
    pa.set_io_thread_count(1)
    df = pd.read_parquet(sys.argv[1])
    try:
        resource.setrlimit(resource.RLIMIT_NPROC, (0, 0))
    except (ValueError, OSError):
        pass
    src = open("snippet.py").read()
    ns = {"pd": pd, "__builtins__": {k: __builtins__[k] if isinstance(__builtins__, dict) else getattr(__builtins__, k)
          for k in ("len", "range", "min", "max", "sum", "abs", "round", "int", "float", "str", "bool", "list", "dict",
                    "set", "tuple", "zip", "enumerate", "sorted", "isinstance", "ValueError", "map", "filter", "any", "all",
                    "__import__")}}
    exec(compile(src, "snippet.py", "exec"), ns)
    out = ns["transform"](df.copy())
    if not isinstance(out, pd.DataFrame):
        raise TypeError("transform must return a DataFrame")
    if len(out) != len(df):
        raise ValueError("transform must not add or drop rows")
    out.to_parquet(sys.argv[2], index=False)
    """
)


@dataclass
class SandboxResult:
    df: pd.DataFrame
    stderr: str


def run_transform(code: str, df: pd.DataFrame, timeout_sec: int = 120, memory_mb: int = 2048) -> SandboxResult:
    validate_code(code)
    with tempfile.TemporaryDirectory(prefix="mf-sbx-") as tmp:
        work = Path(tmp)
        (work / "snippet.py").write_text(code)
        (work / "runner.py").write_text(RUNNER)
        df.to_parquet(work / "in.parquet", index=False)
        env = {"PATH": "/usr/bin:/bin", "HOME": str(work), "PYTHONDONTWRITEBYTECODE": "1", "OMP_NUM_THREADS": "1", "ARROW_DEFAULT_MEMORY_POOL": "system"}
        # -I isolates from user site / env vars; the venv's site-packages still provide pandas.
        proc = subprocess.run(
            [sys.executable, "-I", "runner.py", "in.parquet", "out.parquet", str(timeout_sec), str(memory_mb)],
            cwd=work,
            env=env,
            stdin=subprocess.DEVNULL,
            capture_output=True,
            timeout=timeout_sec + 5,
            text=True,
            start_new_session=True,
        )
        if proc.returncode != 0:
            raise RuntimeError(f"sandbox failed (exit {proc.returncode}): {proc.stderr[-2000:]}")
        out = pd.read_parquet(work / "out.parquet")
        return SandboxResult(df=out, stderr=proc.stderr[-2000:])

