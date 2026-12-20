/** Response shapes of the ModelForge API as consumed by the web app. */
export interface DatasetVersionLite {
  id: string;
  version: number;
  rowCount: number | null;
  columnCount: number | null;
  sizeBytes: string | number;
  profileStatus: string;
  profileError?: string | null;
  format: string;
  sha256?: string | null;
  createdAt: string;
}
export interface Dataset {
  id: string;
  name: string;
  description: string | null;
  sourceKind: string;
  createdAt: string;
  versions: DatasetVersionLite[];
}
export interface ColumnProfile {
  name: string;
  dtype: string;
  semanticType: string;
  missing: number;
  missingPct: number;
  unique: number;
  mean?: number | null;
  std?: number | null;
  min?: number | null;
  median?: number | null;
  max?: number | null;
  skew?: number | null;
  outliers?: number;
  histogram?: { edges: number[]; counts: number[] };
  topValues?: { value: string; count: number }[];
}
export interface ProfileWarning {
  severity: 'info' | 'warning' | 'critical';
  code: string;
  column?: string;
  message: string;
}
export interface DatasetProfile {
  rowCount: number;
  columnCount: number;
  duplicateRows: number;
  memoryBytes: number;
  columns: ColumnProfile[];
  correlations: { columns: string[]; matrix: (number | null)[][] };
  target: { kind: string; distribution?: Record<string, number>; histogram?: { edges: number[]; counts: number[] } } | null;
  warnings: ProfileWarning[];
  qualityScore: number;
  recommendations: { step: string; detail: string }[];
}
export interface ProfileResponse {
  id: string;
  version: number;
  status: string;
  error: string | null;
  profile: DatasetProfile | null;
  dataset: { id: string; name: string };
}
export interface Provider {
  id: string;
  name: string;
  kind: string;
  baseUrl: string | null;
  defaultModel: string;
  status: string;
  lastHealthAt: string | null;
  lastHealthLatencyMs: number | null;
  lastHealthError: string | null;
  monthlyRequestLimit: number | null;
  monthlyTokenLimit: number | null;
  keyPreview: string | null;
  keyVersion: number | null;
  createdAt: string;
  usage?: { requests: number; failures: number; tokens: number };
}
export interface RunLite {
  id: string;
  status: string;
  progress: number;
  message?: string | null;
  planId?: string;
  createdAt: string;
  finishedAt?: string | null;
  error?: string | null;
}
export interface Plan {
  id: string;
  version: number;
  spec: Record<string, unknown>;
  source: string;
  promptTokens: number | null;
  completionTokens: number | null;
  warnings: string[];
  createdAt: string;
}
export interface ProjectListItem {
  id: string;
  name: string;
  prompt: string;
  status: string;
  problemType: string | null;
  targetColumn: string | null;
  updatedAt: string;
  datasetVersion: { id: string; version: number; dataset: { id: string; name: string } };
  runs: RunLite[];
}
export interface Project extends Omit<ProjectListItem, 'datasetVersion'> {
  datasetVersion: { id: string; version: number; rowCount: number | null; columnCount: number | null; profileStatus: string; dataset: { id: string; name: string } };
  plans: Plan[];
  constraints: Record<string, unknown>;
  providerConnectionId: string | null;
}
export interface Candidate {
  id: string;
  algorithm: string;
  status: string;
  params: Record<string, unknown>;
  metrics: Record<string, number>;
  confusionMatrix: { labels: string[]; matrix: number[][] } | number[][] | null;
  featureImportance: { feature: string; importance: number }[];
  trainingTimeSec: number | null;
  error: string | null;
  isBest: boolean;
}
export interface Comparison {
  run: { id: string; createdAt: string; finishedAt: string | null; seed: number; dataSplit?: Record<string, number>; versions?: Record<string, string> } | null;
  primaryMetric: string | null;
  problemType?: string;
  best?: { algorithm: string } | null;
  modelVersion?: { id: string; version: number } | null;
  candidates: Candidate[];
}
export interface Run extends RunLite {
  seed: number;
  startedAt: string | null;
  result: Record<string, unknown> | null;
  candidates?: Candidate[];
  plan: { id: string; version: number; spec: Record<string, unknown>; source: string };
  project: { id: string; name: string };
  modelVersions: { id: string; version: number; registeredModelId: string }[];
}
export interface Artifact {
  id: string;
  kind: string;
  name: string;
  version: number;
  sha256: string;
  sizeBytes: number;
  createdAt: string;
}
export interface ModelVersionLite {
  id: string;
  version: number;
  algorithm: string;
  metrics: Record<string, number>;
  stage: string;
  createdAt: string;
}
export interface RegisteredModel {
  id: string;
  name: string;
  projectId: string | null;
  createdAt: string;
  versions: ModelVersionLite[];
}
export interface Revision {
  id: string;
  revision: number;
  status: string;
  requestedById: string | null;
  reviewedById: string | null;
  reviewComment: string | null;
  reviewedAt: string | null;
  activatedAt: string | null;
  createdAt: string;
  modelVersion: { id: string; version: number; algorithm: string; metrics?: Record<string, number>; signature?: { inputs?: { name: string; type: string }[] }; registeredModel: { name: string } };
}
export interface Deployment {
  id: string;
  name: string;
  slug: string;
  environment: 'STAGING' | 'PRODUCTION';
  status: string;
  activeRevisionId: string | null;
  rateLimitPerMinute: number;
  logPayloads: boolean;
  createdAt: string;
  revisions: Revision[];
  apiKeys?: { id: string; name: string; prefix: string; last4: string; lastUsedAt: string | null; createdAt: string }[];
}
export interface BatchJob {
  id: string;
  status: string;
  rowCount: number | null;
  progress: number;
  error: string | null;
  createdAt: string;
  finishedAt: string | null;
}
export interface Alert {
  id: string;
  deploymentId: string | null;
  severity: 'INFO' | 'WARNING' | 'CRITICAL';
  type: string;
  message: string;
  createdAt: string;
}
export interface DashboardData {
  totals: { activeDeployments: number; registeredModels: number; predictions24h: number; openAlerts: number };
  deployments: { id: string; name: string; environment: string; slug: string; requests24h: number; errorRate: number; p95LatencyMs: number | null }[];
  recentRuns: { id: string; status: string; progress: number; createdAt: string; project: { id: string; name: string } }[];
  alerts: Alert[];
  providerUsage: { name: string; kind: string; requests: number; failures: number; tokens: number }[];
}
export interface DeploymentMetrics {
  series: { bucket: string; requests: number; errors: number; p50: number | null; p95: number | null }[];
  drift: (DriftReport & { at: string })[];
  latestDrift: DriftReport | null;
}
export interface Member {
  id: string;
  role: string;
  createdAt: string;
  user: { id: string; email: string; name: string; avatarUrl: string | null };
}
export interface AuditEntry {
  id: string;
  actorId: string | null;
  actorType: string;
  action: string;
  resourceType: string | null;
  resourceId: string | null;
  outcome: string;
  metadata: Record<string, unknown>;
  ip: string | null;
  correlationId: string | null;
  createdAt: string;
}
export interface DriftReport {
  features: Record<string, { psi: number | null; severity: 'none' | 'moderate' | 'high' | 'missing' }>;
  prediction: { psi: number; severity: string } | null;
  driftedFeatures: string[];
  shareDrifted: number;
  maxPsi: number | null;
  sampleSize: number;
  datasetDrift: boolean;
}

