# Bàn giao công việc

_Tạo lúc 2026-12-20T10:43:13.651Z_

## Mục tiêu
Xây dựng **ModelForge**: nền tảng xây dựng mô hình AI bản production-ready. Người dùng mô tả mô hình bằng ngôn ngữ tự nhiên, tải lên hoặc kết nối dataset, chọn nhà cung cấp AI (OpenAI, Anthropic, Gemini, Azure OpenAI, Hugging Face, endpoint tương thích OpenAI). Hệ thống sẽ lập kế hoạch, tiền xử lý, huấn luyện, đánh giá, so sánh, đăng ký phiên bản, triển khai REST/batch và giám sát mô hình. Có RBAC 5 vai trò, phê duyệt human-in-the-loop và audit log.

Stack: Next.js + TS + Tailwind (web); NestJS + Prisma/PostgreSQL + BullMQ/Redis (API); FastAPI + scikit-learn/XGBoost/LightGBM (ML); S3/MinIO; OpenTelemetry/Prometheus/Grafana; Docker/compose/K8s/GitHub Actions.

Yêu cầu bảo mật bắt buộc:
- Không hardcode bí mật.
- Mã hoá API key khi lưu.
- Cấu hình qua env, kèm file `.env.example`.
- Che giấu bí mật ở UI, log, phản hồi API và lịch sử.
- Validate đầu vào ở cả client và server.

Quy ước trả lời người dùng: tiếng Việt, gọi người dùng là "Chị Huỳnh Anh", tự xưng "em", súc tích.

## Đã làm xong
- **Monorepo pnpm** tại `/home/user/modelforge`: đã khởi tạo git (nhánh `main`), có 1 commit `ad7129c feat: ModelForge core – shared contracts, ML service, NestJS API with tests`.
- **packages/shared**: chứa RBAC, ModelSpec (Zod), các schema API và hàm redact. Vitest: 7 test pass.
- **services/ml** (FastAPI, venv tại `services/ml/.venv`): làm xong profiling, tiền xử lý chống leakage, 7 loại bài toán, tuning grid/random/Bayesian, drift PSI, sandbox AST + rlimits, codegen (train.py, model card, báo cáo, deployment.yaml), bundle joblib kiểm tra sha256, job chạy theo process riêng, sự kiện đẩy qua Redis stream. Pytest: 34 test pass.
- **apps/api** (NestJS): làm xong auth (JWT + refresh token xoay vòng, argon2id, khoá tài khoản), workspace/RBAC guard, mã hoá envelope AES-256-GCM, adapter nhà cung cấp kèm chống SSRF, datasets, planning (AI + fallback heuristic), training qua SSE, registry, deployments (duyệt bốn mắt, endpoint key, rate limit, rollback, batch), monitoring, audit, health/metrics, worker BullMQ. Đã có Prisma schema và migration init. `tsc` OK; vitest 42 test pass (22 unit + 20 e2e trên Postgres/Redis thật).
- **apps/web (đang làm dở)**:
  - Cấu hình: `next.config.mjs` (rewrite `/api/v1` sang API, CSP), tsconfig, tailwind (dark mode qua `[data-theme="dark"]`), `app/globals.css` (token màu và palette biểu đồ).
  - Thư viện: `lib/api.ts` (token trong bộ nhớ, tự refresh, SSE), `lib/hooks.tsx` (SessionProvider, useWsApi), `lib/format.ts`.
  - Components: `components/ui.tsx` (Button, Field, Input, Select, Textarea, Card, PageHeader, StatusBadge có icon + nhãn, Skeleton, Loading/Empty/ErrorState, Modal dùng `<dialog>`, Stat, Table, Progress), `components/toast.tsx` (aria-live), `components/theme.tsx` (ThemeToggle và `themeInitScript` chống nháy).

## Trạng thái hiện tại
- Web chưa có `shell.tsx`, `charts.tsx`, `app/layout.tsx` và chưa có trang nào.
- Web chưa từng được typecheck hay build. Các thay đổi web chưa commit.
- Postgres 16 (data dir `/var/tmp/mf-pg`, port 55432) và Redis (port 56379) đang chạy nền trong container này. Có thể chúng mất khi container bị thu hồi.

## Việc còn lại (theo thứ tự ưu tiên)
1. **Components web còn thiếu:**
   - `components/shell.tsx`: sidebar và topbar responsive, drawer cho mobile, chuyển workspace, ThemeToggle.
   - `components/charts.tsx`: biểu đồ SVG Line/Bar/Histogram/Heatmap có tooltip, legend khi ≥2 series và chế độ xem dạng bảng.
2. **Khung app:** `app/layout.tsx` (nhúng `themeInitScript`, ToastProvider, SessionProvider), `app/page.tsx` (redirect), các trang auth (login, register, forgot-password, reset-password), layout `(app)` bắt buộc đăng nhập.
3. **Các trang chức năng:**
   - Dashboard; wizard tạo mô hình `models/new`.
   - Projects: danh sách và chi tiết (xem/sửa plan, bắt đầu train, xem code), trang compare.
   - Datasets: upload/connect và trang profile.
   - `runs/[id]`: theo dõi realtime qua SSE, có nút huỷ.
   - Registry; deployments: danh sách và chi tiết (duyệt, key chỉ hiện một lần, rollback, batch, biểu đồ).
   - Monitoring; settings: providers (key che giấu, rotate, health), members, profile; audit.
