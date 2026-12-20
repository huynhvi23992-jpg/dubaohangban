"""Pydantic mirror of `packages/shared/src/spec.ts` (ModelSpec) plus request/response models."""

from __future__ import annotations

from typing import Any, Literal, Optional, Union

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

ProblemType = Literal[
    "classification",
    "regression",
    "clustering",
    "timeseries_forecasting",
    "recommendation",
    "anomaly_detection",
    "text_classification",
]

Algorithm = Literal[
    "logistic_regression",
    "linear_regression",
    "ridge",
    "random_forest",
    "gradient_boosting",
    "xgboost",
    "lightgbm",
    "svm",
    "knn",
    "kmeans",
    "dbscan",
    "isolation_forest",
    "naive_bayes",
    "linear_svc_text",
    "lag_gradient_boosting",
    "item_knn",
    "mlp_torch",
]

Metric = Literal[
    "accuracy", "precision", "recall", "f1", "roc_auc", "log_loss", "rmse", "mae", "r2", "mape",
    "silhouette", "davies_bouldin", "precision_at_k", "anomaly_rate",
]

ALGORITHMS_BY_PROBLEM: dict[str, tuple[str, ...]] = {
    "classification": ("logistic_regression", "random_forest", "gradient_boosting", "xgboost", "lightgbm", "svm", "knn", "mlp_torch"),
    "regression": ("linear_regression", "ridge", "random_forest", "gradient_boosting", "xgboost", "lightgbm", "svm", "knn", "mlp_torch"),
    "clustering": ("kmeans", "dbscan"),
    "timeseries_forecasting": ("lag_gradient_boosting", "ridge", "lightgbm", "xgboost"),
    "recommendation": ("item_knn",),
    "anomaly_detection": ("isolation_forest",),
    "text_classification": ("naive_bayes", "linear_svc_text", "logistic_regression"),
}

LOWER_IS_BETTER = {"rmse", "mae", "mape", "log_loss", "davies_bouldin"}

ParamValue = Union[str, float, int, bool, None]


class RangeSpace(BaseModel):
    low: float
    high: float
    log: bool = False
    type: Literal["int", "float"]


class Candidate(BaseModel):
    model_config = ConfigDict(extra="forbid")
    algorithm: Algorithm
    params: dict[str, ParamValue] = Field(default_factory=dict)
    searchSpace: Optional[dict[str, Union[list[ParamValue], RangeSpace]]] = None


class Preprocessing(BaseModel):
    missingNumeric: Literal["mean", "median", "constant", "drop"] = "median"
    missingCategorical: Literal["most_frequent", "constant"] = "most_frequent"
    encoding: Literal["onehot", "ordinal"] = "onehot"
    scaling: Literal["standard", "minmax", "robust", "none"] = "standard"
    outliers: Literal["none", "clip_iqr"] = "none"
    imbalance: Literal["none", "class_weight", "undersample"] = "none"
    dateFeatures: bool = True
    textVectorizer: Literal["tfidf"] = "tfidf"
    maxCategories: int = Field(50, ge=2, le=1000)


class Split(BaseModel):
    strategy: Literal["random", "stratified", "time"] = "stratified"
    testSize: float = Field(0.2, ge=0.05, le=0.5)
    validationSize: float = Field(0.1, ge=0, le=0.4)
    seed: int = 42


class Tuning(BaseModel):
    strategy: Literal["none", "grid", "random", "bayesian"] = "random"
    maxTrials: int = Field(20, ge=1, le=200)
    cvFolds: int = Field(3, ge=2, le=10)
    timeoutSec: int = Field(900, ge=10, le=86_400)


class Metrics(BaseModel):
    primary: Metric
    additional: list[Metric] = Field(default_factory=list)


class DeploymentReq(BaseModel):
    latencyBudgetMs: int = 300
    expectedRps: float = 5
    explainability: bool = True


