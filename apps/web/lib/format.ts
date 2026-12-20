const nf = new Intl.NumberFormat('vi-VN');

export const fmtNumber = (n: number | null | undefined, digits = 0) =>
  n == null || Number.isNaN(n) ? '—' : new Intl.NumberFormat('vi-VN', { maximumFractionDigits: digits, minimumFractionDigits: digits }).format(n);

export const fmtInt = (n: number | null | undefined) => (n == null ? '—' : nf.format(n));

export const fmtPct = (n: number | null | undefined, digits = 1) => (n == null ? '—' : `${fmtNumber(n * 100, digits)}%`);

export const fmtMetric = (n: unknown) => (typeof n === 'number' ? fmtNumber(n, Math.abs(n) >= 100 ? 1 : 4) : '—');

export const fmtBytes = (n: number | string | null | undefined) => {
  const v = Number(n ?? 0);
  if (!v) return '—';
  const units = ['B', 'KB', 'MB', 'GB'];
  const i = Math.min(units.length - 1, Math.floor(Math.log(v) / Math.log(1024)));
  return `${fmtNumber(v / 1024 ** i, i ? 1 : 0)} ${units[i]}`;
};

export const fmtDate = (d: string | Date | null | undefined) =>
  d ? new Intl.DateTimeFormat('vi-VN', { dateStyle: 'short', timeStyle: 'short' }).format(new Date(d)) : '—';

export const fmtDuration = (sec: number | null | undefined) => {
  if (sec == null) return '—';
  if (sec < 60) return `${fmtNumber(sec, 1)} giây`;
  return `${Math.floor(sec / 60)} phút ${Math.round(sec % 60)} giây`;
};

export const PROBLEM_LABELS: Record<string, string> = {
  classification: 'Phân loại',
  regression: 'Hồi quy',
  clustering: 'Phân cụm',
  timeseries_forecasting: 'Dự báo chuỗi thời gian',
  recommendation: 'Gợi ý',
  anomaly_detection: 'Phát hiện bất thường',
  text_classification: 'Phân loại văn bản',
};

export const ALGO_LABELS: Record<string, string> = {
  logistic_regression: 'Logistic Regression',
  linear_regression: 'Linear Regression',
  ridge: 'Ridge',
  random_forest: 'Random Forest',
  gradient_boosting: 'Gradient Boosting',
  xgboost: 'XGBoost',
  lightgbm: 'LightGBM',
  svm: 'SVM',
  knn: 'k-NN',
  kmeans: 'K-Means',
  dbscan: 'DBSCAN',
  isolation_forest: 'Isolation Forest',
  naive_bayes: 'Naive Bayes',
  linear_svc_text: 'Linear SVC (text)',
  lag_gradient_boosting: 'Gradient Boosting (lag)',
  item_knn: 'Item k-NN',
  mlp_torch: 'MLP (PyTorch)',
};
