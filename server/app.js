import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { statuses, validId, validateCategory, validateCredentials, validateTask } from '../public/validation.js';
import { endSession, getSessionUser, hashPassword, matchesPassword, startSession } from './auth.js';

const staticFiles = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
  ['/validation.js', ['validation.js', 'text/javascript; charset=utf-8']],
  ['/style.css', ['style.css', 'text/css; charset=utf-8']],
]);

class ApiError extends Error {
  constructor(status, code, message, fields) {
    super(message);
    this.status = status;
    this.code = code;
    this.fields = fields;
  }
}

function send(response, status, payload) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  response.end(payload === undefined ? undefined : JSON.stringify(payload));
}

function checked({ value, fields }) {
  if (Object.keys(fields).length) throw new ApiError(400, 'VALIDATION_ERROR', 'Проверьте поля формы.', fields);
  return value;
}

async function readJson(request) {
  if (request.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    throw new ApiError(415, 'CONTENT_TYPE', 'Отправьте данные в формате JSON.');
  }

  const chunks = [];
  let length = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    length += chunk.length;
    if (length > 16384) {
      request.resume();
      throw new ApiError(413, 'BODY_TOO_LARGE', 'Запрос слишком большой.');
    }
    chunks.push(chunk);
  }

  let value;
  try {
    value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new ApiError(400, 'INVALID_JSON', 'Не удалось прочитать данные запроса.');
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new ApiError(400, 'INVALID_JSON', 'В запросе ожидается объект JSON.');
  }
  return value;
}

function requireSameOrigin(request, secure) {
  const { origin, host, 'sec-fetch-site': fetchSite } = request.headers;
  const expected = `${secure ? 'https' : 'http'}://${host}`;
  if (fetchSite === 'cross-site' || fetchSite === 'same-site' || (origin && origin !== expected)) {
    throw new ApiError(403, 'ORIGIN_FORBIDDEN', 'Запрос с другого сайта отклонён.');
  }
}

const taskColumns = `
  tasks.id, tasks.title, tasks.description, tasks.status, tasks.category_id AS categoryId,
  tasks.due_date AS dueDate, tasks.created_at AS createdAt, tasks.updated_at AS updatedAt,
  categories.name AS categoryName, users.email AS ownerEmail
`;
const taskTables = `FROM tasks JOIN categories ON tasks.category_id = categories.id JOIN users ON tasks.user_id = users.id`;
const taskScope = '(? IS NULL OR tasks.user_id = ?)';

function visibleOwner(user) {
  return user.role === 'admin' ? null : user.id;
}

function getTask(db, user, id) {
  const owner = visibleOwner(user);
  const task = db.prepare(`SELECT ${taskColumns} ${taskTables} WHERE tasks.id = ? AND ${taskScope}`).get(id, owner, owner);
  if (!task) throw new ApiError(404, 'TASK_NOT_FOUND', 'Задача не найдена.');
  return task;
}

function readListOptions(params) {
  const q = (params.get('q') ?? '').trim().toLowerCase();
  const status = params.get('status') || null;
  const categoryId = params.get('categoryId') ? Number(params.get('categoryId')) : null;
  const page = Number(params.get('page') ?? 1);
  const perPage = Number(params.get('perPage') ?? 6);
  const fields = {};

  if (q.length > 100) fields.q = 'Введите не больше 100 символов для поиска.';
  if (status !== null && !Object.hasOwn(statuses, status)) fields.status = 'Укажите существующий статус.';
  if (categoryId !== null && !validId(categoryId)) fields.categoryId = 'Укажите корректную категорию.';
  if (!validId(page)) fields.page = 'Укажите номер страницы от 1.';
  if (!validId(perPage) || perPage > 50) fields.perPage = 'Укажите размер страницы от 1 до 50.';

  return checked({ value: { q, status, categoryId, page, perPage }, fields });
}

