import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { validateCredentials } from '../public/validation.js';

const derive = promisify(scrypt);
const scryptOptions = { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
const lifetimeSeconds = 7 * 24 * 60 * 60;
const cookieName = 'planer_session';
const placeholderSalt = randomBytes(16).toString('hex');
const placeholderHash = `${placeholderSalt}:${Buffer.alloc(64).toString('hex')}`;

export async function hashPassword(password) {
  const salt = randomBytes(16).toString('hex');
  const key = await derive(password, salt, 64, scryptOptions);
  return `${salt}:${key.toString('hex')}`;
}

export async function matchesPassword(password, hash) {
  const [salt, key] = (hash ?? placeholderHash).split(':');
  const candidate = await derive(password, salt, 64, scryptOptions);
  return timingSafeEqual(candidate, Buffer.from(key, 'hex')) && Boolean(hash);
}

export async function setupAdmin(db, input) {
  if (!input.email && !input.password) return;
  const { value, fields } = validateCredentials(input);
  if (Object.keys(fields).length) throw new Error('Проверьте ADMIN_EMAIL и ADMIN_PASSWORD.');

  const existing = db.prepare('SELECT id, role, password_hash FROM users WHERE email = ?').get(value.email);
  if (existing?.role === 'user') throw new Error('ADMIN_EMAIL уже занят обычным пользователем.');
  if (existing && await matchesPassword(value.password, existing.password_hash)) return;

  const hash = await hashPassword(value.password);
  db.exec('BEGIN IMMEDIATE');
  try {
    if (existing) {
      db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(hash, existing.id);
      db.prepare('DELETE FROM sessions WHERE user_id = ?').run(existing.id);
    } else {
      db.prepare("INSERT INTO users (email, password_hash, role) VALUES (?, ?, 'admin')").run(value.email, hash);
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

function sessionHash(token) {
  return createHash('sha256').update(token).digest('hex');
}

function requestToken(request) {
  const parts = (request.headers.cookie ?? '').split(';');
  const cookie = parts.map(part => part.trim()).find(part => part.startsWith(`${cookieName}=`));
  const value = cookie?.slice(cookieName.length + 1);
  return /^[\w-]{43}$/.test(value) ? value : null;
}

export function getSessionUser(db, request) {
  const token = requestToken(request);
  if (!token) return null;
  return db.prepare(`
    SELECT users.id, users.email, users.role FROM users
    JOIN sessions ON sessions.user_id = users.id
    WHERE sessions.token_hash = ? AND sessions.expires_at > ?
  `).get(sessionHash(token), Date.now());
}

export function startSession(db, request, response, userId, secure) {
  const token = randomBytes(32).toString('base64url');
  const now = Date.now();
  db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(now);
  db.prepare('INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)')
    .run(sessionHash(token), userId, now + lifetimeSeconds * 1000);
  clearSession(db, request);
  setCookie(response, token, lifetimeSeconds, secure);
}

export function endSession(db, request, response, secure) {
  clearSession(db, request);
  setCookie(response, '', 0, secure);
}

function clearSession(db, request) {
  const token = requestToken(request);
  if (token) db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(sessionHash(token));
}

function setCookie(response, token, age, secure) {
  const flags = secure ? '; Secure' : '';
  response.setHeader('Set-Cookie', `${cookieName}=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${age}${flags}`);
}
