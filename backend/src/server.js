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
          aiMode: config.openaiApiKey ? 'llm_openai' : 'rule_based_offline',
          weatherApiEnabled: config.weatherApiEnabled,
        });
        resolve({ url, port: addr.port, host: addr.address });
      });
    });
  }

  async function close() {
    await new Promise((resolve) => {
      server.close(() => resolve());
    });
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

  const shutdown = async (signal) => {
    instance.logger.info('server_shutting_down', { signal });
    await instance.close();
    process.exit(0);
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}
