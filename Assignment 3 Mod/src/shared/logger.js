// Structured logging. One line of JSON per event, so logs from twenty services
// can be grepped and correlated by requestId.

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };

export function createLogger(service, level = 'info') {
  const min = LEVELS[level] ?? LEVELS.info;
  const emit = (lvl, msg, extra = {}) => {
    if (LEVELS[lvl] < min) return;
    const line = { ts: new Date().toISOString(), level: lvl, service, msg, ...extra };
    const out = lvl === 'error' || lvl === 'warn' ? process.stderr : process.stdout;
    out.write(JSON.stringify(line) + '\n');
  };
  return {
    debug: (m, e) => emit('debug', m, e),
    info: (m, e) => emit('info', m, e),
    warn: (m, e) => emit('warn', m, e),
    error: (m, e) => emit('error', m, e),
  };
}
