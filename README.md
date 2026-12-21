# ModelForge

> **Dùng ngay bản web dự báo bán hàng:** https://huynhvi23992-jpg.github.io/dubaohangban/
> Chọn file "Danh sách đơn hàng" xuất từ Sapo (hoặc CSV) để xem dự báo số lượng bán 7 ngày tới cho từng sản phẩm. File được xử lý ngay trên trình duyệt và không gửi lên máy chủ nào. Mã nguồn trang này nằm ở `apps/forecast-web`.

Nền tảng xây dựng mô hình AI từ mô tả bằng ngôn ngữ tự nhiên. Người dùng mô tả mục tiêu, tải lên hoặc kết nối dữ liệu, chọn nhà cung cấp AI (OpenAI, Anthropic, Gemini, Azure OpenAI, Hugging Face hoặc endpoint tương thích OpenAI). Từ đó ModelForge lập kế hoạch, tiền xử lý, huấn luyện, đánh giá, so sánh, đăng ký phiên bản, triển khai REST/batch và giám sát mô hình.

## Kiến trúc

```
Trình duyệt ──► web (Next.js, :3000) ──/api/v1──► api (NestJS, :4000) ──► ml (FastAPI, :8000)
                                                 │   ▲                     │
                                                 ▼   │ SSE                 ▼
                                   PostgreSQL · Redis (BullMQ + stream) · S3/MinIO
                                                 ▲
                                    worker (BullMQ: lập kế hoạch, huấn luyện, batch, snapshot giám sát)
```

| Thành phần | Công nghệ | Vai trò |
|---|---|---|
| `apps/web` | Next.js 15, TypeScript, Tailwind | Giao diện. Proxy `/api/v1` cùng origin nên cookie refresh không rời domain. |
| `apps/api` | NestJS, Prisma/PostgreSQL, BullMQ/Redis | Xác thực, RBAC, mã hoá bí mật, adapter nhà cung cấp AI, dữ liệu, kế hoạch, huấn luyện (SSE), registry, triển khai, giám sát, audit. |
| `apps/api` (worker) | cùng image, `dist/src/worker.js` | Hàng đợi: phân tích dữ liệu, lập kế hoạch, huấn luyện, batch, snapshot 5 phút. |
| `services/ml` | FastAPI, scikit-learn, XGBoost, LightGBM, Optuna | Profiling, tiền xử lý chống rò rỉ, 7 loại bài toán, tuning grid/random/Bayesian, drift PSI, sinh mã, phục vụ dự đoán. Job chạy ở process riêng. |
| `packages/shared` | Zod | Hợp đồng dùng chung: RBAC, `ModelSpec`, schema API, hàm che bí mật, thông báo lỗi tiếng Việt. Client và server validate bằng cùng schema. |
| `infra/` | Prometheus, Grafana, OTel Collector, Kubernetes | Quan sát và triển khai. |

**Luồng chính:** mô tả → AI (hoặc heuristic nội bộ) sinh `ModelSpec` trong danh sách cho phép → người dùng xem/sửa → huấn luyện nhiều ứng viên, theo dõi realtime → so sánh → đăng ký phiên bản (checksum SHA-256) → triển khai Staging (tự kích hoạt) hoặc Production (cần người khác duyệt) → API key → giám sát độ trễ, lỗi, drift.

### RBAC 5 vai trò

| Vai trò | Quyền chính |
|---|---|
| Owner | Toàn quyền, kể cả xoá workspace |
| Admin | Như Owner trừ xoá workspace; quản lý thành viên, nhà cung cấp; duyệt triển khai |
| Data Scientist | Dữ liệu, huấn luyện, đổi stage mô hình, đề xuất triển khai |
| Developer | Dùng nhà cung cấp, tạo dự án, tạo triển khai và API key |
| Viewer | Chỉ xem |

Không ai gán được vai trò cao hơn vai trò của mình. Người không phải thành viên nhận 404 (không lộ sự tồn tại của workspace); thành viên thiếu quyền nhận 403.

## Dự báo bán hàng theo sản phẩm

Trang **Dự báo bán hàng** (`/forecasts`) dự báo số lượng bán những ngày tới cho từng sản phẩm, từ file đơn hàng thô:

