import { createApp } from './app.js';
import { setupAdmin } from './auth.js';
import { openDatabase } from './db.js';

const host = process.env.HOST || '127.0.0.1';
const port = Number(process.env.PORT ?? 3000);
const secure = process.env.COOKIE_SECURE === 'true';
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('PORT должен быть числом от 1 до 65535.');

const db = openDatabase(process.env.DB_PATH || './data/planer.sqlite');
await setupAdmin(db, { email: process.env.ADMIN_EMAIL, password: process.env.ADMIN_PASSWORD });
const server = createApp(db, { secure });

server.listen(port, host, () => {
  console.log(`Планер запущен на ${secure ? 'https' : 'http'}://${host}:${port}`);
});

function shutdown() {
  server.close(() => db.close());
}

process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);
