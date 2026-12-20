import subprocess
import sys

import numpy as np
import pandas as pd
import pytest

from app import codegen, sandbox
from app.drift import build_reference, compute_drift
from app.schemas import ModelSpec


@pytest.mark.parametrize(
    "code",
    [
        "import os\ndef transform(df):\n    return df",
        "def transform(df):\n    return __import__('os').system('id')",
        "def transform(df):\n    open('/etc/passwd')\n    return df",
        "def transform(df):\n    return df.__class__.__bases__",
        "def transform(df):\n    df.to_csv('/tmp/x')\n    return df",
        "from subprocess import run\ndef transform(df):\n    return df",
        "def transform(df):\n    return __builtins__",
        "def f(df):\n    return df",
    ],
)
def test_sandbox_rejects_unsafe_code(code):
    with pytest.raises(sandbox.UnsafeCodeError):
        sandbox.validate_code(code)


def test_sandbox_runs_safe_transform():
    code = "import numpy as np\ndef transform(df):\n    df['log_x'] = np.log1p(df['x'])\n    return df"
    res = sandbox.run_transform(code, pd.DataFrame({"x": [0.0, 1.0, 3.0]}), timeout_sec=60)
    assert list(res.df.columns) == ["x", "log_x"]
    assert res.df["log_x"].iloc[2] == pytest.approx(np.log(4))


def test_sandbox_enforces_cpu_limit():
    code = "def transform(df):\n    while True:\n        pass\n    return df"
    with pytest.raises((RuntimeError, subprocess.TimeoutExpired)):
        sandbox.run_transform(code, pd.DataFrame({"x": [1]}), timeout_sec=2)


def test_drift_detects_shift():
    rng = np.random.default_rng(0)
    ref_df = pd.DataFrame({"a": rng.normal(0, 1, 5000), "c": rng.choice(["x", "y"], 5000)})
    ref = build_reference(ref_df, ["a"], ["c"])
    same = compute_drift(ref, pd.DataFrame({"a": rng.normal(0, 1, 2000), "c": rng.choice(["x", "y"], 2000)}))
    shifted = compute_drift(ref, pd.DataFrame({"a": rng.normal(2, 1, 2000), "c": ["x"] * 2000}))
    assert same["features"]["a"]["severity"] == "none"
    assert shifted["features"]["a"]["severity"] == "high"
    assert shifted["datasetDrift"] is True


def test_codegen_is_injection_safe_and_runs(tmp_path):
    from tests.conftest import make_churn

    df = make_churn(300).rename(columns={"tenure": "ten'ure\"); import os #"})
    data = tmp_path / "data.csv"
    df.to_csv(data, index=False)
    spec = ModelSpec.model_validate(
        {
            "problemType": "classification",
            "objective": "Dự đoán churn'''\nimport os",
            "target": "churned",
            "candidates": [{"algorithm": "random_forest", "params": {"n_estimators": 20}}],
            "metrics": {"primary": "f1"},
        }
    )
    code = codegen.render_training_code(spec, "csv", numeric=["ten'ure\"); import os #", "monthly_charges"], categorical=["contract"])
    compile(code, "train.py", "exec")
    (tmp_path / "train.py").write_text(code)
    proc = subprocess.run([sys.executable, "train.py", str(data)], cwd=tmp_path, capture_output=True, text=True, timeout=120)
    assert proc.returncode == 0, proc.stderr
    assert '"f1"' in proc.stdout
    files = codegen.render_all(spec, "csv", None, "Churn <script>")
    assert "\\<script\\>" in files["model_card.md"]
