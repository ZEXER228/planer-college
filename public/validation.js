export const statuses = {
  todo: 'К выполнению',
  doing: 'В работе',
  done: 'Готово',
};

export function normalizeText(value) {
  return typeof value === 'string' ? value.trim() : '';
}

export function validId(value) {
  return Number.isSafeInteger(value) && value > 0;
}

export function validateCredentials(input) {
  const email = normalizeText(input.email).toLowerCase();
  const password = input.password;
  const fields = {};

  if (email.length > 254 || !/^[^\s@]+@[a-z\d-]+(?:\.[a-z\d-]+)+$/i.test(email) || email.includes('\0')) {
    fields.email = 'Укажите корректный email.';
  }
  if (typeof password !== 'string' || password.length < 8 || password.length > 128) {
    fields.password = 'Введите пароль длиной от 8 до 128 символов.';
  }

  return { value: { email, password }, fields };
}

export function validateTask(input) {
  const title = normalizeText(input.title);
  const description = normalizeText(input.description);
  const { status, categoryId } = input;
  const dueDate = input.dueDate === '' || input.dueDate === undefined ? null : input.dueDate;
  const fields = {};

  if ([...title].length < 2 || title.length > 100 || title.includes('\0')) {
    fields.title = 'Введите название от 2 до 100 символов без недопустимых знаков.';
  }
  if (description.length > 500 || description.includes('\0') || (input.description !== undefined && typeof input.description !== 'string')) {
    fields.description = 'Введите текст длиной до 500 символов.';
  }
  if (typeof status !== 'string' || !Object.hasOwn(statuses, status)) fields.status = 'Выберите статус.';
  if (!validId(categoryId)) fields.categoryId = 'Выберите категорию.';
  if (dueDate !== null && !isDate(dueDate)) fields.dueDate = 'Укажите корректную дату.';

  return { value: { title, description, status, categoryId, dueDate }, fields };
}

export function validateCategory(input) {
  const name = normalizeText(input.name);
  const fields = {};
  if ([...name].length < 2 || name.length > 40 || name.includes('\0')) {
    fields.name = 'Введите название от 2 до 40 символов без недопустимых знаков.';
  }
  return { value: { name, nameKey: name.toLowerCase() }, fields };
}

function isDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value) || value.startsWith('0000')) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}
