import path from 'node:path';

const env = process.env;
const root = process.cwd();

export const config = {
  port: Number(env.PORT ?? 3000),
  host: env.HOST ?? '0.0.0.0',
  databaseUrl: env.DATABASE_URL ?? '',
  cookieSecure: env.COOKIE_SECURE === 'true',
  uploadDir: path.resolve(env.UPLOAD_DIR ?? path.join(root, 'uploads')),
  clientDir: path.join(root, 'dist', 'client'),
  migrationsDir: path.join(root, 'server', 'migrations'),
  telegramToken: env.TELEGRAM_BOT_TOKEN ?? '',
  telegramChatId: env.TELEGRAM_CHAT_ID ?? '',
  timezone: 'Asia/Phnom_Penh',
};