function listTasks(db, user, params) {
  const options = readListOptions(params);
  const { q, status, categoryId, perPage } = options;
  const owner = visibleOwner(user);
  const where = `WHERE ${taskScope}
    AND (? IS NULL OR tasks.status = ?) AND (? IS NULL OR tasks.category_id = ?)
    AND (instr(casefold(tasks.title), ?) > 0 OR instr(casefold(tasks.description), ?) > 0)`;
  const args = [owner, owner, status, status, categoryId, categoryId, q, q];
  const total = db.prepare(`SELECT count(*) AS total FROM tasks ${where}`).get(...args).total;
  const page = Math.min(options.page, Math.max(1, Math.ceil(total / perPage)));
  const data = db.prepare(`
    SELECT ${taskColumns} ${taskTables} ${where} ORDER BY tasks.id DESC LIMIT ? OFFSET ?
  `).all(...args, perPage, (page - 1) * perPage);
  const counts = { todo: 0, doing: 0, done: 0 };
  const rows = db.prepare(`SELECT status, count(*) AS total FROM tasks WHERE ${taskScope} GROUP BY status`).all(owner, owner);
  for (const row of rows) counts[row.status] = row.total;
  return { data, meta: { page, perPage, total, counts } };
}

function taskValues(db, input) {
  const task = checked(validateTask(input));
  if (!db.prepare('SELECT 1 FROM categories WHERE id = ?').get(task.categoryId)) {
    checked({ fields: { categoryId: 'Категория не найдена. Обновите список категорий.' } });
  }
  return [task.title, task.description, task.status, task.categoryId, task.dueDate];
}

function saveCategory(db, input, id) {
  const { name, nameKey } = checked(validateCategory(input));
  const duplicate = db.prepare('SELECT id FROM categories WHERE name_key = ?').get(nameKey);
  if (duplicate && duplicate.id !== id) {
    throw new ApiError(409, 'CATEGORY_EXISTS', 'Категория с таким названием уже есть.', { name: 'Введите другое название.' });
  }
  if (id === undefined) {
    const result = db.prepare('INSERT INTO categories (name, name_key) VALUES (?, ?)').run(name, nameKey);
    return { id: Number(result.lastInsertRowid), name };
  }
  const { changes } = db.prepare('UPDATE categories SET name = ?, name_key = ? WHERE id = ?').run(name, nameKey, id);
  if (!changes) throw new ApiError(404, 'CATEGORY_NOT_FOUND', 'Категория не найдена.');
  return { id, name };
}

function removeCategory(db, id) {
  if (db.prepare('SELECT 1 FROM tasks WHERE category_id = ? LIMIT 1').get(id)) {
    throw new ApiError(409, 'CATEGORY_IN_USE', 'К категории привязаны задачи. Сначала измените их категории.');
  }
  const { changes } = db.prepare('DELETE FROM categories WHERE id = ?').run(id);
  if (!changes) throw new ApiError(404, 'CATEGORY_NOT_FOUND', 'Категория не найдена.');
}

