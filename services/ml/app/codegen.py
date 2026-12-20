"""Deterministic code & document generation from a validated ModelSpec.

All user/AI-provided strings are embedded via `repr()` (Python) or escaped (YAML/Markdown),
so a malicious column name or objective cannot break out of a literal.
"""

from __future__ import annotations

import json
import re
from typing import Any, Optional

from jinja2 import Environment, StrictUndefined

from .schemas import ModelSpec

_env = Environment(undefined=StrictUndefined, autoescape=False, keep_trailing_newline=True, trim_blocks=True, lstrip_blocks=True)
_env.filters["py"] = repr
_env.filters["md"] = lambda s: re.sub(r"([\\`*_{}\[\]<>#|])", r"\\\1", str(s)).replace("\n", " ")
_env.filters["yaml"] = lambda s: json.dumps(str(s), ensure_ascii=False)

ESTIMATOR_IMPORTS = {
    "logistic_regression": ("from sklearn.linear_model import LogisticRegression", "LogisticRegression(max_iter=2000, **{params})"),
    "linear_regression": ("from sklearn.linear_model import LinearRegression", "LinearRegression(**{params})"),
    "ridge": ("from sklearn.linear_model import Ridge", "Ridge(**{params})"),
    "random_forest": ("from sklearn.ensemble import RandomForest{kind}", "RandomForest{kind}(random_state=SEED, n_jobs=-1, **{params})"),
    "gradient_boosting": ("from sklearn.ensemble import HistGradientBoosting{kind}", "HistGradientBoosting{kind}(random_state=SEED, **{params})"),
    "lag_gradient_boosting": ("from sklearn.ensemble import HistGradientBoosting{kind}", "HistGradientBoosting{kind}(random_state=SEED, **{params})"),
    "xgboost": ("from xgboost import XGB{kind}", "XGB{kind}(random_state=SEED, tree_method='hist', **{params})"),
    "lightgbm": ("from lightgbm import LGBM{kind}", "LGBM{kind}(random_state=SEED, verbose=-1, **{params})"),
    "svm": ("from sklearn.svm import SVC, SVR", "{svm}(**{params})"),
    "knn": ("from sklearn.neighbors import KNeighbors{kind}", "KNeighbors{kind}(**{params})"),
    "kmeans": ("from sklearn.cluster import KMeans", "KMeans(random_state=SEED, n_init='auto', **{params})"),
    "dbscan": ("from sklearn.cluster import DBSCAN", "DBSCAN(**{params})"),
    "isolation_forest": ("from sklearn.ensemble import IsolationForest", "IsolationForest(random_state=SEED, **{params})"),
    "naive_bayes": ("from sklearn.naive_bayes import MultinomialNB", "MultinomialNB(**{params})"),
    "linear_svc_text": ("from sklearn.svm import LinearSVC", "LinearSVC(random_state=SEED, **{params})"),
}

