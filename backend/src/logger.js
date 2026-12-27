const LEVELS = { debug: 10, info: 20, warn: 30, error: 40, silent: 99 };

export function createLogger(level = 'info') {
  const threshold = LEVELS[level] ?? LEVELS.info;

  function emit(lvl, msg, meta = undefined) {
    if ((LEVELS[lvl] ?? 0) < threshold) return;
    const entry = {
      ts: new Date().toISOString(),
      level: lvl,
      msg,
      ...(meta && Object.keys(meta).length > 0 ? meta : {}),
    };
    const line = JSON.stringify(entry);
    if (lvl === 'error' || lvl === 'warn') {
      process.stderr.write(`${line}\n`);
    } else {
      process.stdout.write(`${line}\n`);
    }
  }

  return {
    debug: (msg, meta) => emit('debug', msg, meta),
    info: (msg, meta) => emit('info', msg, meta),
    warn: (msg, meta) => emit('warn', msg, meta),
    error: (msg, meta) => emit('error', msg, meta),
  };
}
