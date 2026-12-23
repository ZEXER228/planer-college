import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { createApp } from '../server/app.js';
import { setupAdmin } from '../server/auth.js';
import { openDatabase } from '../server/db.js';

const db = openDatabase(':memory:');
const admin = { email: 'admin@example.test', password: newPassword() };
let server;
let base;
let adminCookie;

function newPassword() {
  return randomBytes(18).toString('base64url');
}

before(async () => {
  await setupAdmin(db, admin);
  server = createApp(db);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  base = `http://127.0.0.1:${server.address().port}/api`;
  adminCookie = (await request('/auth/login', { method: 'POST', body: admin, status: 200 })).cookie;
});

after(async () => {
  if (server?.listening) await new Promise(resolve => server.close(resolve));
  db.close();
});

async function request(path, { method = 'GET', body, cookie, status = 200 } = {}) {
  const headers = {};
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (cookie) headers.Cookie = cookie;
  const response = await fetch(`${base}${path}`, { method, headers, body: JSON.stringify(body) });
  const payload = response.status === 204 ? null : await response.json();
  assert.equal(response.status, status, JSON.stringify(payload));
  const setCookie = response.headers.get('set-cookie');
  return { payload, setCookie, cookie: setCookie?.split(';')[0] };
}

async function register(email = `${randomUUID()}@example.test`) {
  const credentials = { email, password: newPassword() };
  const result = await request('/auth/register', { method: 'POST', body: credentials, status: 201 });
  return { ...result, credentials };
}

function task(overrides = {}) {
  return { title: 'Проверить отчёт', description: 'Подготовка к сдаче практики', status: 'todo', categoryId: 1, dueDate: '2027-01-20', ...overrides };
}

async function createTask(cookie, values = task()) {
  const { payload } = await request('/tasks', { method: 'POST', cookie, body: values, status: 201 });
  return payload.data;
}

test('FR-01 / FR-15: проверка email и пароля, повторный email отклоняется', async () => {
  const invalid = await request('/auth/register', { method: 'POST', body: { email: 'invalid' }, status: 400 });
  assert.deepEqual(Object.keys(invalid.payload.error.fields).sort(), ['email', 'password']);
  const { credentials, payload } = await register('Student@example.test');
  assert.equal(payload.data.role, 'user');
  assert.equal(payload.data.email, 'student@example.test');
  assert.ok(!Object.hasOwn(payload.data, 'password_hash'));
  const duplicate = await request('/auth/register', { method: 'POST', body: credentials, status: 409 });
  assert.equal(duplicate.payload.error.code, 'EMAIL_EXISTS');
  const row = db.prepare('SELECT password_hash FROM users WHERE email = ?').get(payload.data.email);
  assert.notEqual(row.password_hash, credentials.password);
});

test('FR-02: вход, действующая сессия и её аннулирование после выхода', async () => {
  const registered = await register();
  await request('/auth/login', {
    method: 'POST', body: { ...registered.credentials, password: newPassword() }, status: 401,
  });
  const login = await request('/auth/login', { method: 'POST', body: registered.credentials });
  assert.match(login.setCookie, /HttpOnly; SameSite=Strict; Max-Age=604800/);
  const me = await request('/auth/me', { cookie: login.cookie });
  assert.equal(me.payload.data.email, registered.credentials.email);
  const logout = await request('/auth/logout', { method: 'POST', cookie: login.cookie, status: 204 });
  assert.match(logout.setCookie, /Max-Age=0/);
  await request('/auth/me', { cookie: login.cookie, status: 401 });
  await request('/tasks', { status: 401 });
});

test('FR-03 / FR-11: администратор управляет категориями, пользователь получает 403', async () => {
  const { cookie } = await register();
  await request('/categories', { method: 'POST', cookie, body: { name: 'Проекты' }, status: 403 });
  const created = await request('/categories', { method: 'POST', cookie: adminCookie, body: { name: 'Проекты' }, status: 201 });
  const path = `/categories/${created.payload.data.id}`;
  const updated = await request(path, { method: 'PUT', cookie: adminCookie, body: { name: 'Проектная работа' } });
  assert.equal(updated.payload.data.name, 'Проектная работа');
  await request('/categories', { method: 'POST', cookie: adminCookie, body: { name: 'ПРОЕКТНАЯ РАБОТА' }, status: 409 });
  await request(path, { method: 'DELETE', cookie, status: 403 });
  await request(path, { method: 'DELETE', cookie: adminCookie, status: 204 });
  const result = await request('/categories', { cookie });
  assert.ok(!result.payload.data.some(category => category.id === created.payload.data.id));
});

