import { expect, test } from '@playwright/test';
import { randomBytes } from 'node:crypto';
import path from 'node:path';

const SHOTS = process.env.E2E_SCREENSHOT_DIR;
const shot = async (page: import('@playwright/test').Page, name: string) => {
  if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `${name}.png`), fullPage: true });
};

// Generated per run; never a real credential.
const email = `e2e-${Date.now()}@example.com`;
const password = `Aa1${randomBytes(9).toString('base64url')}`;

test('đăng ký → dữ liệu → kế hoạch → huấn luyện → so sánh → triển khai', async ({ page }) => {
  // Client-side validation blocks a weak password before any request.
  await page.goto('/register');
  await page.getByLabel('Họ tên').fill('E2E Tester');
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Mật khẩu', { exact: true }).fill('short');
  await page.getByLabel('Nhập lại mật khẩu').fill('short');
  await page.getByRole('button', { name: 'Tạo tài khoản' }).click();
  await expect(page.getByText('Mật khẩu tối thiểu 12 ký tự')).toBeVisible();

  await page.getByLabel('Mật khẩu', { exact: true }).fill(password);
  await page.getByLabel('Nhập lại mật khẩu').fill(password);
  await page.getByLabel('Tên workspace (tuỳ chọn)').fill('E2E Workspace');
  await page.getByRole('button', { name: 'Tạo tài khoản' }).click();
  await expect(page).toHaveURL(/\/dashboard/);
  await expect(page.getByRole('heading', { name: 'Tổng quan' })).toBeVisible();

  // Upload a dataset and wait for profiling.
  await page.goto('/datasets');
  await page.getByRole('button', { name: 'Tải lên dữ liệu' }).first().click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('Tên dữ liệu').fill('Khách hàng churn');
  await dialog.getByLabel('Tệp dữ liệu').setInputFiles(path.join(__dirname, 'fixtures/churn.csv'));
  await dialog.getByRole('button', { name: 'Tải lên' }).click();
  await page.getByRole('link', { name: 'Khách hàng churn' }).click();
  await expect(page.getByText('Điểm chất lượng')).toBeVisible({ timeout: 60_000 });
  await shot(page, '01-dataset-profile');

  // Wizard.
  await page.goto('/models/new');
  await page.getByLabel('Tên dự án').fill('Dự đoán churn');
  await page.getByLabel('Mô tả mô hình bạn muốn xây dựng').fill('Dự đoán khách hàng có rời bỏ dịch vụ hay không, ưu tiên mô hình dễ giải thích.');
  await page.getByRole('button', { name: 'Tiếp tục' }).click();
  await page.getByLabel('Bộ dữ liệu').selectOption({ label: 'Khách hàng churn' });
  await expect(page.getByLabel('Biến mục tiêu (tuỳ chọn)')).toBeEnabled({ timeout: 30_000 });
  await page.getByLabel('Biến mục tiêu (tuỳ chọn)').selectOption('churn');
  await page.getByLabel('Loại bài toán (tuỳ chọn)').selectOption('classification');
  await page.getByRole('button', { name: 'Tiếp tục' }).click();
  await page.getByRole('button', { name: 'Tiếp tục' }).click();
  await page.getByRole('button', { name: 'Tạo và lập kế hoạch' }).click();
  await expect(page).toHaveURL(/\/projects\/[0-9a-f-]{36}$/);
  await expect(page.getByText('Thuật toán ứng viên')).toBeVisible({ timeout: 90_000 });
  await shot(page, '02-project-plan');

  // Train and follow progress live.
  await page.getByRole('button', { name: 'Bắt đầu huấn luyện' }).click();
  await expect(page).toHaveURL(/\/runs\//);
  await expect(page.getByText('Thành công').first()).toBeVisible({ timeout: 150_000 });
  await shot(page, '03-run');

  await page.getByRole('link', { name: 'Xem so sánh' }).click();
  await expect(page.getByRole('heading', { name: 'Bảng xếp hạng ứng viên' })).toBeVisible();
  await shot(page, '04-compare');

  // Deploy to staging (auto-approved) and create a key shown exactly once.
  await page.goto('/registry');
  await page.getByRole('button', { name: 'Triển khai' }).first().click();
  await page.getByRole('dialog').getByLabel('Tên triển khai').fill('churn-staging');
  await page.getByRole('dialog').getByRole('button', { name: 'Tạo triển khai' }).click();
  await expect(page).toHaveURL(/\/deployments\//);
  await expect(page.getByText('Đang hoạt động').first()).toBeVisible();
  await page.getByRole('button', { name: 'Tạo key' }).click();
  await page.getByRole('dialog').getByLabel('Tên gợi nhớ').fill('e2e');
  await page.getByRole('dialog').getByRole('button', { name: 'Tạo', exact: true }).click();
  const keyInput = page.getByLabel('API key', { exact: true });
  await expect(keyInput).toHaveValue(/^mf_/);
  const apiKey = await keyInput.inputValue();
  await page.getByRole('button', { name: 'Tôi đã lưu key' }).click();
  // The full key must not remain anywhere in the page after the dialog closes.
  await expect(page.locator('body')).not.toContainText(apiKey);

  // Call the public predict endpoint with the key.
  const slug = (await page.locator('pre').first().textContent())?.match(/predict\/([a-z0-9-]+)/)?.[1];
  const res = await page.request.post(`/api/v1/predict/${slug}`, {
    headers: { 'x-api-key': apiKey },
    data: { records: [{ customer_id: 'X1', tenure_months: 3, monthly_charges: 99.5, contract: 'monthly', tech_support: 'no' }] },
  });
  expect(res.status()).toBe(200);
  expect((await res.json()).predictions).toHaveLength(1);
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Lịch sử revision' })).toBeVisible();
  await expect(page.getByText('Số yêu cầu và lỗi mỗi giờ')).toBeVisible({ timeout: 30_000 });
  await shot(page, '05-deployment');

  for (const [url, heading] of [
    ['/monitoring', 'Giám sát'],
    ['/audit', 'Nhật ký audit'],
    ['/settings/providers', 'Nhà cung cấp AI'],
    ['/settings/members', 'Thành viên'],
    ['/dashboard', 'Tổng quan'],
  ] as const) {
    await page.goto(url);
    await expect(page.getByRole('heading', { name: heading, level: 1 })).toBeVisible();
    await expect(page.locator('[role=status][aria-live=polite] .animate-pulse')).toHaveCount(0);
  }
  await shot(page, '06-dashboard');
});

test('trang yêu cầu đăng nhập chuyển hướng về /login', async ({ page }) => {
  await page.goto('/projects');
  await expect(page).toHaveURL(/\/login\?next=%2Fprojects/);
});
