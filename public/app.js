import { statuses, validId, validateCategory, validateCredentials, validateTask } from './validation.js';

const byId = id => document.getElementById(id);
const authForm = byId('auth-form');
const editor = byId('editor');
const editorForm = byId('editor-form');
const confirmation = byId('confirmation');
const deleteForm = byId('delete-form');
const search = byId('search');
const statusFilter = byId('status-filter');
const categoryFilter = byId('category-filter');
const dateFormat = new Intl.DateTimeFormat('ru', { dateStyle: 'medium', timeZone: 'UTC' });

let user;
let mode = 'login';
let view;
let viewVersion = 0;
let tasksRequest;
let categories = [];
let meta;
let searchTimer;
let noticeTimer;
let editing;
let deleting;

async function api(path, { method = 'GET', body, signal } = {}) {
  let response;
  try {
    response = await fetch(`/api${path}`, {
      method,
      signal,
      headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch (error) {
    if (error.name === 'AbortError') throw error;
    throw new Error('Не удалось связаться с сервером. Проверьте подключение и повторите попытку.');
  }

  if (response.status === 204) return null;
  const result = await response.json().catch(() => null);
  if (!response.ok || !result) {
    const error = new Error(result?.error?.message ?? 'Сервер вернул неизвестный ответ.');
    error.status = response.status;
    error.fields = result?.error?.fields;
    throw error;
  }
  return result;
}

function showNotice(message) {
  clearTimeout(noticeTimer);
  const notice = byId('notice');
  notice.hidden = false;
  notice.textContent = message;
  noticeTimer = setTimeout(() => { notice.hidden = true; }, 4500);
}

function clearErrors(form) {
  for (const field of form.querySelectorAll('[data-error], .form-error')) {
    field.hidden = true;
    field.textContent = '';
  }
  for (const input of form.querySelectorAll('[aria-invalid]')) input.removeAttribute('aria-invalid');
}

function showErrors(form, message, fields = {}) {
  clearErrors(form);
  const summary = form.querySelector('.form-error');
  summary.hidden = !message;
  summary.textContent = message ?? '';
  let first;
  for (const node of form.querySelectorAll('[data-error]')) {
    const name = node.dataset.error;
    if (!Object.hasOwn(fields, name)) continue;
    const input = form.elements.namedItem(name);
    node.textContent = fields[name];
    node.hidden = false;
    input.setAttribute('aria-invalid', 'true');
    first ??= input;
  }
  first?.focus();
}

function busy(form, button, label) {
  const original = button.textContent;
  const others = [...form.querySelectorAll('button:not(:disabled)')];
  for (const control of others) control.disabled = true;
  button.textContent = label;
  form.setAttribute('aria-busy', 'true');
  return () => {
    for (const control of others) control.disabled = false;
    button.textContent = original;
    form.removeAttribute('aria-busy');
  };
}

function setAuthMode(nextMode) {
  mode = nextMode;
  const register = mode === 'register';
  byId('auth-title').textContent = register ? 'Регистрация' : 'Вход';
  byId('auth-caption').textContent = register ? 'Создайте аккаунт, чтобы добавить первую задачу.' : 'Войдите, чтобы открыть свой список задач.';
  byId('auth-question').textContent = register ? 'Уже есть аккаунт?' : 'Нет аккаунта?';
  byId('auth-toggle').textContent = register ? 'Войти' : 'Зарегистрироваться';
  byId('auth-submit').textContent = register ? 'Создать аккаунт' : 'Войти';
  byId('password').autocomplete = register ? 'new-password' : 'current-password';
  byId('password').value = '';
  clearErrors(authForm);
}

function showAuth() {
  user = undefined;
  viewVersion += 1;
  tasksRequest?.abort();
  clearTimeout(searchTimer);
  if (editor.open) editor.close();
  if (confirmation.open) confirmation.close();
  authForm.reset();
  setAuthMode('login');
  byId('workspace').hidden = true;
  byId('startup').hidden = true;
  byId('auth-view').hidden = false;
}

function showWorkspace(account) {
  user = account;
  const admin = user.role === 'admin';
  byId('account-email').textContent = user.email;
  byId('account-email').title = user.email;
  byId('account-avatar').textContent = Array.from(user.email)[0].toUpperCase();
  byId('account-role').textContent = admin ? 'Администратор' : 'Пользователь';
  byId('categories-link').hidden = !admin;
  byId('task-heading').textContent = admin ? 'Все задачи' : 'Мои задачи';
  byId('task-subtitle').textContent = admin ? 'Здесь собраны задачи всех пользователей.' : 'Планируйте дела и следите за сроками.';
  byId('auth-view').hidden = true;
  byId('startup').hidden = true;
  byId('workspace').hidden = false;
  void openView();
}

async function initialize() {
  byId('startup-message').textContent = 'Проверяем сессию…';
  byId('startup-retry').hidden = true;
  try {
    const { data } = await api('/auth/me');
    showWorkspace(data);
  } catch (error) {
    if (error.status === 401) showAuth();
    else {
      byId('startup-message').textContent = error.message;
      byId('startup-retry').hidden = false;
    }
  }
}

function expired(error) {
  if (error.status !== 401) return false;
  showAuth();
  showNotice('Сессия завершилась. Войдите снова.');
  return true;
}

function statusMessage(node, message, retry) {
  node.textContent = message;
  if (retry) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'button quiet';
    button.textContent = 'Повторить';
    button.addEventListener('click', retry);
    node.append(button);
  }
}

function optionsFor(select, emptyLabel) {
  select.replaceChildren(new Option(emptyLabel, ''));
  for (const category of categories) select.add(new Option(category.name, category.id));
}

function syncFilters(params) {
  search.value = (params.get('q') ?? '').slice(0, 100);
  statusFilter.value = params.get('status') ?? '';
  categoryFilter.value = params.get('categoryId') ?? '';
  updateFilterButtons();
}

function updateFilterButtons() {
  byId('reset-filters').hidden = !search.value && !statusFilter.value && !categoryFilter.value;
  for (const button of document.querySelectorAll('.summary-card')) {
    button.setAttribute('aria-pressed', String(statusFilter.value === button.dataset.status));
  }
}

function listParams(page) {
  const values = { q: search.value.trim(), status: statusFilter.value, categoryId: categoryFilter.value };
  const params = new URLSearchParams(Object.entries(values).filter(([, value]) => value));
  if (validId(page) && page > 1) params.set('page', page);
  return params;
}

function updateUrl(params, replace) {
  const url = params.size ? `/?${params}` : '/';
  if (location.pathname + location.search !== url) history[replace ? 'replaceState' : 'pushState'](null, '', url);
}

async function openView() {
  if (!user) return;
  clearTimeout(searchTimer);
  tasksRequest?.abort();
  const version = ++viewVersion;
  const params = new URLSearchParams(location.search);
  const showCategories = user.role === 'admin' && params.get('view') === 'categories';
  view = showCategories ? 'categories' : 'tasks';
  byId('section-name').textContent = showCategories ? 'Категории' : 'Задачи';
  byId('tasks-view').hidden = showCategories;
  byId('categories-view').hidden = !showCategories;
  byId('tasks-link').setAttribute('aria-current', showCategories ? 'false' : 'page');
  byId('categories-link').setAttribute('aria-current', showCategories ? 'page' : 'false');
  const stateNode = byId(showCategories ? 'category-state' : 'task-state');
  if (showCategories) byId('category-list').replaceChildren();
  else {
    for (const status of Object.keys(statuses)) byId(`count-${status}`).textContent = '—';
    byId('result-count').textContent = '';
    byId('task-list').replaceChildren();
    byId('pagination').hidden = true;
    byId('add-task').disabled = true;
    byId('task-list').setAttribute('aria-busy', 'true');
  }
  statusMessage(stateNode, 'Загрузка…');

  try {
    const { data } = await api('/categories');
    if (version !== viewVersion) return;
    categories = data;
    statusMessage(stateNode, '');
    if (showCategories) renderCategories();
    else {
      byId('add-task').disabled = false;
      optionsFor(categoryFilter, 'Все категории');
      syncFilters(params);
      await applyFilters(Number(params.get('page') ?? 1), true);
    }
  } catch (error) {
    if (version !== viewVersion || expired(error)) return;
    byId('task-list').removeAttribute('aria-busy');
    statusMessage(stateNode, error.message, openView);
  }
}

async function applyFilters(page = 1, replace = false) {
  if (!user || view !== 'tasks') return;
  clearTimeout(searchTimer);
  updateFilterButtons();
  const params = listParams(page);
  updateUrl(params, replace);
  tasksRequest?.abort();
  const request = new AbortController();
  tasksRequest = request;
  const list = byId('task-list');
  const stateNode = byId('task-state');
  byId('result-count').textContent = '';
  byId('pagination').hidden = true;
  list.replaceChildren();
  list.setAttribute('aria-busy', 'true');
  statusMessage(stateNode, 'Загрузка задач…');

  try {
    const result = await api(`/tasks?${params}`, { signal: request.signal });
    if (request.signal.aborted) return;
    meta = result.meta;
    updateUrl(listParams(meta.page), true);
    for (const status of Object.keys(statuses)) byId(`count-${status}`).textContent = meta.counts[status];
    byId('result-count').textContent = `Найдено: ${meta.total}`;
    const emptyMessage = params.has('q') || params.has('status') || params.has('categoryId')
      ? 'По заданным фильтрам ничего не найдено.' : 'Задач пока нет. Добавьте первую задачу.';
    statusMessage(stateNode, result.data.length ? '' : emptyMessage);
    list.replaceChildren(...result.data.map(renderTask));
    const pages = Math.ceil(meta.total / meta.perPage);
    byId('pagination').hidden = pages <= 1;
    byId('page-number').textContent = `${meta.page} / ${pages}`;
    byId('previous-page').disabled = meta.page <= 1;
    byId('next-page').disabled = meta.page >= pages;
  } catch (error) {
    if (request.signal.aborted || expired(error)) return;
    statusMessage(stateNode, error.message, () => applyFilters(page, true));
  } finally {
    if (tasksRequest === request) list.removeAttribute('aria-busy');
  }
}

function renderTask(task) {
  const card = byId('task-template').content.firstElementChild.cloneNode(true);
  const badge = card.querySelector('.task-status');
  badge.classList.add(task.status);
  badge.textContent = statuses[task.status];
  card.querySelector('.card-category').textContent = task.categoryName;
  card.querySelector('h3').textContent = task.title;
  const description = card.querySelector('.card-description');
  description.textContent = task.description;
  description.hidden = !task.description;
  const owner = card.querySelector('.card-owner');
  owner.hidden = user.role !== 'admin';
  owner.textContent = task.ownerEmail;
  card.querySelector('.card-date').textContent = task.dueDate
    ? `До ${dateFormat.format(new Date(`${task.dueDate}T00:00:00Z`))}` : 'Без срока';
  card.querySelector('.task-edit').addEventListener('click', () => openEditor('tasks', task));
  card.querySelector('.card-delete').addEventListener('click', () => confirmDelete('tasks', task));
  return card;
}

function renderCategories() {
  if (!categories.length) statusMessage(byId('category-state'), 'Категорий пока нет. Добавьте первую категорию.');
  const items = categories.map(category => {
    const item = document.createElement('li');
    item.className = 'category-row';
    const name = document.createElement('span');
    name.className = 'category-name';
    name.textContent = category.name;
    const edit = document.createElement('button');
    edit.type = 'button';
    edit.className = 'text-button';
    edit.textContent = 'Изменить';
    edit.addEventListener('click', () => openEditor('categories', category));
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'card-delete';
    remove.textContent = '×';
    remove.setAttribute('aria-label', `Удалить категорию «${category.name}»`);
    remove.addEventListener('click', () => confirmDelete('categories', category));
    item.append(name, edit, remove);
    return item;
  });
  byId('category-list').replaceChildren(...items);
}

function openEditor(collection, item) {
  editing = { collection, item };
  const task = collection === 'tasks';
  editorForm.reset();
  clearErrors(editorForm);
  byId('task-fields').hidden = !task;
  byId('category-fields').hidden = task;
  byId('editor-title').textContent = task
    ? (item ? 'Редактирование задачи' : 'Новая задача')
    : (item ? 'Редактирование категории' : 'Новая категория');
  if (task) {
    optionsFor(byId('task-category'), 'Выберите категорию');
    if (item) {
      byId('task-title').value = item.title;
      byId('task-description').value = item.description;
      byId('task-status').value = item.status;
      byId('task-category').value = item.categoryId;
      byId('task-due').value = item.dueDate ?? '';
    } else if (!categories.length) {
      showErrors(editorForm, 'Для создания задачи нужна категория. Обратитесь к администратору.');
    }
  } else {
    byId('category-name').value = item?.name ?? '';
  }
  editor.showModal();
  byId(task ? 'task-title' : 'category-name').focus();
}

function confirmDelete(collection, item) {
  deleting = { collection, item };
  const task = collection === 'tasks';
  clearErrors(deleteForm);
  byId('confirmation-title').textContent = task ? 'Удалить задачу?' : 'Удалить категорию?';
  byId('confirmation-text').textContent = `«${task ? item.title : item.name}» будет удалена.`;
  confirmation.showModal();
}

byId('startup-retry').addEventListener('click', initialize);
byId('auth-toggle').addEventListener('click', () => setAuthMode(mode === 'login' ? 'register' : 'login'));
authForm.addEventListener('submit', async event => {
  event.preventDefault();
  if (authForm.hasAttribute('aria-busy')) return;
  const { value, fields } = validateCredentials(Object.fromEntries(new FormData(authForm)));
  if (Object.keys(fields).length) return showErrors(authForm, 'Проверьте поля формы.', fields);
  clearErrors(authForm);
  const toggle = byId('auth-toggle');
  toggle.disabled = true;
  const done = busy(authForm, byId('auth-submit'), 'Проверяем…');
  try {
    const { data } = await api(`/auth/${mode}`, { method: 'POST', body: value });
    showWorkspace(data);
    authForm.reset();
  } catch (error) {
    showErrors(authForm, error.message, error.fields);
  } finally {
    done();
    toggle.disabled = false;
  }
});

byId('logout').addEventListener('click', async event => {
  const button = event.currentTarget;
  button.disabled = true;
  try {
    await api('/auth/logout', { method: 'POST' });
    updateUrl(new URLSearchParams(), true);
    showAuth();
  } catch (error) {
    showNotice(error.message);
  } finally {
    button.disabled = false;
  }
});

for (const link of [byId('tasks-link'), byId('categories-link')]) {
  link.addEventListener('click', event => {
    if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    updateUrl(new URL(link.href).searchParams, false);
    void openView();
  });
}
window.addEventListener('popstate', openView);
byId('filters').addEventListener('submit', event => {
  event.preventDefault();
  void applyFilters(1, true);
});
search.addEventListener('input', () => {
  clearTimeout(searchTimer);
  tasksRequest?.abort();
  searchTimer = setTimeout(() => applyFilters(1, true), 230);
});
for (const select of [statusFilter, categoryFilter]) select.addEventListener('change', () => applyFilters());
for (const button of document.querySelectorAll('.summary-card')) {
  button.addEventListener('click', () => {
    const status = button.dataset.status;
    statusFilter.value = statusFilter.value === status ? '' : status;
    void applyFilters();
  });
}
byId('reset-filters').addEventListener('click', () => {
  syncFilters(new URLSearchParams());
  void applyFilters();
});
byId('previous-page').addEventListener('click', () => applyFilters(meta.page - 1));
byId('next-page').addEventListener('click', () => applyFilters(meta.page + 1));
byId('add-task').addEventListener('click', () => openEditor('tasks'));
byId('add-category').addEventListener('click', () => openEditor('categories'));

for (const dialog of [editor, confirmation]) {
  for (const button of dialog.querySelectorAll('[data-close]')) {
    button.addEventListener('click', () => {
      if (!dialog.querySelector('[aria-busy]')) dialog.close();
    });
  }
  dialog.addEventListener('cancel', event => {
    if (dialog.querySelector('[aria-busy]')) event.preventDefault();
  });
}

editorForm.addEventListener('submit', async event => {
  event.preventDefault();
  if (editorForm.hasAttribute('aria-busy')) return;
  const { collection, item } = editing;
  const input = Object.fromEntries(new FormData(editorForm));
  input.categoryId = Number(input.categoryId);
  const { value, fields } = collection === 'tasks' ? validateTask(input) : validateCategory(input);
  if (Object.keys(fields).length) return showErrors(editorForm, 'Проверьте поля формы.', fields);
  clearErrors(editorForm);
  const done = busy(editorForm, editorForm.querySelector('[type=submit]'), 'Сохраняем…');
  try {
    await api(`/${collection}${item ? `/${item.id}` : ''}`, { method: item ? 'PUT' : 'POST', body: value });
    editor.close();
    showNotice('Изменения сохранены.');
    if (collection === 'tasks') void applyFilters(item ? (meta?.page ?? 1) : 1, true);
    else void openView();
  } catch (error) {
    if (!expired(error)) showErrors(editorForm, error.message, error.fields);
  } finally {
    done();
  }
});

deleteForm.addEventListener('submit', async event => {
  event.preventDefault();
  if (deleteForm.hasAttribute('aria-busy')) return;
  const { collection, item } = deleting;
  clearErrors(deleteForm);
  const done = busy(deleteForm, deleteForm.querySelector('[type=submit]'), 'Удаляем…');
  try {
    await api(`/${collection}/${item.id}`, { method: 'DELETE' });
    confirmation.close();
    showNotice(collection === 'tasks' ? 'Задача удалена.' : 'Категория удалена.');
    if (collection === 'tasks') void applyFilters(meta?.page ?? 1, true);
    else void openView();
  } catch (error) {
    if (!expired(error)) showErrors(deleteForm, error.message, error.fields);
  } finally {
    done();
  }
});

void initialize();