- **Đầu vào:** file xuất "Danh sách đơn hàng" của Sapo, tải lên nguyên bản, hoặc bất kỳ bảng nào có cột ngày, mã hàng, số lượng (CSV, Excel, JSON, Parquet). Hệ thống tự tìm dòng tiêu đề, bỏ phần bộ lọc phía trên, và chỉ giữ các cột về đơn và sản phẩm. Tên, số điện thoại, địa chỉ khách không được đọc vào kết quả. Bước này cũng áp dụng khi profiling bộ dữ liệu.
- **Làm sạch:** loại đơn đã huỷ và đơn sỉ / bất thường (mặc định trên 50 sp/đơn, có liệt kê mã đơn). Tuỳ chọn loại dòng giá 0đ (quà tặng, bao bì) và trừ hàng trả lại.
- **Mô hình:** cộng số lượng theo ngày cho từng mẫu (phần mã trước dấu `-` đầu tiên, ví dụ `169-XANHWASH-L` → `169`). Hệ thống so 6 cách trên tối đa 16 tuần gần nhất (rolling backtest): bằng tuần trước, trung bình 2 tuần, trọng số 4 tuần, trọng số 12 tuần học từ lịch sử (NNLS), kết hợp, và Gradient Boosting chung cho mọi sản phẩm. Hệ thống giữ cách có sai lệch tổng tuần theo từng mẫu thấp nhất.
- **Theo màu/size:** lấy dự báo của mẫu chia theo tỷ lệ bán 8 tuần gần nhất của từng mã. Tổng các mã luôn khớp tổng mẫu. Cách này tránh việc dự báo trực tiếp từng mã thường đoán thiếu.
- **Khoảng và số nên chuẩn bị:** khoảng 10%–90% và mức 80% ("đủ hàng 8/10 lần") lấy từ sai số thực tế khi thử lại. Mẫu bán dưới 2 sp/tuần dùng phân phối Poisson. Trang cũng hiển thị tỷ lệ đủ hàng đo được khi thử lại.
- **Đầu ra:** tổng dự báo kèm khoảng, biểu đồ đã bán và dự báo, bảng theo ngày (ẩn mẫu không bán 8 tuần), tải file `.xlsx`.
- **Quyền:** xem cần `model:read`, tạo và xoá cần `training:run`. Mọi lần tạo và xoá đều ghi audit.

Code chính: `services/ml/app/sales_forecast.py`, `apps/api/src/forecasts/`, `apps/web/app/(app)/forecasts/`.

### Bản web chạy trên trình duyệt (`apps/forecast-web`)

Trang tĩnh dùng TypeScript thuần, không cần máy chủ. Trang có bộ đọc `.xlsx` và CSV riêng, chạy cùng thuật toán với dịch vụ ML (trừ Gradient Boosting, vì cách này chưa từng thắng trên dữ liệu thật). Trang cho chọn khoảng dự báo 7 ngày, 15 ngày, 1 tháng, 2 tháng, hoặc tự chọn ngày bắt đầu và kết thúc (dài tối đa 92 ngày, kết thúc không quá 120 ngày sau ngày cuối có dữ liệu). Mỗi khoảng được thử lại trên đúng độ dài và độ lùi đó, nên mức sai lệch hiển thị là của dự báo xa như vậy. Người dùng có thể nhập **lịch sự kiện** (khuyến mãi, lễ Tết, hàng mới về, hết hàng; cả đã qua và sắp tới, cho tất cả, một số mã mẫu như `181`, hoặc màu/size như `181-NAUMOCHA` / `181-NAUMOCHA-L`; lưu trong `localStorage`). Sự kiện theo màu/size được áp trên lưới SKU: phần bán bị mất được cộng lại vào mẫu, và ngày bị ảnh hưởng của mẫu được nhân với 1 − tỷ lệ của các màu/size đó × (1 − hệ số). Ngày sự kiện đã qua được thay bằng mức bán bình thường của 28 ngày trước đó khi tính mức bán và hệ số theo thứ. Tỷ lệ bán thực tế / bình thường được gộp theo loại sự kiện để làm hệ số cho ngày sự kiện sắp tới, trừ khi người dùng nhập %. Riêng loại **Theo mùa** học theo tên mùa và theo từng mẫu: “Mùa nóng” sắp tới của mẫu `181` dùng tỷ lệ bán của chính `181` trong các “Mùa nóng” đã qua; mẫu chưa đủ dữ liệu trong mùa đó dùng tỷ lệ chung của mùa. Hết hàng luôn là ×0. Khi thử lại, ngày của một sự kiện dùng hệ số học từ các sự kiện khác cùng loại (leave-one-out), và trang hiển thị sai lệch khi có và khi không có lịch (`src/events.ts`). Mọi tính toán chạy trong Web Worker. CSP chặn mọi kết nối mạng (`connect-src 'none'`). Test `test/parity.test.ts` chạy cùng dữ liệu mẫu và yêu cầu kết quả khớp với bản Python.

