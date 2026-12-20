"""Allow-listed estimator factory and default hyper-parameter search spaces."""

from __future__ import annotations

from typing import Any, Optional

from scipy.stats import loguniform, randint, uniform
from sklearn.cluster import DBSCAN, KMeans
from sklearn.ensemble import (
    HistGradientBoostingClassifier,
    HistGradientBoostingRegressor,
    IsolationForest,
    RandomForestClassifier,
    RandomForestRegressor,
)
from sklearn.linear_model import LinearRegression, LogisticRegression, Ridge
from sklearn.naive_bayes import MultinomialNB
from sklearn.neighbors import KNeighborsClassifier, KNeighborsRegressor
from sklearn.svm import SVC, SVR, LinearSVC

# Parameters the AI planner may set. Anything else is dropped (defence in depth).
SAFE_PARAMS: dict[str, set[str]] = {
    "logistic_regression": {"C", "penalty", "max_iter", "solver"},
    "linear_regression": {"fit_intercept"},
    "ridge": {"alpha", "fit_intercept"},
    "random_forest": {"n_estimators", "max_depth", "min_samples_split", "min_samples_leaf", "max_features"},
    "gradient_boosting": {"learning_rate", "max_iter", "max_depth", "max_leaf_nodes", "l2_regularization", "min_samples_leaf"},
    "xgboost": {"n_estimators", "max_depth", "learning_rate", "subsample", "colsample_bytree", "min_child_weight", "reg_lambda", "reg_alpha"},
    "lightgbm": {"n_estimators", "num_leaves", "learning_rate", "subsample", "colsample_bytree", "min_child_samples", "reg_lambda", "max_depth"},
    "svm": {"C", "kernel", "gamma"},
    "knn": {"n_neighbors", "weights"},
    "kmeans": {"n_clusters", "n_init"},
    "dbscan": {"eps", "min_samples"},
    "isolation_forest": {"n_estimators", "contamination", "max_samples"},
    "naive_bayes": {"alpha"},
    "linear_svc_text": {"C"},
    "lag_gradient_boosting": {"learning_rate", "max_iter", "max_depth", "max_leaf_nodes"},
    "item_knn": {"k", "top_n"},
    "mlp_torch": {"hidden_size", "epochs", "learning_rate", "dropout"},
}

# Hard caps so a planner cannot request absurd compute.
PARAM_CAPS: dict[str, float] = {"n_estimators": 2000, "max_iter": 5000, "max_depth": 64, "num_leaves": 1024, "epochs": 500, "n_clusters": 100}


def sanitize_params(algorithm: str, params: dict[str, Any]) -> dict[str, Any]:
    allowed = SAFE_PARAMS.get(algorithm, set())
    clean: dict[str, Any] = {}
    for k, v in (params or {}).items():
        if k not in allowed:
            continue
        if isinstance(v, (int, float)) and not isinstance(v, bool) and k in PARAM_CAPS:
            v = type(v)(min(v, PARAM_CAPS[k]))
        clean[k] = v
    return clean


def make_estimator(algorithm: str, problem: str, params: Optional[dict[str, Any]] = None, *, seed: int = 42, class_weight: Optional[str] = None, scale_pos_weight: Optional[float] = None):
    p = sanitize_params(algorithm, params or {})
    clf = problem in ("classification", "text_classification")

    if algorithm == "logistic_regression":
        return LogisticRegression(max_iter=p.pop("max_iter", 2000), class_weight=class_weight, random_state=seed, **p)
    if algorithm == "linear_regression":
        return LinearRegression(**p)
    if algorithm == "ridge":
        return Ridge(random_state=seed, **p)
    if algorithm == "random_forest":
        p.setdefault("n_estimators", 200)
        if clf:
            return RandomForestClassifier(random_state=seed, n_jobs=-1, class_weight=class_weight, **p)
        return RandomForestRegressor(random_state=seed, n_jobs=-1, **p)
    if algorithm in ("gradient_boosting", "lag_gradient_boosting"):
        if clf:
            return HistGradientBoostingClassifier(random_state=seed, class_weight=class_weight, **p)
        return HistGradientBoostingRegressor(random_state=seed, **p)
    if algorithm == "xgboost":
        from xgboost import XGBClassifier, XGBRegressor

        p.setdefault("n_estimators", 300)
        p.setdefault("tree_method", "hist")
        if clf:
            if scale_pos_weight:
                p.setdefault("scale_pos_weight", scale_pos_weight)
            return XGBClassifier(random_state=seed, n_jobs=-1, eval_metric="logloss", **p)
        return XGBRegressor(random_state=seed, n_jobs=-1, **p)
    if algorithm == "lightgbm":
        from lightgbm import LGBMClassifier, LGBMRegressor

        p.setdefault("n_estimators", 300)
        if clf:
            return LGBMClassifier(random_state=seed, verbose=-1, class_weight=class_weight, **p)
        return LGBMRegressor(random_state=seed, verbose=-1, **p)
    if algorithm == "svm":
        if clf:
            return SVC(probability=True, random_state=seed, class_weight=class_weight, **p)
        return SVR(**p)
    if algorithm == "knn":
        return KNeighborsClassifier(**p) if clf else KNeighborsRegressor(**p)
    if algorithm == "kmeans":
        p.setdefault("n_clusters", 4)
        return KMeans(random_state=seed, n_init=p.pop("n_init", "auto"), **p)
    if algorithm == "dbscan":
        return DBSCAN(**p)
    if algorithm == "isolation_forest":
        return IsolationForest(random_state=seed, n_jobs=-1, **p)
    if algorithm == "naive_bayes":
        return MultinomialNB(**p)
    if algorithm == "linear_svc_text":
        return LinearSVC(random_state=seed, class_weight=class_weight, **p)
    if algorithm == "mlp_torch":
        from .deep import TorchMLP

        return TorchMLP(task="classification" if clf else "regression", seed=seed, **p)
    raise ValueError(f"unsupported algorithm {algorithm}")