class ModelSpec(BaseModel):
    model_config = ConfigDict(extra="ignore")
    version: Literal["1"] = "1"
    problemType: ProblemType
    objective: str = Field(min_length=1, max_length=2000)
    target: Optional[str] = None
    features: list[str] = Field(default_factory=list)
    excludeColumns: list[str] = Field(default_factory=list)
    timeColumn: Optional[str] = None
    textColumn: Optional[str] = None
    userColumn: Optional[str] = None
    itemColumn: Optional[str] = None
    forecastHorizon: int = Field(1, ge=1, le=365)
    preprocessing: Preprocessing = Field(default_factory=Preprocessing)
    split: Split = Field(default_factory=Split)
    candidates: list[Candidate] = Field(min_length=1, max_length=10)
    tuning: Tuning = Field(default_factory=Tuning)
    metrics: Metrics
    deployment: DeploymentReq = Field(default_factory=DeploymentReq)
    rationale: str = ""

    @model_validator(mode="after")
    def _check(self) -> "ModelSpec":
        allowed = ALGORITHMS_BY_PROBLEM[self.problemType]
        for c in self.candidates:
            if c.algorithm not in allowed:
                raise ValueError(f"algorithm {c.algorithm} not valid for {self.problemType}")
        if self.problemType in {"classification", "regression", "timeseries_forecasting", "text_classification"} and not self.target:
            raise ValueError("target is required for this problem type")
        if self.problemType == "timeseries_forecasting" and not self.timeColumn:
            raise ValueError("timeColumn is required for forecasting")
        if self.problemType == "text_classification" and not self.textColumn:
            raise ValueError("textColumn is required for text classification")
        if self.problemType == "recommendation" and not (self.userColumn and self.itemColumn):
            raise ValueError("userColumn and itemColumn are required for recommendation")
        if self.target and self.target in self.features:
            raise ValueError("target must not be listed as a feature (leakage)")
        return self


# ── Requests ────────────────────────────────────────────────────────────────

DataFormat = Literal["csv", "excel", "json", "parquet"]


class DatasetRef(BaseModel):
    uri: str = Field(description="s3://bucket/key or file:///path")
    format: DataFormat

    @field_validator("uri")
    @classmethod
    def _uri(cls, v: str) -> str:
        if not (v.startswith("s3://") or v.startswith("file://")):
            raise ValueError("unsupported uri scheme")
        if ".." in v:
            raise ValueError("path traversal not allowed")
        return v


class ProfileRequest(BaseModel):
    dataset: DatasetRef
    targetColumn: Optional[str] = None
    sampleRows: int = Field(200_000, ge=100, le=5_000_000)


class SqlExtractRequest(BaseModel):
    connectionString: str
    query: str
    outputUri: str
    maxRows: int = Field(1_000_000, ge=1, le=10_000_000)


class TrainRequest(BaseModel):
    runId: str = Field(pattern=r"^[0-9a-fA-F-]{36}$")
    spec: ModelSpec
    dataset: DatasetRef
    outputPrefix: str = Field(description="s3://bucket/prefix or file:///dir for artifacts")
    customFeatureCode: Optional[str] = Field(None, max_length=20_000, description="Optional AI-generated feature code, run in sandbox")


class JobStatus(BaseModel):
    jobId: str
    status: Literal["QUEUED", "RUNNING", "SUCCEEDED", "FAILED", "CANCELLED"]
    progress: float = 0
    message: str = ""
    result: Optional[dict[str, Any]] = None
    error: Optional[str] = None


class PredictRequest(BaseModel):
    artifactUri: str
    artifactSha256: str = Field(pattern=r"^[0-9a-f]{64}$")
    records: list[dict[str, Union[str, float, int, bool, None]]] = Field(min_length=1, max_length=1000)


class BatchPredictRequest(BaseModel):
    jobId: str = Field(pattern=r"^[0-9a-fA-F-]{36}$")
    artifactUri: str
    artifactSha256: str = Field(pattern=r"^[0-9a-f]{64}$")
    input: DatasetRef
    outputUri: str


class DriftRequest(BaseModel):
    artifactUri: str
    artifactSha256: str = Field(pattern=r"^[0-9a-f]{64}$")
    records: list[dict[str, Union[str, float, int, bool, None]]] = Field(min_length=1, max_length=50_000)
    predictions: Optional[list[Union[str, float, int, None]]] = None


class CodegenRequest(BaseModel):
    spec: ModelSpec
    datasetFormat: DataFormat = "csv"
    results: Optional[dict[str, Any]] = None
    modelName: str = Field("model", max_length=120)


class SalesForecastRequest(BaseModel):
    dataset: DatasetRef
    level: Literal["model", "sku"] = "model"
    horizon: int = Field(7, ge=1, le=28)
    excludeZeroPrice: bool = True
    subtractReturns: bool = False
    maxUnitsPerOrder: int = Field(50, ge=1, le=100_000)