```bash
pnpm --filter @modelforge/forecast-web dev     # chạy thử tại http://localhost:5173
pnpm --filter @modelforge/forecast-web test    # so khớp với Python
pnpm --filter @modelforge/forecast-web build   # ra apps/forecast-web/dist
```

Mỗi lần push lên `main` có thay đổi trong `apps/forecast-web`, workflow `.github/workflows/pages.yml` sẽ build và đăng lại lên GitHub Pages. Nếu sửa thuật toán ở `services/ml/app/sales_forecast.py`, hãy chạy lại `services/ml/.venv/bin/python apps/forecast-web/test/make_expected.py` từ thư mục `services/ml` để cập nhật dữ liệu so khớp.

## Chạy bằng Docker Compose

```bash
cp .env.example .env
```

Điền mọi bí mật còn trống trong `.env`, ví dụ:

```bash
openssl rand -base64 48            # JWT_ACCESS_SECRET
echo "k1:$(openssl rand -base64 32)"   # MASTER_KEYS
openssl rand -hex 32               # ML_SERVICE_TOKEN, POSTGRES_PASSWORD, MINIO_ROOT_PASSWORD, GRAFANA_ADMIN_PASSWORD
```

```bash
docker compose up -d --build
```

- Web: http://localhost:3000 (đăng ký tài khoản đầu tiên, hoặc chạy seed với `SEED_ADMIN_*`).
- Grafana: http://localhost:3001 (chỉ bind localhost), dashboard "ModelForge – Tổng quan".
- Mạng `data` là mạng internal: Postgres, Redis, MinIO và ML service không có đường ra Internet.

## Chạy khi phát triển (không cần Docker)

Yêu cầu: Node 22, pnpm 10, Python 3.12+, PostgreSQL 16, Redis 7, một S3 tương thích (MinIO).

```bash
pnpm install
```

```bash
pnpm build:shared
```

```bash
cd services/ml && python3 -m venv .venv && .venv/bin/pip install -r requirements-dev.txt
```

Đặt biến môi trường theo `.env.example`, rồi chạy:

```bash
pnpm db:migrate
```

```bash
cd services/ml && .venv/bin/uvicorn app.main:app --port 8000
```

```bash
pnpm --filter @modelforge/api dev
```

```bash
pnpm --filter @modelforge/api build && node apps/api/dist/src/worker.js
```

```bash
pnpm --filter @modelforge/web dev
```

## Kiểm thử

| Lệnh | Phạm vi |
|---|---|
| `pnpm --filter @modelforge/shared test` | RBAC, ModelSpec, che bí mật, thông báo lỗi, form dự báo (9 test) |
| `pnpm --filter @modelforge/api test` | 23 unit + 21 e2e API trên Postgres/Redis thật; ML và S3 được mock (44 test) |
| `cd services/ml && .venv/bin/pytest -q` | Profiling, huấn luyện, sandbox, dự báo bán hàng, API ML (43 test) |
| `pnpm --filter @modelforge/forecast-web test` | Bản web dự báo: khớp Python (mẫu và màu/size, 7 và 14 ngày), dự báo dài và khoảng tự chọn, lịch sự kiện theo mẫu và theo màu/size trên dữ liệu giả lập, không đọc cột khách hàng, CSV (22 test) |
| `pnpm --filter @modelforge/web typecheck && pnpm --filter @modelforge/web build` | Kiểu và build Next.js |
| `E2E_BASE_URL=http://localhost:3000 pnpm --filter @modelforge/web test:e2e` | Playwright chạy trên một stack đang chạy: đăng ký, tải dữ liệu, lập kế hoạch, huấn luyện, so sánh, triển khai, tạo key, gọi `/predict`; dự báo bán hàng từ file kiểu Sapo và tải Excel |

API e2e đọc `DATABASE_URL`/`REDIS_URL` (mặc định `127.0.0.1:55432` và `:56379`, xem `apps/api/test/setup.ts`).

## Triển khai Kubernetes

```bash
kubectl create namespace modelforge
```

```bash
kubectl -n modelforge create secret generic modelforge-secrets --from-env-file=.env.production
```

```bash
kubectl apply -k infra/k8s
```

