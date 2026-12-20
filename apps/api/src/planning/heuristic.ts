import { z } from 'zod';
import {
  ALGORITHMS_BY_PROBLEM,
  Algorithm,
  ConstraintsSchema,
  DEFAULT_PRIMARY_METRIC,
  ModelSpec,
  ModelSpecInput,
  ModelSpecSchema,
  ProblemType,
} from '@modelforge/shared';

export interface ColumnProfile {
  name: string;
  semanticType: string;
  missingPct?: number;
  unique?: number;
  skew?: number | null;
  outliers?: number;
  topValues?: { value: string; count: number }[];
}

export interface DatasetProfile {
  rowCount: number;
  columnCount: number;
  columns: ColumnProfile[];
  warnings?: { code: string; column?: string; message: string }[];
  target?: { kind: string; distribution?: Record<string, number> } | null;
}

export type Constraints = z.infer<typeof ConstraintsSchema>;

export interface PlanHints {
  prompt: string;
  targetColumn?: string | null;
  problemType?: ProblemType | null;
  constraints: Constraints;
}

const norm = (s: string) =>
  s
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .toLowerCase();

const DEFAULT_CANDIDATES: Record<ProblemType, Algorithm[]> = {
  classification: ['logistic_regression', 'random_forest', 'lightgbm', 'xgboost'],
  regression: ['ridge', 'random_forest', 'lightgbm', 'xgboost'],
  clustering: ['kmeans'],
  timeseries_forecasting: ['lag_gradient_boosting', 'ridge', 'lightgbm'],
  recommendation: ['item_knn'],
  anomaly_detection: ['isolation_forest'],
  text_classification: ['linear_svc_text', 'logistic_regression', 'naive_bayes'],
};

const INTERPRETABLE = new Set<Algorithm>(['logistic_regression', 'linear_regression', 'ridge', 'random_forest', 'kmeans', 'isolation_forest', 'naive_bayes', 'item_knn', 'lag_gradient_boosting']);

export function guessTarget(prompt: string, profile: DatasetProfile): string | null {
  const p = norm(prompt);
  const cols = profile.columns.map((c) => c.name);
  const mentioned = cols.filter((c) => c.length > 2 && p.includes(norm(c))).sort((a, b) => b.length - a.length);
  if (mentioned.length) return mentioned[0];
  const conventional = cols.find((c) => /^(target|label|y|class|churn(ed)?|outcome|is_fraud|fraud|price|sales|revenue)$/i.test(c));
  return conventional ?? null;
}

export function inferProblemType(prompt: string, profile: DatasetProfile, target: string | null): ProblemType {
  const p = norm(prompt);
  const hasDate = profile.columns.some((c) => c.semanticType === 'datetime');
  if (/(du bao|forecast|time series|chuoi thoi gian|doanh so (thang|tuan|ngay) toi)/.test(p) && hasDate) return 'timeseries_forecasting';
  if (/(phan cum|phan khuc|cluster|segment)/.test(p)) return 'clustering';
  if (/(goi y|de xuat san pham|recommend)/.test(p)) return 'recommendation';
  if (/(bat thuong|anomal|outlier|gian lan)/.test(p) && !target) return 'anomaly_detection';
  if (!target) return 'clustering';
  const col = profile.columns.find((c) => c.name === target);
  const hasText = profile.columns.some((c) => c.semanticType === 'text' && c.name !== target);
  if (hasText && /(van ban|text|review|danh gia|cam xuc|sentiment|email|binh luan)/.test(p)) return 'text_classification';
  if (col?.semanticType === 'numeric' && (col.unique ?? 0) > 20 && !/(phan loai|classif|co hay khong|yes\/no)/.test(p)) return 'regression';
  return 'classification';
}

export function applyConstraints(problemType: ProblemType, algorithms: Algorithm[], c: Constraints): Algorithm[] {
  const allowed = ALGORITHMS_BY_PROBLEM[problemType];
  let out = algorithms.filter((a) => allowed.includes(a));
  if (c.interpretability === 'high') out = out.filter((a) => INTERPRETABLE.has(a));
  if (!c.allowDeepLearning) out = out.filter((a) => a !== 'mlp_torch');
  if (c.maxLatencyMs < 50) out = out.filter((a) => a !== 'svm' && a !== 'knn');
  if (out.length === 0) out = DEFAULT_CANDIDATES[problemType].filter((a) => c.interpretability !== 'high' || INTERPRETABLE.has(a)).slice(0, 1);
  return [...new Set(out)];
}

