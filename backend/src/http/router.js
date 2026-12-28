import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { AppError } from './validate.js';

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
};

const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'Permissions-Policy': 'geolocation=(), microphone=(), camera=()',
  'Content-Security-Policy':
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; font-src 'self'; manifest-src 'self'; worker-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'",
};

export function createRateLimiter(maxPerMin = 60) {
  const buckets = new Map();
  const windowMs = 60_000;

  return {
    check(key) {
      const now = Date.now();
      const entry = buckets.get(key);
      if (!entry || now - entry.start >= windowMs) {
        buckets.set(key, { start: now, count: 1 });
        // Opportunistic cleanup so the map stays bounded
        if (buckets.size > 5000) {
          for (const [k, v] of buckets) {
            if (now - v.start >= windowMs) buckets.delete(k);
          }
        }
        return true;
      }
      if (entry.count >= maxPerMin) return false;
      entry.count += 1;
      return true;
    },
    reset() {
      buckets.clear();
    },
  };
}

function compileRoute(pattern) {
  const keys = [];
  const escaped = pattern.replace(/([.+*?=^!:${}()[\]|/\\])/g, '\\$1');
  const regexStr = escaped.replace(/\\:([a-zA-Z0-9_]+)/g, (_m, key) => {
    keys.push(key);
    return '([^/]+)';
  });
  return { regex: new RegExp(`^${regexStr}$`), keys };
}

export async function readBody(req, maxBytes = 2 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;
    req.on('data', (chunk) => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBytes) {
        settled = true;
        chunks.length = 0;
        req.resume(); // Drain incoming stream so client receives HTTP 413 instead of TCP ECONNRESET
        reject(new AppError(413, 'PAYLOAD_TOO_LARGE', `Request body exceeds ${maxBytes} bytes`));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks).toString('utf8'));
    });
    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

export function applySecurityHeaders(res) {
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) {
    res.setHeader(k, v);
  }
}

export function applyCors(req, res, allowedOrigins) {
  const origin = req.headers.origin;
  if (!origin) return;
  if (allowedOrigins.includes(origin) || allowedOrigins.includes('*')) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PATCH,PUT,DELETE,OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type,X-Request-Id');
  }
}

export function sendJson(res, statusCode, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(body);
}

export function sendText(res, statusCode, text, contentType = 'text/plain; charset=utf-8', extraHeaders = {}) {
  res.writeHead(statusCode, {
    'Content-Type': contentType,
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(text);
}

export function serveStatic(frontendDir, urlPath, res) {
  const safePath = urlPath === '/' ? 'index.html' : urlPath.replace(/^\/+/, '');
  const resolvedRoot = path.resolve(frontendDir);
  const candidate = path.resolve(resolvedRoot, safePath);

  // Strict path traversal guard
  if (!candidate.startsWith(resolvedRoot + path.sep) && candidate !== resolvedRoot) {
    sendJson(res, 403, { error: { code: 'FORBIDDEN', message: 'Access denied' } });
    return true;
  }

  if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
    const ext = path.extname(candidate).toLowerCase();
    const base = path.basename(candidate).toLowerCase();
    const mime = MIME_TYPES[ext] || 'application/octet-stream';
    const data = fs.readFileSync(candidate);
    const headers = { 'Content-Type': mime };
    if (base === 'sw.js') {
      headers['Cache-Control'] = 'no-cache, no-store, must-revalidate';
      headers['Service-Worker-Allowed'] = '/';
    } else if (ext === '.html' || ext === '.webmanifest') {
      headers['Cache-Control'] = 'no-cache';
    } else {
      headers['Cache-Control'] = 'public, max-age=300';
    }
    res.writeHead(200, headers);
    res.end(data);
    return true;
  }

  // SPA fallback only for extension-less browser navigation paths
  if (!path.extname(safePath) && !urlPath.startsWith('/api/')) {
    const indexFile = path.join(resolvedRoot, 'index.html');
    if (fs.existsSync(indexFile)) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
      res.end(fs.readFileSync(indexFile));
      return true;
    }
  }
  return false;
}

