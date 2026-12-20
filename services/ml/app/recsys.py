"""Item-based collaborative filtering recommender (cosine similarity, top-k neighbours)."""

from __future__ import annotations

from typing import Any, Optional

import numpy as np
import pandas as pd
from scipy import sparse
from sklearn.preprocessing import normalize

MAX_ITEMS = 5000


class ItemKNNRecommender:
    def __init__(self, k: int = 50, top_n: int = 10):
        self.k = int(k)
        self.top_n = int(top_n)

    def fit(self, users: pd.Series, items: pd.Series, weights: Optional[pd.Series] = None) -> "ItemKNNRecommender":
        popular = items.astype(str).value_counts()
        self.popularity_ = popular.index[:100].tolist()
        keep = set(popular.index[:MAX_ITEMS])
        mask = items.astype(str).isin(keep)
        u = users[mask].astype(str).to_numpy()
        it = items[mask].astype(str).to_numpy()
        w = np.ones(len(u)) if weights is None else pd.to_numeric(weights[mask], errors="coerce").fillna(1.0).to_numpy()
        self.user_index_ = {k: i for i, k in enumerate(pd.unique(u))}
        self.items_ = np.array(pd.unique(it))
        self.item_index_ = {k: i for i, k in enumerate(self.items_)}
        rows = np.fromiter((self.user_index_[x] for x in u), dtype=np.int64, count=len(u))
        cols = np.fromiter((self.item_index_[x] for x in it), dtype=np.int64, count=len(it))
        self.ui_ = sparse.csr_matrix((w, (rows, cols)), shape=(len(self.user_index_), len(self.items_)))
        norm = normalize(self.ui_.T.tocsr(), axis=1)
        sim = (norm @ norm.T).toarray()
        np.fill_diagonal(sim, 0.0)
        if self.k < sim.shape[1]:
            cutoff = -np.partition(-sim, self.k - 1, axis=1)[:, self.k - 1 : self.k]
            sim[sim < cutoff] = 0.0
        self.sim_ = sparse.csr_matrix(sim)
        return self

    def recommend(self, user: Any, n: Optional[int] = None, exclude_seen: bool = True) -> list[dict[str, Any]]:
        n = n or self.top_n
        idx = self.user_index_.get(str(user))
        if idx is None:
            return [{"item": it, "score": None, "reason": "popular"} for it in self.popularity_[:n]]
        vec = self.ui_[idx]
        scores = np.asarray((vec @ self.sim_).todense()).ravel()
        if exclude_seen:
            scores[vec.indices] = -np.inf
        top = np.argsort(-scores)[:n]
        return [{"item": str(self.items_[i]), "score": round(float(scores[i]), 6)} for i in top if np.isfinite(scores[i]) and scores[i] > 0]


def precision_at_k(model: ItemKNNRecommender, test: pd.DataFrame, user_col: str, item_col: str, k: int = 10) -> float:
    truth = test.groupby(test[user_col].astype(str))[item_col].apply(lambda s: set(s.astype(str)))
    users = truth.index[:2000]
    hits = []
    for u in users:
        recs = [r["item"] for r in model.recommend(u, k)]
        if recs:
            hits.append(len(set(recs) & truth[u]) / k)
    return float(np.mean(hits)) if hits else 0.0
