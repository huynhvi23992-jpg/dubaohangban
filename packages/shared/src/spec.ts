import { z } from 'zod';

/**
 * ModelSpec is the contract between the AI planner and the training engine.
 * The AI can only choose from these allow-listed values; it never sends code
 * that is executed directly. Mirrored by `services/ml/app/schemas.py`.
 */

export const PROBLEM_TYPES = [
  'classification',
  'regression',
  'clustering',
  'timeseries_forecasting',
  'recommendation',
  'anomaly_detection',
  'text_classification',
] as const;
export const ProblemTypeSchema = z.enum(PROBLEM_TYPES);
export type ProblemType = z.infer<typeof ProblemTypeSchema>;

export const ALGORITHMS = [
  'logistic_regression',
  'linear_regression',
  'ridge',
  'random_forest',
  'gradient_boosting',
  'xgboost',
  'lightgbm',
  'svm',
  'knn',
  'kmeans',
  'dbscan',
  'isolation_forest',
  'naive_bayes',
  'linear_svc_text',
  'lag_gradient_boosting',
  'item_knn',
  'mlp_torch',
] as const;
export const AlgorithmSchema = z.enum(ALGORITHMS);
export type Algorithm = z.infer<typeof AlgorithmSchema>;

/** Which algorithms are valid for which problem type. */
export const ALGORITHMS_BY_PROBLEM: Record<ProblemType, readonly Algorithm[]> = {
  classification: ['logistic_regression', 'random_forest', 'gradient_boosting', 'xgboost', 'lightgbm', 'svm', 'knn', 'mlp_torch'],
  regression: ['linear_regression', 'ridge', 'random_forest', 'gradient_boosting', 'xgboost', 'lightgbm', 'svm', 'knn', 'mlp_torch'],
  clustering: ['kmeans', 'dbscan'],
  timeseries_forecasting: ['lag_gradient_boosting', 'ridge', 'lightgbm', 'xgboost'],
  recommendation: ['item_knn'],
  anomaly_detection: ['isolation_forest'],
  text_classification: ['naive_bayes', 'linear_svc_text', 'logistic_regression'],
};

export const METRICS = [
  'accuracy',
  'precision',
  'recall',
  'f1',
  'roc_auc',
  'log_loss',
  'rmse',
  'mae',
  'r2',
  'mape',
  'silhouette',
  'davies_bouldin',
  'precision_at_k',
  'anomaly_rate',
] as const;
export const MetricSchema = z.enum(METRICS);

const columnName = z
  .string()
  .min(1)
  .max(256)
  .regex(/^[^\u0000-\u001f]+$/, 'Tên cột không hợp lệ');

const paramValue = z.union([z.string().max(128), z.number().finite(), z.boolean(), z.null()]);

export const CandidateSchema = z.object({
  algorithm: AlgorithmSchema,
  params: z.record(z.string().max(64), paramValue).default({}),
  searchSpace: z
    .record(
      z.string().max(64),
      z.union([
        z.array(paramValue).min(1).max(20),
        z.object({ low: z.number(), high: z.number(), log: z.boolean().default(false), type: z.enum(['int', 'float']) }),
      ]),
    )
    .optional(),
});
export type Candidate = z.infer<typeof CandidateSchema>;

