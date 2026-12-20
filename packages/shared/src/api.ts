import { z } from 'zod';
import { ROLES } from './rbac';
import { ModelSpecSchema, ProblemTypeSchema } from './spec';

const trimmed = (max: number) => z.string().trim().min(1).max(max);
// Strip control characters and angle brackets from free-text display fields.
const safeText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .transform((s) => s.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f<>]/g, ''));

export const PasswordSchema = z
  .string()
  .min(12, 'Mật khẩu tối thiểu 12 ký tự')
  .max(128)
  .regex(/[a-z]/, 'Cần ít nhất 1 chữ thường')
  .regex(/[A-Z]/, 'Cần ít nhất 1 chữ hoa')
  .regex(/[0-9]/, 'Cần ít nhất 1 chữ số');

export const EmailSchema = z.string().trim().toLowerCase().email().max(254);

export const RegisterSchema = z.object({
  email: EmailSchema,
  password: PasswordSchema,
  name: safeText(120).pipe(z.string().min(1)),
  workspaceName: safeText(120).optional(),
});
export const LoginSchema = z.object({ email: EmailSchema, password: z.string().min(1).max(128) });
export const ForgotPasswordSchema = z.object({ email: EmailSchema });
export const ResetPasswordSchema = z.object({ token: z.string().min(20).max(200), password: PasswordSchema });
export const ChangePasswordSchema = z.object({ currentPassword: z.string().min(1).max(128), newPassword: PasswordSchema });
export const UpdateProfileSchema = z.object({
  name: safeText(120).pipe(z.string().min(1)).optional(),
  avatarUrl: z.string().url().max(500).startsWith('https://').nullable().optional(),
});

export const CreateWorkspaceSchema = z.object({ name: safeText(120).pipe(z.string().min(1)) });
export const InviteMemberSchema = z.object({ email: EmailSchema, role: z.enum(ROLES) });
export const UpdateMemberSchema = z.object({ role: z.enum(ROLES) });

export const PROVIDER_KINDS = ['OPENAI', 'ANTHROPIC', 'GEMINI', 'AZURE_OPENAI', 'HUGGINGFACE', 'OPENAI_COMPATIBLE'] as const;
export const ProviderKindSchema = z.enum(PROVIDER_KINDS);
export type ProviderKind = z.infer<typeof ProviderKindSchema>;

export const CreateProviderSchema = z
  .object({
    name: trimmed(80),
    kind: ProviderKindSchema,
    apiKey: z.string().trim().min(8).max(500),
    baseUrl: z.string().url().max(500).optional(),
    defaultModel: trimmed(120),
    azureApiVersion: z.string().max(40).optional(),
    monthlyRequestLimit: z.number().int().positive().max(10_000_000).nullable().optional(),
    monthlyTokenLimit: z.number().int().positive().max(10_000_000_000).nullable().optional(),
  })
  .superRefine((v, ctx) => {
    if ((v.kind === 'AZURE_OPENAI' || v.kind === 'OPENAI_COMPATIBLE') && !v.baseUrl) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['baseUrl'], message: 'Cần Base URL cho nhà cung cấp này' });
    }
  });
export const RotateProviderKeySchema = z.object({ apiKey: z.string().trim().min(8).max(500) });
export const UpdateProviderSchema = z.object({
  name: trimmed(80).optional(),
  defaultModel: trimmed(120).optional(),
  monthlyRequestLimit: z.number().int().positive().nullable().optional(),
  monthlyTokenLimit: z.number().int().positive().nullable().optional(),
});

export const DATA_SOURCE_KINDS = ['UPLOAD', 'SQL', 'GOOGLE_SHEETS', 'S3'] as const;
export const ConnectDatasetSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('SQL'),
    name: trimmed(120),
    connectionString: z.string().min(10).max(1000).regex(/^(postgres(ql)?|mysql):\/\//, 'Chỉ hỗ trợ PostgreSQL/MySQL'),
    query: z
      .string()
      .min(10)
      .max(10_000)
      .refine((q) => /^\s*(select|with)\b/i.test(q) && !/;\s*\S/.test(q), 'Chỉ cho phép một câu SELECT'),
  }),
  z.object({ kind: z.literal('GOOGLE_SHEETS'), name: trimmed(120), sheetUrl: z.string().url().startsWith('https://docs.google.com/spreadsheets/') }),
  z.object({ kind: z.literal('S3'), name: trimmed(120), uri: z.string().regex(/^s3:\/\/[a-z0-9.-]{3,63}\/.+/) }),
]);

export const ConstraintsSchema = z.object({
  maxTrainingMinutes: z.number().int().min(1).max(1440).default(30),
  interpretability: z.enum(['low', 'medium', 'high']).default('medium'),
  maxLatencyMs: z.number().int().min(1).max(60_000).default(300),
  allowDeepLearning: z.boolean().default(false),
  shareSampleRowsWithProvider: z.boolean().default(false),
});

export const CreateProjectSchema = z.object({
  name: trimmed(120),
  prompt: z.string().trim().min(10, 'Hãy mô tả mục tiêu chi tiết hơn').max(4000),
  datasetVersionId: z.string().uuid(),
  providerConnectionId: z.string().uuid().nullable().optional(),
  targetColumn: z.string().max(256).nullable().optional(),
  problemType: ProblemTypeSchema.nullable().optional(),
  constraints: ConstraintsSchema.default({}),
});

export const UpdatePlanSchema = z.object({ spec: ModelSpecSchema });
export const StartTrainingSchema = z.object({ planId: z.string().uuid() });

export const CreateDeploymentSchema = z.object({
  modelVersionId: z.string().uuid(),
  name: trimmed(80),
  environment: z.enum(['STAGING', 'PRODUCTION']),
  rateLimitPerMinute: z.number().int().min(1).max(100_000).default(600),
  logPayloads: z.boolean().default(false),
});
export const ReviewDecisionSchema = z.object({ approve: z.boolean(), comment: safeText(2000).optional() });
export const CreateEndpointKeySchema = z.object({ name: trimmed(80) });
export const PredictSchema = z.object({
  records: z.array(z.record(z.string().max(256), z.union([z.string().max(10_000), z.number(), z.boolean(), z.null()]))).min(1).max(1000),
});

// ─── Sales forecasting (multi-product, from raw order exports) ──────────────
export const FORECAST_LEVELS = ['model', 'sku'] as const;
export const CreateSalesForecastSchema = z.object({
  datasetVersionId: z.string({ required_error: 'Hãy chọn bộ dữ liệu đơn hàng' }).uuid('Hãy chọn bộ dữ liệu đơn hàng'),
  name: safeText(120).pipe(z.string().min(1, 'Trường này là bắt buộc')),
  level: z.enum(FORECAST_LEVELS).default('model'),
  horizon: z.coerce.number().int().min(1, 'Tối thiểu 1 ngày').max(28, 'Tối đa 28 ngày').default(7),
  excludeZeroPrice: z.boolean().default(true),
  subtractReturns: z.boolean().default(false),
  maxUnitsPerOrder: z.coerce.number().int().min(1, 'Tối thiểu 1').max(100_000).default(50),
});
export type CreateSalesForecast = z.infer<typeof CreateSalesForecastSchema>;