export function createApp(db, { secure = false } = {}) {
  const files = new Map([...staticFiles].map(([path, [file, type]]) => [path, {
    type, body: readFileSync(new URL(`../public/${file}`, import.meta.url)),
  }]));

  const routes = [
    ['GET', /^\/api\/health$/, null, ({ response }) => send(response, 200, { data: { status: 'ok' } })],
    ['POST', /^\/api\/auth\/register$/, null, async ({ request, response }) => {
      const { email, password } = checked(validateCredentials(await readJson(request)));
      if (db.prepare('SELECT 1 FROM users WHERE email = ?').get(email)) {
        throw new ApiError(409, 'EMAIL_EXISTS', 'Учётная запись с таким email уже существует.', { email: 'Этот email занят.' });
      }
      const hash = await hashPassword(password);
      const result = db.prepare('INSERT INTO users (email, password_hash) VALUES (?, ?) ON CONFLICT(email) DO NOTHING')
        .run(email, hash);
      if (!result.changes) {
        throw new ApiError(409, 'EMAIL_EXISTS', 'Учётная запись с таким email уже существует.', { email: 'Этот email занят.' });
      }
      const user = { id: Number(result.lastInsertRowid), email, role: 'user' };
      startSession(db, request, response, user.id, secure);
      send(response, 201, { data: user });
    }],
    ['POST', /^\/api\/auth\/login$/, null, async ({ request, response }) => {
      const { email, password } = checked(validateCredentials(await readJson(request)));
      const row = db.prepare('SELECT id, email, role, password_hash FROM users WHERE email = ?').get(email);
      if (!await matchesPassword(password, row?.password_hash)) {
        throw new ApiError(401, 'INVALID_CREDENTIALS', 'Неверный email или пароль.');
      }
      const user = { id: row.id, email: row.email, role: row.role };
      startSession(db, request, response, user.id, secure);
      send(response, 200, { data: user });
    }],
    ['GET', /^\/api\/auth\/me$/, 'user', ({ response, user }) => send(response, 200, { data: user })],
    ['POST', /^\/api\/auth\/logout$/, null, ({ request, response }) => {
      endSession(db, request, response, secure);
      send(response, 204);
    }],
    ['GET', /^\/api\/tasks$/, 'user', ({ response, user, url }) => {
      send(response, 200, listTasks(db, user, url.searchParams));
    }],
    ['GET', /^\/api\/tasks\/(\d+)$/, 'user', ({ response, user, id }) => {
      send(response, 200, { data: getTask(db, user, id) });
    }],
    ['POST', /^\/api\/tasks$/, 'user', async ({ request, response, user }) => {
      const values = taskValues(db, await readJson(request));
      const result = db.prepare(`
        INSERT INTO tasks (title, description, status, category_id, due_date, user_id) VALUES (?, ?, ?, ?, ?, ?)
      `).run(...values, user.id);
      send(response, 201, { data: getTask(db, user, Number(result.lastInsertRowid)) });
    }],
    ['PUT', /^\/api\/tasks\/(\d+)$/, 'user', async ({ request, response, user, id }) => {
      const input = await readJson(request);
      getTask(db, user, id);
      db.prepare(`
        UPDATE tasks SET title = ?, description = ?, status = ?, category_id = ?, due_date = ?, updated_at = CURRENT_TIMESTAMP
        WHERE id = ?
      `).run(...taskValues(db, input), id);
      send(response, 200, { data: getTask(db, user, id) });
    }],
    ['DELETE', /^\/api\/tasks\/(\d+)$/, 'user', ({ response, user, id }) => {
      getTask(db, user, id);
      db.prepare('DELETE FROM tasks WHERE id = ?').run(id);
      send(response, 204);
    }],
    ['GET', /^\/api\/categories$/, 'user', ({ response }) => {
      send(response, 200, { data: db.prepare('SELECT id, name FROM categories ORDER BY name_key').all() });
    }],
    ['POST', /^\/api\/categories$/, 'admin', async ({ request, response }) => {
      send(response, 201, { data: saveCategory(db, await readJson(request)) });
    }],
    ['PUT', /^\/api\/categories\/(\d+)$/, 'admin', async ({ request, response, id }) => {
      send(response, 200, { data: saveCategory(db, await readJson(request), id) });
    }],
    ['DELETE', /^\/api\/categories\/(\d+)$/, 'admin', ({ response, id }) => {
      removeCategory(db, id);
      send(response, 204);
    }],
  ];

  return createServer(async (request, response) => {
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Referrer-Policy', 'same-origin');
    response.setHeader('Content-Security-Policy', "default-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'");
    response.setHeader('Cache-Control', 'no-store');

    try {
      const url = new URL(request.url, 'http://localhost');
      const file = files.get(url.pathname);
      if (file && (request.method === 'GET' || request.method === 'HEAD')) {
        response.writeHead(200, { 'Content-Type': file.type });
        response.end(request.method === 'HEAD' ? undefined : file.body);
        return;
      }

      for (const [method, pattern, role, handler] of routes) {
        const match = pattern.exec(url.pathname);
        if (request.method !== method || !match) continue;
        if (method !== 'GET') requireSameOrigin(request, secure);
        const user = role ? getSessionUser(db, request) : null;
        if (role && !user) throw new ApiError(401, 'AUTH_REQUIRED', 'Войдите в учётную запись.');
        if (role === 'admin' && user.role !== 'admin') {
          throw new ApiError(403, 'FORBIDDEN', 'Действие доступно администратору.');
        }
        const id = match[1] === undefined ? undefined : Number(match[1]);
        if (id !== undefined && !validId(id)) throw new ApiError(404, 'NOT_FOUND', 'Запись не найдена.');
        await handler({ request, response, user, id, url });
        return;
      }
      throw new ApiError(404, 'NOT_FOUND', 'Страница или запрос не найдены.');
    } catch (error) {
      if (error instanceof ApiError) {
        send(response, error.status, { error: { code: error.code, message: error.message, fields: error.fields } });
      } else {
        console.error(error);
        send(response, 500, { error: { code: 'SERVER_ERROR', message: 'Не удалось выполнить запрос. Попробуйте ещё раз.' } });
      }
    }
  });
}