/** Deterministic planner – used when no provider is connected, as a fallback, and as a baseline for AI output. */
export function heuristicPlan(profile: DatasetProfile, hints: PlanHints): ModelSpec {
  const target = hints.targetColumn ?? guessTarget(hints.prompt, profile);
  const problemType = hints.problemType ?? inferProblemType(hints.prompt, profile, target);
  const cols = profile.columns;
  const identifiers = cols.filter((c) => c.semanticType === 'identifier').map((c) => c.name);
  const leaks = (profile.warnings ?? []).filter((w) => w.code === 'leakage' && w.column).map((w) => w.column as string);
  const skewed = cols.some((c) => c.skew != null && Math.abs(c.skew) > 2);
  const dist = profile.target?.distribution;
  const imbalanced = dist ? Math.min(...Object.values(dist)) < 0.15 : false;
  const timeColumn = cols.find((c) => c.semanticType === 'datetime')?.name ?? null;
  const textColumn = cols.find((c) => c.semanticType === 'text' && c.name !== target)?.name ?? null;
  const isRec = problemType === 'recommendation';
  const userColumn = isRec ? (cols.find((c) => /user|customer|khach/i.test(c.name))?.name ?? null) : null;
  const itemColumn = isRec ? (cols.find((c) => /item|product|san_?pham|sku/i.test(c.name))?.name ?? null) : null;

  const algorithms = applyConstraints(problemType, DEFAULT_CANDIDATES[problemType], hints.constraints);
  if (hints.constraints.allowDeepLearning && ALGORITHMS_BY_PROBLEM[problemType].includes('mlp_torch')) algorithms.push('mlp_torch');

  const primary = problemType === 'classification' && !imbalanced && dist && Object.keys(dist).length > 2 ? 'accuracy' : DEFAULT_PRIMARY_METRIC[problemType];
  const additional =
    problemType === 'classification' || problemType === 'text_classification'
      ? (['accuracy', 'precision', 'recall', 'f1', 'roc_auc'] as const).filter((m) => m !== primary)
      : problemType === 'regression' || problemType === 'timeseries_forecasting'
        ? (['rmse', 'mae', 'r2'] as const).filter((m) => m !== primary)
        : [];

  const spec: ModelSpecInput = {
    problemType,
    objective: hints.prompt.slice(0, 2000),
    target: problemType === 'clustering' || problemType === 'recommendation' ? null : target,
    excludeColumns: [...new Set([...identifiers, ...leaks])].filter((c) => c !== target && c !== userColumn && c !== itemColumn),
    timeColumn: problemType === 'timeseries_forecasting' ? timeColumn : null,
    textColumn: problemType === 'text_classification' ? textColumn : null,
    userColumn,
    itemColumn,
    preprocessing: {
      scaling: skewed ? 'robust' : 'standard',
      imbalance: imbalanced ? 'class_weight' : 'none',
      outliers: skewed ? 'clip_iqr' : 'none',
    },
    split: { strategy: problemType === 'timeseries_forecasting' ? 'time' : problemType === 'classification' ? 'stratified' : 'random' },
    candidates: algorithms.map((algorithm) => ({ algorithm })),
    tuning: {
      strategy: profile.rowCount > 200_000 ? 'random' : 'bayesian',
      maxTrials: profile.rowCount > 200_000 ? 8 : 20,
      timeoutSec: Math.max(60, Math.floor((hints.constraints.maxTrainingMinutes * 60) / Math.max(algorithms.length, 1))),
    },
    metrics: { primary, additional: [...additional] },
    deployment: { latencyBudgetMs: hints.constraints.maxLatencyMs, explainability: hints.constraints.interpretability !== 'low' },
    rationale: 'Kế hoạch sinh tự động bằng quy tắc từ hồ sơ dữ liệu.',
  };
  return ModelSpecSchema.parse(spec);
}