export function createRouter({ config, logger, rateLimiter }) {
  const routes = [];

  function add(method, pattern, handler, options = {}) {
    const compiled = compileRoute(pattern);
    routes.push({ method: method.toUpperCase(), pattern, handler, options, ...compiled });
  }

  async function handle(req, res) {
    const rawReqId = req.headers['x-request-id'];
    const requestId = typeof rawReqId === 'string' && /^[A-Za-z0-9._-]{1,64}$/.test(rawReqId)
      ? rawReqId
      : crypto.randomUUID().slice(0, 8);
    res.setHeader('X-Request-Id', requestId);
    applySecurityHeaders(res);
    applyCors(req, res, config.corsOrigins);

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    const start = Date.now();
    const baseUrl = `http://${req.headers.host || 'localhost'}`;
    let parsedUrl;
    try {
      parsedUrl = new URL(req.url || '/', baseUrl);
    } catch {
      sendJson(res, 400, { error: { code: 'INVALID_URL', message: 'Malformed request URL' } });
      return;
    }

    let pathname;
    try {
      pathname = decodeURIComponent(parsedUrl.pathname);
    } catch {
      sendJson(res, 400, { error: { code: 'INVALID_URL', message: 'Malformed URL encoding' } });
      return;
    }

    try {
      let matched = null;
      let params = {};
      for (const route of routes) {
        if (route.method !== req.method) continue;
        const m = pathname.match(route.regex);
        if (!m) continue;
        matched = route;
        params = {};
        try {
          route.keys.forEach((key, idx) => {
            params[key] = decodeURIComponent(m[idx + 1]);
          });
        } catch {
          throw new AppError(400, 'INVALID_URL', 'Malformed path parameter encoding');
        }
        break;
      }

      if (!matched) {
        if (req.method === 'GET' && !pathname.startsWith('/api/')) {
          if (serveStatic(config.frontendDir, pathname, res)) return;
        }
        throw new AppError(404, 'NOT_FOUND', `Route not found: ${req.method} ${pathname}`);
      }

      if (matched.options.rateLimit) {
        const rawXff = config.trustProxy ? req.headers['x-forwarded-for'] : null;
        const ip = (typeof rawXff === 'string' && rawXff.trim())
          ? rawXff.split(',')[0].trim()
          : (req.socket?.remoteAddress || 'unknown');
        if (!rateLimiter.check(`${ip}:${matched.pattern}`)) {
          throw new AppError(429, 'RATE_LIMITED', 'Too many requests. Please wait a minute and retry.');
        }
      }

      let rawBody = '';
      let body = null;
      if (['POST', 'PUT', 'PATCH'].includes(req.method)) {
        rawBody = await readBody(req, matched.options.maxBodyBytes || 2 * 1024 * 1024);
        const contentType = String(req.headers['content-type'] || '').toLowerCase();
        if (rawBody.length > 0 && contentType.includes('application/json')) {
          try {
            body = JSON.parse(rawBody);
          } catch {
            throw new AppError(400, 'INVALID_JSON', 'Request body is not valid JSON');
          }
        } else if (rawBody.length > 0 && !contentType.includes('text/csv') && !contentType.includes('text/plain')) {
          // Accept raw JSON even when header omits charset or content-type in legacy clients
          try {
            body = JSON.parse(rawBody);
          } catch {
            body = null;
          }
        }
      }

      const ctx = {
        req,
        res,
        requestId,
        params,
        query: Object.fromEntries(parsedUrl.searchParams.entries()),
        body,
        rawBody,
        sendJson: (code, data, headers) => sendJson(res, code, data, headers),
        sendText: (code, text, ct, headers) => sendText(res, code, text, ct, headers),
      };

      await matched.handler(ctx);
      logger.debug('http_request', {
        requestId,
        method: req.method,
        path: pathname,
        status: res.statusCode,
        ms: Date.now() - start,
      });
    } catch (err) {
      const status = err instanceof AppError ? err.statusCode : 500;
      const code = err instanceof AppError ? err.code : 'INTERNAL_ERROR';
      const message = err instanceof AppError ? err.message : 'An unexpected server error occurred';
      if (status >= 500) {
        logger.error('http_error', { requestId, method: req.method, path: pathname, err: err.message, stack: err.stack });
      } else {
        logger.warn('http_client_error', { requestId, method: req.method, path: pathname, status, code, msg: err.message });
      }
      if (!res.headersSent) {
        sendJson(res, status, {
          error: {
            code,
            message,
            requestId,
            ...(err instanceof AppError && err.details ? { details: err.details } : {}),
          },
        });
      }
    }
  }

  return {
    get: (p, h, o) => add('GET', p, h, o),
    post: (p, h, o) => add('POST', p, h, o),
    patch: (p, h, o) => add('PATCH', p, h, o),
    put: (p, h, o) => add('PUT', p, h, o),
    delete: (p, h, o) => add('DELETE', p, h, o),
    handle,
  };
}