def default_search_space(algorithm: str, strategy: str) -> dict[str, Any]:
    """Grid → lists; random → scipy distributions; bayesian → (type, low, high, log) tuples."""
    spaces: dict[str, dict[str, tuple]] = {
        "logistic_regression": {"C": ("float", 1e-3, 1e2, True)},
        "ridge": {"alpha": ("float", 1e-3, 1e2, True)},
        "random_forest": {"n_estimators": ("int", 100, 500, False), "max_depth": ("int", 3, 30, False), "min_samples_leaf": ("int", 1, 10, False)},
        "gradient_boosting": {"learning_rate": ("float", 0.01, 0.3, True), "max_leaf_nodes": ("int", 15, 63, False), "l2_regularization": ("float", 1e-4, 1.0, True)},
        "lag_gradient_boosting": {"learning_rate": ("float", 0.01, 0.3, True), "max_leaf_nodes": ("int", 15, 63, False)},
        "xgboost": {"max_depth": ("int", 3, 10, False), "learning_rate": ("float", 0.01, 0.3, True), "subsample": ("float", 0.6, 1.0, False), "colsample_bytree": ("float", 0.6, 1.0, False)},
        "lightgbm": {"num_leaves": ("int", 15, 127, False), "learning_rate": ("float", 0.01, 0.3, True), "subsample": ("float", 0.6, 1.0, False), "min_child_samples": ("int", 5, 50, False)},
        "svm": {"C": ("float", 1e-2, 1e2, True)},
        "knn": {"n_neighbors": ("int", 3, 50, False)},
        "naive_bayes": {"alpha": ("float", 1e-3, 1.0, True)},
        "linear_svc_text": {"C": ("float", 1e-2, 1e1, True)},
    }
    space = spaces.get(algorithm, {})
    if strategy == "bayesian":
        return space
    if strategy == "grid":
        grid: dict[str, list] = {}
        for k, (t, lo, hi, log) in space.items():
            if t == "int":
                grid[k] = sorted({int(lo), int((lo + hi) / 2), int(hi)})
            else:
                grid[k] = [lo, (lo * hi) ** 0.5 if log else (lo + hi) / 2, hi]
        return grid
    dist: dict[str, Any] = {}
    for k, (t, lo, hi, log) in space.items():
        if t == "int":
            dist[k] = randint(int(lo), int(hi) + 1)
        else:
            dist[k] = loguniform(lo, hi) if log else uniform(lo, hi - lo)
    return dist


def spec_search_space(candidate_space: Optional[dict[str, Any]], algorithm: str, strategy: str) -> dict[str, Any]:
    """Merge a planner-supplied search space (filtered to safe params) onto the defaults."""
    base = default_search_space(algorithm, strategy)
    if not candidate_space:
        return base
    allowed = SAFE_PARAMS.get(algorithm, set())
    for k, v in candidate_space.items():
        if k not in allowed:
            continue
        if isinstance(v, list):
            if strategy == "bayesian":
                base[k] = ("categorical", v)
            else:
                base[k] = v
        else:
            rng = v if isinstance(v, dict) else v.model_dump()
            lo, hi, log, t = float(rng["low"]), float(rng["high"]), bool(rng.get("log")), rng["type"]
            if strategy == "bayesian":
                base[k] = (t, lo, hi, log)
            elif strategy == "grid":
                base[k] = [int(lo), int(hi)] if t == "int" else [lo, hi]
            else:
                base[k] = randint(int(lo), int(hi) + 1) if t == "int" else (loguniform(lo, hi) if log else uniform(lo, hi - lo))
    return base