TRAIN_TEMPLATE = '''"""
Mã huấn luyện được ModelForge sinh tự động – có thể chạy độc lập để tái lập kết quả.
Mục tiêu: {{ objective | py }}
Bài toán: {{ spec.problemType }} | Thuật toán: {{ algorithm }} | Seed: {{ spec.split.seed }}
"""
import json
import sys

import joblib
import numpy as np
import pandas as pd
from sklearn.compose import ColumnTransformer
from sklearn.impute import SimpleImputer
from sklearn.model_selection import train_test_split
from sklearn.pipeline import Pipeline
from sklearn.preprocessing import {{ scaler_cls }}, OneHotEncoder, OrdinalEncoder
{% if is_clf %}
from sklearn.preprocessing import LabelEncoder
from sklearn.metrics import accuracy_score, f1_score, precision_score, recall_score
{% elif spec.problemType == "regression" %}
from sklearn.metrics import mean_absolute_error, mean_squared_error, r2_score
{% endif %}
{{ estimator_import }}

SEED = {{ spec.split.seed }}
TARGET = {{ spec.target | py }}
NUMERIC = {{ numeric | py }}
CATEGORICAL = {{ categorical | py }}
PARAMS = {{ params | py }}


def load(path: str) -> pd.DataFrame:
    readers = {"csv": pd.read_csv, "parquet": pd.read_parquet, "json": pd.read_json, "excel": pd.read_excel}
    return readers[{{ dataset_format | py }}](path)


def build_pipeline() -> Pipeline:
    numeric = Pipeline([("impute", SimpleImputer(strategy={{ num_impute | py }})), ("scale", {{ scaler_expr }})])
    categorical = Pipeline([
        ("impute", SimpleImputer(strategy={{ spec.preprocessing.missingCategorical | py }}{% if spec.preprocessing.missingCategorical == "constant" %}, fill_value="__missing__"{% endif %})),
        ("encode", {{ encoder_expr }}),
    ])
    pre = ColumnTransformer([("num", numeric, NUMERIC), ("cat", categorical, CATEGORICAL)])
    return Pipeline([("pre", pre), ("model", {{ estimator_expr }})])


def main(path: str) -> None:
    np.random.seed(SEED)
    df = load(path)
{% if spec.target %}
    df = df[df[TARGET].notna()].drop_duplicates()
    X = df[NUMERIC + CATEGORICAL].copy()
    X[CATEGORICAL] = X[CATEGORICAL].astype(str).where(X[CATEGORICAL].notna())
{% if is_clf %}
    encoder = LabelEncoder()
    y = encoder.fit_transform(df[TARGET].astype(str))
    stratify = y if {{ (spec.split.strategy == "stratified") | py }} else None
{% else %}
    y = pd.to_numeric(df[TARGET], errors="coerce").to_numpy()
    stratify = None
{% endif %}
    X_train, X_test, y_train, y_test = train_test_split(
        X, y, test_size={{ spec.split.testSize }}, random_state=SEED, stratify=stratify{% if spec.split.strategy == "time" %}, shuffle=False{% endif %}
    )
    pipe = build_pipeline().fit(X_train, y_train)
    pred = pipe.predict(X_test)
{% if is_clf %}
    avg = "binary" if len(encoder.classes_) == 2 else "weighted"
    metrics = {
        "accuracy": accuracy_score(y_test, pred),
        "precision": precision_score(y_test, pred, average=avg, zero_division=0),
        "recall": recall_score(y_test, pred, average=avg, zero_division=0),
        "f1": f1_score(y_test, pred, average=avg, zero_division=0),
    }
    joblib.dump({"pipeline": pipe, "classes": list(encoder.classes_)}, "model.joblib")
{% else %}
    metrics = {"rmse": mean_squared_error(y_test, pred) ** 0.5, "mae": mean_absolute_error(y_test, pred), "r2": r2_score(y_test, pred)}
    joblib.dump({"pipeline": pipe}, "model.joblib")
{% endif %}
{% else %}
    X = df[NUMERIC + CATEGORICAL].copy()
    X[CATEGORICAL] = X[CATEGORICAL].astype(str).where(X[CATEGORICAL].notna())
    pipe = build_pipeline()
    labels = pipe.fit_predict(X) if hasattr(pipe, "fit_predict") else pipe.fit(X).predict(X)
    metrics = {"n_groups": int(len(set(labels)))}
    joblib.dump({"pipeline": pipe}, "model.joblib")
{% endif %}
    print(json.dumps({k: float(v) for k, v in metrics.items()}, indent=2))


if __name__ == "__main__":
    main(sys.argv[1] if len(sys.argv) > 1 else "data.{{ dataset_format }}")
'''