test('FR-06 / FR-07: создание, просмотр, изменение и удаление задачи', async () => {
  const { cookie } = await register();
  const created = await createTask(cookie);
  const path = `/tasks/${created.id}`;
  const found = await request(path, { cookie });
  assert.equal(found.payload.data.title, task().title);
  const updated = await request(path, { method: 'PUT', cookie, body: task({ status: 'done', dueDate: null }) });
  assert.equal(updated.payload.data.status, 'done');
  assert.equal(updated.payload.data.dueDate, null);
  await request(path, { method: 'DELETE', cookie, status: 204 });
  await request(path, { cookie, status: 404 });
});

test('FR-05 / FR-08: поиск по кириллице, два фильтра и пагинация', async () => {
  const { cookie } = await register();
  for (let index = 1; index <= 6; index += 1) {
    await createTask(cookie, task({ title: `Этап ${index}`, status: 'doing' }));
  }
  await createTask(cookie, task({ title: 'Отчёт вне категории', status: 'doing', categoryId: 2 }));
  const first = await request('/tasks', { cookie });
  const second = await request('/tasks?page=2', { cookie });
  assert.equal(first.payload.data.length, 6);
  assert.equal(second.payload.data.length, 1);
  assert.equal(second.payload.meta.total, 7);
  assert.equal(second.payload.meta.page, 2);
  const params = new URLSearchParams({ q: 'ПРАКТИКИ', status: 'doing', categoryId: 1, page: 2, perPage: 2 });
  const filtered = await request(`/tasks?${params}`, { cookie });
  assert.deepEqual(filtered.payload.data.map(entry => entry.title), ['Этап 4', 'Этап 3']);
  assert.equal(filtered.payload.meta.total, 6);
  assert.equal(filtered.payload.meta.counts.doing, 7);
  await request('/tasks?perPage=51', { cookie, status: 400 });
});

test('FR-09 / FR-15: корректность категории, даты и связи задач', async () => {
  const { cookie } = await register();
  const invalid = await request('/tasks', { method: 'POST', cookie, body: task({ dueDate: '2027-02-30' }), status: 400 });
  assert.ok(invalid.payload.error.fields.dueDate);
  const missing = await request('/tasks', { method: 'POST', cookie, body: task({ categoryId: 90000 }), status: 400 });
  assert.ok(missing.payload.error.fields.categoryId);
  const created = await createTask(cookie);
  const conflict = await request(`/categories/${created.categoryId}`, { method: 'DELETE', cookie: adminCookie, status: 409 });
  assert.equal(conflict.payload.error.code, 'CATEGORY_IN_USE');
  const result = await request(`/tasks/${created.id}`, { cookie });
  assert.equal(result.payload.data.categoryName, 'Учёба');
});

test('FR-12: изоляция чужих задач и доступ администратора', async () => {
  const first = await register();
  const second = await register();
  const created = await createTask(first.cookie);
  const another = await createTask(second.cookie, task({ title: 'Вторая задача' }));
  const onlyOwn = await request('/tasks', { cookie: second.cookie });
  assert.deepEqual(onlyOwn.payload.data.map(entry => entry.id), [another.id]);
  const path = `/tasks/${created.id}`;
  await request(path, { cookie: second.cookie, status: 404 });
  await request(path, { method: 'PUT', cookie: second.cookie, body: task(), status: 404 });
  await request(path, { method: 'DELETE', cookie: second.cookie, status: 404 });
  const all = await request('/tasks?perPage=50', { cookie: adminCookie });
  assert.ok(all.payload.data.some(entry => entry.id === created.id && entry.ownerEmail === first.credentials.email));
  const edited = await request(path, { method: 'PUT', cookie: adminCookie, body: task({ status: 'doing' }) });
  assert.equal(edited.payload.data.status, 'doing');
  assert.equal(edited.payload.data.ownerEmail, first.credentials.email);
  await request(path, { method: 'DELETE', cookie: adminCookie, status: 204 });
});
