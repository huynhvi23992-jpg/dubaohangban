"""Optional PyTorch MLP with a scikit-learn compatible interface.

Only used when the `mlp_torch` candidate is requested and PyTorch is installed
(`pip install -r requirements-deep.txt`). Otherwise the candidate is skipped.
"""

from __future__ import annotations

import numpy as np
from sklearn.base import BaseEstimator


class TorchMLP(BaseEstimator):
    def __init__(self, task: str = "classification", hidden_size: int = 128, epochs: int = 30, learning_rate: float = 1e-3, dropout: float = 0.1, seed: int = 42):
        self.task = task
        self.hidden_size = hidden_size
        self.epochs = epochs
        self.learning_rate = learning_rate
        self.dropout = dropout
        self.seed = seed

    def _net(self, n_in: int, n_out: int):
        import torch.nn as nn

        h = int(self.hidden_size)
        return nn.Sequential(nn.Linear(n_in, h), nn.ReLU(), nn.Dropout(self.dropout), nn.Linear(h, h // 2), nn.ReLU(), nn.Linear(h // 2, n_out))

    def fit(self, X, y):
        import torch

        torch.manual_seed(self.seed)
        X = torch.tensor(np.asarray(X.todense() if hasattr(X, "todense") else X, dtype=np.float32))
        if self.task == "classification":
            self.classes_ = np.unique(y)
            yt = torch.tensor(np.searchsorted(self.classes_, y), dtype=torch.long)
            n_out, loss_fn = len(self.classes_), torch.nn.CrossEntropyLoss()
        else:
            yt = torch.tensor(np.asarray(y, dtype=np.float32)).unsqueeze(1)
            n_out, loss_fn = 1, torch.nn.MSELoss()
        self.model_ = self._net(X.shape[1], n_out)
        opt = torch.optim.Adam(self.model_.parameters(), lr=self.learning_rate)
        ds = torch.utils.data.TensorDataset(X, yt)
        loader = torch.utils.data.DataLoader(ds, batch_size=256, shuffle=True)
        self.model_.train()
        for _ in range(int(self.epochs)):
            for xb, yb in loader:
                opt.zero_grad()
                loss = loss_fn(self.model_(xb), yb)
                loss.backward()
                opt.step()
        return self

    def _forward(self, X):
        import torch

        self.model_.eval()
        with torch.no_grad():
            return self.model_(torch.tensor(np.asarray(X.todense() if hasattr(X, "todense") else X, dtype=np.float32)))

    def predict_proba(self, X):
        import torch

        return torch.softmax(self._forward(X), dim=1).numpy()

    def predict(self, X):
        out = self._forward(X)
        if self.task == "classification":
            return self.classes_[out.argmax(dim=1).numpy()]
        return out.squeeze(1).numpy()


def torch_available() -> bool:
    try:
        import torch  # noqa: F401

        return True
    except ImportError:
        return False
