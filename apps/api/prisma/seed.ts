/**
 * Optional bootstrap: creates the first Owner from SEED_ADMIN_EMAIL / SEED_ADMIN_PASSWORD.
 * No credentials are hard-coded; nothing happens when the variables are absent.
 */
import { PrismaClient } from '@prisma/client';
import * as argon2 from 'argon2';
import { PasswordSchema } from '@modelforge/shared';

async function main(): Promise<void> {
  const email = process.env.SEED_ADMIN_EMAIL?.trim().toLowerCase();
  const password = process.env.SEED_ADMIN_PASSWORD;
  if (!email || !password) {
    console.log('SEED_ADMIN_EMAIL/SEED_ADMIN_PASSWORD chưa đặt – bỏ qua seed.');
    return;
  }
  PasswordSchema.parse(password);
  const prisma = new PrismaClient();
  try {
    const exists = await prisma.user.findUnique({ where: { email } });
    if (exists) {
      console.log('Người dùng đã tồn tại – bỏ qua.');
      return;
    }
    await prisma.user.create({
      data: {
        email,
        name: 'Administrator',
        passwordHash: await argon2.hash(password, { type: argon2.argon2id }),
        memberships: { create: { role: 'OWNER', workspace: { create: { name: 'Default workspace', slug: `default-${Date.now().toString(36)}` } } } },
      },
    });
    console.log(`Đã tạo Owner ${email}`);
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((err: Error) => {
  console.error(err.message);
  process.exit(1);
});
