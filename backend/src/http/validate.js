export class AppError extends Error {
  constructor(statusCode, code, message, details = undefined) {
    super(message);
    this.name = 'AppError';
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }
}

export function requireObject(value, field = 'body') {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new AppError(400, 'INVALID_INPUT', `${field} must be a JSON object`);
  }
  return value;
}

export function requireString(value, field, { minLen = 1, maxLen = 500 } = {}) {
  if (typeof value !== 'string') {
    throw new AppError(400, 'INVALID_INPUT', `${field} must be a string`);
  }
  const trimmed = value.trim();
  if (trimmed.length < minLen || trimmed.length > maxLen) {
    throw new AppError(400, 'INVALID_INPUT', `${field} length must be between ${minLen} and ${maxLen}`);
  }
  return trimmed;
}

export function optionalString(value, field, { maxLen = 500, fallback = null } = {}) {
  if (value === undefined || value === null || value === '') return fallback;
  if (typeof value !== 'string') {
    throw new AppError(400, 'INVALID_INPUT', `${field} must be a string`);
  }
  const trimmed = value.trim();
  if (trimmed.length > maxLen) {
    throw new AppError(400, 'INVALID_INPUT', `${field} must be at most ${maxLen} characters`);
  }
  return trimmed;
}

export function optionalNumber(value, field, { min = -Infinity, max = Infinity, fallback = undefined } = {}) {
  if (value === undefined || value === null || value === '') return fallback;
  const n = Number(value);
  if (!Number.isFinite(n)) {
    throw new AppError(400, 'INVALID_INPUT', `${field} must be a finite number`);
  }
  if (n < min || n > max) {
    throw new AppError(400, 'INVALID_RANGE', `${field} must be between ${min} and ${max}`);
  }
  return n;
}

export function requireNumber(value, field, { min = -Infinity, max = Infinity } = {}) {
  if (value === undefined || value === null || value === '') {
    throw new AppError(400, 'INVALID_INPUT', `${field} is required`);
  }
  const n = Number(value);
  if (!Number.isFinite(n)) {
    throw new AppError(400, 'INVALID_INPUT', `${field} must be a finite number`);
  }
  if (n < min || n > max) {
    throw new AppError(400, 'INVALID_RANGE', `${field} must be between ${min} and ${max}`);
  }
  return n;
}

export function requireEnum(value, field, allowed) {
  if (!allowed.includes(value)) {
    throw new AppError(400, 'INVALID_ENUM', `${field} must be one of: ${allowed.join(', ')}`);
  }
  return value;
}

export function optionalEnum(value, field, allowed, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  return requireEnum(value, field, allowed);
}

export function requireIsoTimestamp(value, field = 'timestamp') {
  if (typeof value !== 'string' || !value.trim()) {
    throw new AppError(400, 'INVALID_TIMESTAMP', `${field} must be an ISO-8601 string`);
  }
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) {
    throw new AppError(400, 'INVALID_TIMESTAMP', `${field} is not a valid date/time`);
  }
  return new Date(ms).toISOString();
}

export function parseSafeInt(value, fallback, { min = 1, max = 10000 } = {}) {
  if (value === undefined || value === null || value === '') return fallback;
  const n = Number.parseInt(String(value), 10);
  if (!Number.isInteger(n) || n < min || n > max) return fallback;
  return n;
}