- Có 4 image: `api` (target `runtime`), `api-migrate` (target `migrate`), `web` (build arg `API_INTERNAL_URL=http://api:4000`) và `ml`.
- Chỉ `web` được expose qua Ingress. `/metrics`, `/health`, `/ready` không ra ngoài.
- HPA cho api, web, ml; PodDisruptionBudget; namespace áp Pod Security `restricted`; mọi container non-root, `readOnlyRootFilesystem`, drop ALL capabilities.
- NetworkPolicy mặc định deny. ML chỉ được nói chuyện với Redis và S3 trong VPC, không có egress Internet. API chỉ ra Internet qua 443 và chặn metadata `169.254.169.254`.
- Postgres, Redis, S3 được giả định là dịch vụ managed. Sửa CIDR trong `networkpolicy.yaml` cho khớp hạ tầng.

## Bảo mật

- **Không hardcode bí mật.** Mọi cấu hình đi qua biến môi trường (`.env.example` liệt kê đủ). API từ chối khởi động nếu thiếu `JWT_ACCESS_SECRET` (≥ 32 ký tự) hoặc `MASTER_KEYS`.
- **Mã hoá API key khi lưu:** envelope encryption AES-256-GCM. Mỗi bí mật có DEK riêng, DEK được bọc bằng KEK từ `MASTER_KEYS`. AAD gắn workspace, ref và version. Hỗ trợ xoay KEK (thêm `k2`, đổi `MASTER_KEY_ACTIVE_ID`) và rotate key nhà cung cấp; key cũ bị thu hồi.
- **Che bí mật:** UI chỉ hiện 4 ký tự cuối; phản hồi API không bao giờ chứa key; log (pino) redact header `authorization`/`cookie`/`x-api-key`; audit log và payload dự đoán đi qua `redactObject`. API key endpoint chỉ hiện một lần, DB chỉ lưu bản băm.
- **Validate hai phía:** web và API dùng chung schema Zod từ `packages/shared`, thông báo lỗi tiếng Việt.
- **Phiên đăng nhập:** access token JWT 15 phút chỉ giữ trong bộ nhớ trình duyệt. Refresh token opaque nằm trong cookie `httpOnly`, `SameSite=Strict`, được xoay vòng mỗi lần dùng; dùng lại token cũ sẽ thu hồi cả "gia đình" token. Mật khẩu băm argon2id, khoá tài khoản khi sai nhiều lần.
- **AI không chạy code trực tiếp.** AI chỉ chọn trong allow-list của `ModelSpec`. Mã huấn luyện sinh từ template có escape; transform tuỳ chỉnh chạy trong sandbox (kiểm tra AST + giới hạn tài nguyên).
- **Chống SSRF:** URL nhà cung cấp tuỳ chỉnh phải là HTTPS công khai trừ khi bật `ALLOW_PRIVATE_PROVIDER_URLS`.
- **Human-in-the-loop:** triển khai Production cần người khác (Owner/Admin) duyệt; người yêu cầu không tự duyệt được. Rollback Production cần quyền duyệt. Mọi thao tác quan trọng được ghi audit kèm correlation ID.
- **Dữ liệu gửi cho nhà cung cấp AI:** mặc định chỉ gửi thống kê tổng hợp (tên cột, kiểu, tỷ lệ thiếu). Gửi dòng mẫu phải bật riêng theo từng dự án.

## Những gì đã và chưa kiểm chứng

Đã chạy được trong môi trường phát triển (Postgres 16, Redis 7, S3 giả lập bằng moto, ML service, API, worker, web production build):

- Toàn bộ test ở bảng trên đều pass.
- Playwright chạy hết luồng thật: đăng ký → tải CSV → phân tích → lập kế hoạch heuristic → huấn luyện 4 thuật toán với tiến độ SSE → so sánh → đăng ký phiên bản → triển khai Staging → tạo API key → gọi `/api/v1/predict` trả 200.
- `kustomize build infra/k8s` và `kubeconform` (Kubernetes 1.30, strict) hợp lệ 23/23 object.
- Gói production của API (`pnpm deploy --prod` + `prisma generate`) khởi động và qua `/ready`.

**Chưa kiểm chứng:**

- `docker build` và `docker compose up` chưa chạy được vì môi trường không có Docker daemon. Dockerfile, compose và CI mới chỉ được kiểm tra cú pháp và từng bước tương đương bên ngoài Docker.
- Gọi nhà cung cấp AI thật: adapter mới được test bằng mock; e2e dùng heuristic nội bộ.
- MinIO thật (mới dùng moto), gửi email SMTP, OTel Collector/Prometheus/Grafana chạy thật.
- Duyệt bốn mắt cho Production mới được test ở tầng API, chưa có e2e trên giao diện với hai tài khoản.
- `ruff` báo lỗi lint ở mã ML hiện có; bước lint trong CI đang để không chặn (`continue-on-error`).
- Image chưa được tối ưu dung lượng và chưa quét lỗ hổng (Trivy/Grype).