MODEL_CARD_TEMPLATE = """# Model Card – {{ name | md }}

## Tổng quan
- **Mục tiêu:** {{ spec.objective | md }}
- **Loại bài toán:** `{{ spec.problemType }}`
- **Biến mục tiêu:** `{{ (spec.target or "—") | md }}`
- **Thuật toán được chọn:** `{{ best.algorithm if best else "—" }}`
- **Seed:** {{ spec.split.seed }}

## Dữ liệu
{% if results %}
- Train / Validation / Test: {{ results.dataSplit.train }} / {{ results.dataSplit.validation }} / {{ results.dataSplit.test }}
{% if results.signature.droppedColumns %}
- Cột bị loại: {% for k, v in results.signature.droppedColumns.items() %}`{{ k | md }}` ({{ v }}){% if not loop.last %}, {% endif %}{% endfor %}

{% endif %}
{% endif %}
- Tiền xử lý: thiếu số → `{{ spec.preprocessing.missingNumeric }}`, thiếu phân loại → `{{ spec.preprocessing.missingCategorical }}`, mã hoá `{{ spec.preprocessing.encoding }}`, chuẩn hoá `{{ spec.preprocessing.scaling }}`, ngoại lai `{{ spec.preprocessing.outliers }}`, mất cân bằng `{{ spec.preprocessing.imbalance }}`.

## Hiệu năng (tập test giữ riêng)
{% if best %}
| Chỉ số | Giá trị |
|---|---|
{% for k, v in best.testMetrics.items() if v is number %}
| {{ k }} | {{ "%.4f"|format(v) }} |
{% endfor %}
{% else %}
Chưa có kết quả huấn luyện.
{% endif %}

{% if best and best.featureImportance %}
## Đặc trưng quan trọng nhất
{% for f in best.featureImportance[:10] %}
{{ loop.index }}. `{{ f.feature | md }}` – {{ "%.3f"|format(f.importance or 0) }}
{% endfor %}
{% endif %}

## Cơ sở lựa chọn
{{ (spec.rationale or "—") | md }}

## Mục đích sử dụng & giới hạn
- Chỉ dùng cho mục tiêu nêu trên, trên dữ liệu có phân phối tương tự dữ liệu huấn luyện.
- Giám sát drift (PSI) được bật; khi PSI > 0.25 trên nhiều đặc trưng cần huấn luyện lại.
- Cần người duyệt (human-in-the-loop) trước khi đưa lên production.
- Kiểm tra thiên lệch (bias) theo các nhóm nhạy cảm trước khi dùng cho quyết định ảnh hưởng tới con người.
"""

EVAL_REPORT_TEMPLATE = """# Báo cáo đánh giá – {{ name | md }}

Chỉ số chính: **{{ results.primaryMetric }}** · Thời gian huấn luyện: {{ results.durationSec }} giây

## So sánh ứng viên (tập validation)
| Thuật toán | Trạng thái | {{ results.primaryMetric }} | Thời gian (s) |
|---|---|---|---|
{% for c in results.candidates %}
| {{ c.algorithm }} | {{ c.status }} | {{ c.metrics[results.primaryMetric] if c.metrics is defined and results.primaryMetric in c.metrics else "—" }} | {{ c.trainingTimeSec if c.trainingTimeSec is defined else "—" }} |
{% endfor %}

## Mô hình tốt nhất: `{{ results.best.algorithm }}`
{% for k, v in results.best.testMetrics.items() if v is number %}
- {{ k }}: {{ "%.4f"|format(v) }}
{% endfor %}

{% if results.best.confusionMatrix %}
## Ma trận nhầm lẫn
| thực tế \\ dự đoán | {% for l in results.best.confusionMatrix.labels %}{{ l | md }} | {% endfor %}

|---|{% for l in results.best.confusionMatrix.labels %}---|{% endfor %}

{% for row in results.best.confusionMatrix.matrix %}
| {{ results.best.confusionMatrix.labels[loop.index0] | md }} | {% for v in row %}{{ v }} | {% endfor %}

{% endfor %}
{% endif %}

## Tái lập
- Seed: {{ results.seed }}
- Phiên bản thư viện: {% for k, v in results.versions.items() %}{{ k }}={{ v }}{% if not loop.last %}, {% endif %}{% endfor %}

"""

DEPLOY_TEMPLATE = """# Cấu hình triển khai do ModelForge sinh
apiVersion: modelforge.io/v1
kind: ModelEndpoint
metadata:
  name: {{ slug | yaml }}
spec:
  problemType: {{ spec.problemType }}
  latencyBudgetMs: {{ spec.deployment.latencyBudgetMs }}
  expectedRps: {{ spec.deployment.expectedRps }}
  autoscaling:
    minReplicas: {{ 2 if spec.deployment.expectedRps > 20 else 1 }}
    maxReplicas: {{ [((spec.deployment.expectedRps / 20) | round(0, 'ceil') | int) * 2, 2] | max }}
    targetCPUUtilization: 70
  resources:
    requests: { cpu: "250m", memory: "512Mi" }
    limits: { cpu: "1", memory: "2Gi" }
  auth: apiKey
  rateLimitPerMinute: 600
  monitoring:
    drift: { method: psi, warn: 0.1, alert: 0.25 }
    logPayloads: false
  rollout:
    strategy: blue-green
    requireApprovalFor: [PRODUCTION]
"""