// ─── Sales forecasting ──────────────────────────────────────────────────────
export interface ForecastSummary {
  dataStart: string;
  dataEnd: string;
  forecastFrom: string;
  forecastTo: string;
  forecastTotal: number;
  last7Total: number;
  seriesCount: number;
  method: string;
  methodLabel: string;
  weeklyWape?: number;
  totalError?: number;
  forecastLow?: number;
  forecastHigh?: number;
  stockCoverage?: number | null;
}
export interface ForecastParams {
  level: 'model' | 'sku';
  horizon: number;
  excludeZeroPrice: boolean;
  subtractReturns: boolean;
  maxUnitsPerOrder?: number;
}
export interface ForecastSeries {
  key: string;
  name: string;
  history: number[];
  forecast: number[];
  forecastTotal: number;
  low: number;
  high: number;
  stock80: number;
  group?: string;
  share?: number;
  last7Total: number;
  prev7Total: number;
  totalUnits: number;
  activeDays: number;
  lowData: boolean;
  dormant?: boolean;
}
export interface ForecastScore {
  weeklyWape: number;
  totalError: number;
  bias: number;
  partial?: boolean;
}
export interface ForecastResult {
  horizon: number;
  level: 'model' | 'sku';
  dataStart: string;
  dataEnd: string;
  dataDays: number;
  historyDates: string[];
  forecastDates: string[];
  method: string;
  methodLabel: string;
  backtest: {
    days: number;
    windows: number;
    from: string;
    to: string;
    scores: Record<string, ForecastScore>;
    labels: Record<string, string>;
    stockCoverage?: number | null;
    modelLevelScores?: Record<string, ForecastScore>;
  };
  totals: { history: number[]; forecast: number[]; forecastTotal: number; low?: number; high?: number; last7Total: number; prev7Total: number };
  seriesCount: number;
  series: ForecastSeries[];
  prep: {
    lines: number;
    orders: number;
    cancelledOrders: number;
    zeroPriceLines: number;
    invalidLines: number;
    returnedUnits: number;
    usedLines: number;
    usedUnits: number;
    excludedTopItems: { name: string; units: number }[];
    bulkOrders?: { orderId: string; date: string; units: number }[];
    bulkUnits?: number;
  };
}
export interface SalesForecastItem {
  id: string;
  name: string;
  status: string;
  params: ForecastParams;
  summary: ForecastSummary | null;
  error: string | null;
  createdAt: string;
  datasetVersionId: string;
  datasetVersion: { version: number; dataset: { id: string; name: string } };
}
export interface SalesForecastDetail extends SalesForecastItem {
  result: ForecastResult | null;
}
