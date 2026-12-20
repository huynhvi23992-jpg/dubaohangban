import { expect, test } from '@playwright/test';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';

const SHOTS = process.env.E2E_SCREENSHOT_DIR;
const shot = async (page: import('@playwright/test').Page, name: string) => {
  if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `${name}.png`), fullPage: true });
};

const email = `e2e-fc-${Date.now()}@example.com`;
const password = `Aa1${randomBytes(9).toString('base64url')}`;

test('dự báo bán hàng nhiều sản phẩm từ file đơn hàng kiểu Sapo', async ({ page }) => {
  await page.goto('/register');
  await page.getByLabel('Họ tên').fill('Forecast Tester');
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Mật khẩu', { exact: true }).fill(password);
  await page.getByLabel('Nhập lại mật khẩu').fill(password);
  await page.getByRole('button', { name: 'Tạo tài khoản' }).click();
  await expect(page).toHaveURL(/\/dashboard/);

  await page.getByRole('link', { name: 'Dự báo bán hàng' }).first().click();
  await expect(page.getByRole('heading', { name: 'Dự báo bán hàng' })).toBeVisible();
  await expect(page.getByText('Chưa có bản dự báo nào')).toBeVisible();

  // Client-side validation: horizon out of range.
  await page.getByRole('button', { name: 'Tải file' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('Tên dữ liệu').fill('Đơn hàng 2 tháng');
  await dialog.getByLabel('Tệp dữ liệu').setInputFiles(path.join(__dirname, 'fixtures/sapo-orders.xlsx'));
  await dialog.getByRole('button', { name: 'Tải lên' }).click();
  await expect(page.getByLabel('File đơn hàng', { exact: true })).toHaveValue(/[0-9a-f-]{36}/, { timeout: 30_000 });
  await expect(dialog).toBeHidden();
  await page.getByLabel('Số ngày dự báo').fill('60');
  await page.getByRole('button', { name: 'Tính dự báo' }).click();
  await expect(page.getByText('Tối đa 28 ngày')).toBeVisible();
  await page.getByLabel('Số ngày dự báo').fill('7');
  await shot(page, '10-forecast-form');
  await page.getByRole('button', { name: 'Tính dự báo' }).click();

  await expect(page).toHaveURL(/\/forecasts\/[0-9a-f-]{36}$/, { timeout: 120_000 });
  await expect(page.getByRole('heading', { name: 'Dự báo tuần tới' })).toBeVisible();
  const table = page.getByRole('table', { name: 'Bảng dự báo theo sản phẩm' });
  await expect(table.getByRole('row')).toHaveCount(5); // header + 3 models + total
  await expect(table).toContainText('ÁO POLO TEST');
  await expect(table).not.toContainText('BAO TEST'); // 0đ packaging excluded
  await expect(page.locator('body')).not.toContainText('0900000'); // no customer phone
  await expect(page.getByText(/Đã loại \d+ đơn huỷ/)).toBeVisible();
  await expect(page.getByText(/Đã bỏ 1 đơn sỉ/)).toBeVisible();
  await expect(table.getByRole('columnheader', { name: 'Nên chuẩn bị' })).toBeVisible();
  await shot(page, '11-forecast-detail');

  // Drill into one product.
  await table.getByRole('button', { name: '102' }).click();
  await expect(page.getByRole('figure', { name: /102 · QUẦN JEAN TEST/ })).toBeVisible();
  await page.getByPlaceholder('Tìm mã hoặc tên').fill('sơ mi');
  await expect(table.getByRole('row')).toHaveCount(3);

  const [download] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: 'Tải Excel' }).click()]);
  expect(download.suggestedFilename()).toMatch(/^du-bao-ban-hang-\d{4}-\d{2}-\d{2}\.xlsx$/);
  const file = await download.path();
  const bytes = readFileSync(file);
  expect(bytes.subarray(0, 2).toString()).toBe('PK');
  if (SHOTS) await download.saveAs(path.join(SHOTS, 'forecast.xlsx'));

  await page.goto('/forecasts');
  await expect(page.getByRole('link', { name: 'Dự báo tuần tới' })).toBeVisible();
  await shot(page, '12-forecast-list');
});
