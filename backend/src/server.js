import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from './config.js';
import { openDatabase } from './db/database.js';
import { seedDatabase } from './db/seed.js';
import { createRateLimiter, createRouter } from './http/router.js';
import { createLogger } from './logger.js';
import { registerApiRoutes } from './routes/api.js';
import { createAssistantService } from './services/assistant.js';
import { bootstrapAdminFromEnv } from './services/auth.js';
import { createWeatherService } from './services/weather.js';

export function createGridLensApp(overrides = {}) {
  const config = loadConfig(overrides.env || {});
  const logger = createLogger(config.logLevel);
  const db = openDatabase(config.dbPath);

  if (overrides.seed !== false) {
    const seedResult = seedDatabase(db, { reset: false, hours: overrides.seedHours ?? 720 });
    if (seedResult.seeded) {
      logger.info('database_seeded', seedResult);
    }
  }

  bootstrapAdminFromEnv(db, config, logger);

  const rateLimiter = createRateLimiter(config.rateLimitMaxPerMin);
  const weatherService = createWeatherService({
    config,
    logger,
    db,
    fetchImpl: overrides.fetchImpl ?? globalThis.fetch,
  });
  const assistantService = createAssistantService({
    config,
    logger,
    fetchImpl: overrides.fetchImpl ?? globalThis.fetch,
  });

  const router = createRouter({ config, logger, rateLimiter });
  registerApiRoutes(router, { db, config, weatherService, assistantService });

  const server = http.createServer((req, res) => {
    router.handle(req, res);
  });

  async function listen(port = config.port, host = config.host) {
    return new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, () => {
        server.removeListener('error', reject);
        const addr = server.address();
        const url = `http://${addr.address === '0.0.0.0' ? 'localhost' : addr.address}:${addr.port}`;
        logger.info('server_started', {
          url,
          dbPath: config.dbPath,
          authRequired: config.authRequired,
          trustProxy: config.trustProxy,
          aiMode: config.openaiApiKey ? 'llm_openai' : 'rule_based_offline',
          weatherApiEnabled: config.weatherApiEnabled,
        });
        resolve({ url, port: addr.port, host: addr.address });
      });
    });
  }

  let closed = false;
  async function close() {
    if (closed) return;
    closed = true;
    await new Promise((resolve) => {
      const timer = setTimeout(() => {
        server.closeAllConnections?.();
        resolve();
      }, 3000);
      timer.unref?.();
      server.close(() => {
        clearTimeout(timer);
        resolve();
      });
      server.closeIdleConnections?.();
    });
    try {
      db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
    } catch {
      // In-memory or read-only DBs may not have a WAL file to truncate
    }
    db.close();
  }

  return { app: router, server, db, config, logger, listen, close, rateLimiter };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const instance = createGridLensApp();
  instance.listen().catch((err) => {
    console.error('Failed to start GridLens:', err);
    process.exit(1);
  });

  let shuttingDown = false;
  const shutdown = async (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    instance.logger.info('server_shutting_down', { signal });
    try {
      await instance.close();
    } catch (err) {
      instance.logger.error('server_shutdown_error', { err: err.message });
    }
    process.exit(0);
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('unhandledRejection', (reason) => {
    instance.logger.error('unhandled_rejection', { err: reason instanceof Error ? reason.message : String(reason) });
  });
  process.on('uncaughtException', (err) => {
    instance.logger.error('uncaught_exception', { err: err.message, stack: err.stack });
    shutdown('uncaughtException');
  });
}