REQUIREMENTS = "pandas>=2.2\nnumpy>=1.26\nscikit-learn>=1.5\njoblib>=1.4\nxgboost>=2.1\nlightgbm>=4.5\npyarrow>=17\n"


def _kind(problem: str) -> str:
    return "Classifier" if problem in ("classification", "text_classification") else "Regressor"


def render_training_code(spec: ModelSpec, dataset_format: str = "csv", algorithm: Optional[str] = None, params: Optional[dict[str, Any]] = None, numeric: Optional[list[str]] = None, categorical: Optional[list[str]] = None) -> str:
    algo = algorithm or spec.candidates[0].algorithm
    if algo not in ESTIMATOR_IMPORTS:
        algo = "random_forest" if spec.problemType != "clustering" else "kmeans"
    kind = _kind(spec.problemType)
    imp, expr = ESTIMATOR_IMPORTS[algo]
    is_clf = spec.problemType in ("classification", "text_classification")
    clean_params = {k: v for k, v in (params or spec.candidates[0].params or {}).items() if isinstance(v, (int, float, str, bool)) or v is None}
    scaler_cls = {"standard": "StandardScaler", "minmax": "MinMaxScaler", "robust": "RobustScaler", "none": "StandardScaler"}[spec.preprocessing.scaling]
    return _env.from_string(TRAIN_TEMPLATE).render(
        spec=spec,
        objective=spec.objective,
        algorithm=algo,
        is_clf=is_clf,
        numeric=numeric if numeric is not None else [f for f in spec.features],
        categorical=categorical or [],
        params=clean_params,
        dataset_format=dataset_format,
        scaler_cls=scaler_cls,
        scaler_expr="'passthrough'" if spec.preprocessing.scaling == "none" else f"{scaler_cls}()",
        num_impute="median" if spec.preprocessing.missingNumeric == "drop" else spec.preprocessing.missingNumeric,
        encoder_expr=f"OneHotEncoder(handle_unknown='infrequent_if_exist', max_categories={spec.preprocessing.maxCategories}, sparse_output=False)" if spec.preprocessing.encoding == "onehot" else "OrdinalEncoder(handle_unknown='use_encoded_value', unknown_value=-1)",
        estimator_import=imp.format(kind=kind),
        estimator_expr=expr.format(kind=kind, params="PARAMS", svm="SVC" if is_clf else "SVR"),
    )


def render_all(spec: ModelSpec, dataset_format: str, results: Optional[dict[str, Any]], name: str) -> dict[str, str]:
    best = (results or {}).get("best")
    numeric = categorical = None
    if results:
        sig = results.get("signature", {})
        numeric = [i["name"] for i in sig.get("inputs", []) if i["type"] == "numeric"]
        categorical = [i["name"] for i in sig.get("inputs", []) if i["type"] in ("categorical",)]
    slug = re.sub(r"[^a-z0-9-]+", "-", name.lower()).strip("-")[:50] or "model"
    files = {
        "train.py": render_training_code(spec, dataset_format, best["algorithm"] if best else None, best.get("params") if best else None, numeric, categorical),
        "requirements.txt": REQUIREMENTS,
        "spec.json": json.dumps(spec.model_dump(), indent=2, ensure_ascii=False),
        "model_card.md": _env.from_string(MODEL_CARD_TEMPLATE).render(spec=spec, best=best, results=results, name=name),
        "deployment.yaml": _env.from_string(DEPLOY_TEMPLATE).render(spec=spec, slug=slug),
    }
    if results:
        files["evaluation_report.md"] = _env.from_string(EVAL_REPORT_TEMPLATE).render(results=results, name=name)
    return files