export const ModelSpecSchema = z
  .object({
    version: z.literal('1').default('1'),
    problemType: ProblemTypeSchema,
    objective: z.string().min(1).max(2000),
    target: columnName.nullable().default(null),
    features: z.array(columnName).max(2000).default([]),
    excludeColumns: z.array(columnName).max(2000).default([]),
    timeColumn: columnName.nullable().default(null),
    textColumn: columnName.nullable().default(null),
    userColumn: columnName.nullable().default(null),
    itemColumn: columnName.nullable().default(null),
    forecastHorizon: z.number().int().min(1).max(365).default(1),
    preprocessing: z
      .object({
        missingNumeric: z.enum(['mean', 'median', 'constant', 'drop']).default('median'),
        missingCategorical: z.enum(['most_frequent', 'constant']).default('most_frequent'),
        encoding: z.enum(['onehot', 'ordinal']).default('onehot'),
        scaling: z.enum(['standard', 'minmax', 'robust', 'none']).default('standard'),
        outliers: z.enum(['none', 'clip_iqr']).default('none'),
        imbalance: z.enum(['none', 'class_weight', 'undersample']).default('none'),
        dateFeatures: z.boolean().default(true),
        textVectorizer: z.enum(['tfidf']).default('tfidf'),
        maxCategories: z.number().int().min(2).max(1000).default(50),
      })
      .default({}),
    split: z
      .object({
        strategy: z.enum(['random', 'stratified', 'time']).default('stratified'),
        testSize: z.number().min(0.05).max(0.5).default(0.2),
        validationSize: z.number().min(0).max(0.4).default(0.1),
        seed: z.number().int().min(0).max(2 ** 31 - 1).default(42),
      })
      .default({}),
    candidates: z.array(CandidateSchema).min(1).max(10),
    tuning: z
      .object({
        strategy: z.enum(['none', 'grid', 'random', 'bayesian']).default('random'),
        maxTrials: z.number().int().min(1).max(200).default(20),
        cvFolds: z.number().int().min(2).max(10).default(3),
        timeoutSec: z.number().int().min(10).max(86_400).default(900),
      })
      .default({}),
    metrics: z
      .object({
        primary: MetricSchema,
        additional: z.array(MetricSchema).max(12).default([]),
      }),
    deployment: z
      .object({
        latencyBudgetMs: z.number().int().min(1).max(60_000).default(300),
        expectedRps: z.number().min(0).max(100_000).default(5),
        explainability: z.boolean().default(true),
      })
      .default({}),
    rationale: z.string().max(4000).default(''),
  })
  .superRefine((spec, ctx) => {
    const allowed = ALGORITHMS_BY_PROBLEM[spec.problemType];
    spec.candidates.forEach((c, i) => {
      if (!allowed.includes(c.algorithm)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['candidates', i, 'algorithm'],
          message: `Thuật toán ${c.algorithm} không phù hợp với bài toán ${spec.problemType}`,
        });
      }
    });
    const needsTarget = ['classification', 'regression', 'timeseries_forecasting', 'text_classification'];
    if (needsTarget.includes(spec.problemType) && !spec.target) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['target'], message: 'Bài toán này cần biến mục tiêu' });
    }
    if (spec.problemType === 'timeseries_forecasting' && !spec.timeColumn) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['timeColumn'], message: 'Dự báo chuỗi thời gian cần cột thời gian' });
    }
    if (spec.problemType === 'text_classification' && !spec.textColumn) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['textColumn'], message: 'Phân loại văn bản cần cột văn bản' });
    }
    if (spec.problemType === 'recommendation' && (!spec.userColumn || !spec.itemColumn)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['userColumn'], message: 'Gợi ý cần cột người dùng và cột sản phẩm' });
    }
    if (spec.target && spec.features.includes(spec.target)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['features'], message: 'Biến mục tiêu không được nằm trong danh sách đặc trưng (rò rỉ dữ liệu)' });
    }
  });

export type ModelSpec = z.infer<typeof ModelSpecSchema>;
export type ModelSpecInput = z.input<typeof ModelSpecSchema>;

/** Default primary metric per problem type. */
export const DEFAULT_PRIMARY_METRIC: Record<ProblemType, z.infer<typeof MetricSchema>> = {
  classification: 'f1',
  regression: 'rmse',
  clustering: 'silhouette',
  timeseries_forecasting: 'mae',
  recommendation: 'precision_at_k',
  anomaly_detection: 'anomaly_rate',
  text_classification: 'f1',
};

/** Metrics where a lower value is better – used when ranking candidates. */
export const LOWER_IS_BETTER = new Set(['rmse', 'mae', 'mape', 'log_loss', 'davies_bouldin']);