4. Chạy `pnpm --filter @modelforge/web typecheck` và `next build`. Tuỳ chọn: Playwright e2e và chụp màn hình để kiểm tra biểu đồ.
5. **Hạ tầng:**
   - Dockerfile cho api, worker, web, ml.
   - `docker-compose.yml` gồm postgres, redis, minio, api, worker, ml, web, prometheus, grafana, otel-collector.
   - Thư mục `infra/`: cấu hình prometheus, provisioning grafana, manifest k8s (HPA, NetworkPolicy chặn egress của ML, securityContext).
   - `.github/workflows/ci.yml`.
6. Viết `README.md` tiếng Việt: kiến trúc, cách chạy, lưu ý bảo mật, những gì chưa kiểm chứng.
7. Commit kèm các dòng attribution theo system reminder. **Không push, không tạo PR** trừ khi người dùng yêu cầu.
8. Trả lời cuối cho người dùng bằng tiếng Việt, trung thực về những gì đã và chưa kiểm chứng. Gọi WrapUp trước khi viết tin nhắn cuối.

## File, đường dẫn, repo, liên kết quan trọng
- Repo: `/home/user/modelforge`, gồm `apps/api`, `apps/web`, `packages/shared`, `services/ml`, `.env.example`.
- Prisma: `apps/api/prisma/schema.prisma`, migration `20261220103404_init`, file `seed.ts` (tạo Owner từ biến env `SEED_ADMIN_*`).
- Cấu hình test API: `apps/api/test/setup.ts`, DB `postgresql://postgres@127.0.0.1:55432/modelforge_test`, Redis `127.0.0.1:56379`.
- Palette biểu đồ: file `references/palette.md` của skill dataviz.
  - Series sáng: `#257de0 #f47230 #00b894`.
  - Series tối: `#338ced #e76624 #00a888`.
  - Trạng thái: good `#0aac23`, warning `#fbb315`, serious `#f18a59`, critical `#dc3c3d`.
- Chromium cho Playwright nằm ở `/opt/pw-browsers/chromium`. Trong `apps/web`, `@playwright/test` được pin bản 1.63.0.
- Transcript đầy đủ: `/root/.claude/projects/-home-user/810fb73a-3e17-5348-ad3d-6a0da6d7d81f.jsonl`.

## Quyết định đã chốt và lý do
- **AI chỉ chọn trong danh sách cho phép (allow-list) của ModelSpec; không bao giờ chạy code do AI sinh trực tiếp.** Code được sinh từ template, có escape; transform tuỳ chỉnh chạy trong sandbox. Lý do: an toàn và tái lập được.
- **Mã hoá envelope:** mỗi secret có DEK riêng, DEK được bọc bằng KEK lấy từ `MASTER_KEYS`/`MASTER_KEY_ACTIVE_ID`. AAD gắn với workspace, ref và version, nên hỗ trợ rotate và rewrap.
- **Refresh token dạng opaque:** lưu sha256, phát hiện dùng lại theo family, đặt trong cookie httpOnly SameSite=Strict `mf_rt`. Không cần `JWT_REFRESH_SECRET`.
- **Guard workspace:** trả 404 cho người không phải thành viên, 403 khi thiếu quyền. Deploy production cần người khác duyệt (duyệt bốn mắt).
- **Biến cấu hình:** `ALLOW_PRIVATE_PROVIDER_URLS` mặc định tắt (chặn SSRF).
- **Bộ lọc lỗi bắt ZodError theo tên (duck-typing),** vì có hai bản zod trong dự án.
- **Regex redact neo ở cuối tên khoá,** để tránh redact nhầm các trường như `promptTokens`.
- **Throttle đăng ký 10 lần/phút.**
- **Web:** access token chỉ giữ trong bộ nhớ. Badge trạng thái luôn có icon và nhãn chữ, không chỉ dựa vào màu. Dark mode chọn bộ màu riêng, không đảo màu tự động.

## Vướng mắc, rủi ro, điều chưa kiểm chứng
- **Không có Docker daemon** trong container này, nên docker-compose và Dockerfile (khi viết xong) không chạy thử được ở đây.
- **Web chưa build hoặc typecheck lần nào:** có thể có lỗi type hoặc import (lucide-react, clsx phải có trong package.json).
- **Phần chưa kiểm chứng:** OTel/Prometheus/Grafana chạy thật; gọi nhà cung cấp AI thật (adapter mới chỉ test qua mock); S3/MinIO thật (StorageService bị mock trong e2e); gửi mail SMTP.
- **Postgres/Redis local có thể đã dừng.** Muốn chạy lại test API thì phải khởi động lại: initdb ở `/var/tmp/mf-pg` chạy bằng user postgres, port 55432; Redis port 56379.

## Bước đầu tiên nên làm khi tiếp tục
1. Kiểm tra trạng thái: `cd /home/user/modelforge && git status`, xem `apps/web/package.json` có đủ `clsx` và `lucide-react` không.
2. Viết `components/shell.tsx` và `components/charts.tsx`, rồi `app/layout.tsx`.
3. Chạy `pnpm --filter @modelforge/web typecheck` sớm để bắt lỗi trước khi viết hàng loạt trang.
