// Hits /health on every service and prints a table. The acceptance criterion
// is that all twenty report healthy within three minutes of one start command.

import { SERVICES } from './manifest.js';
import { PORTS, config } from './shared/config.js';

const results = await Promise.all(SERVICES.map(async (s) => {
  const url = `http://${config.host}:${PORTS[s.name]}/health`;
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(2000) });
    const body = await res.json();
    return { ...s, up: res.ok && body.status === 'UP', store: body.store };
  } catch {
    return { ...s, up: false, store: '-' };
  }
}));

const green = '\x1b[32m', red = '\x1b[31m', dim = '\x1b[2m', off = '\x1b[0m';
console.log('\nSmartCampus CST — service health\n');
for (const r of results) {
  const mark = r.up ? `${green}  UP  ${off}` : `${red} DOWN ${off}`;
  console.log(`${mark} ${r.name.padEnd(20)} ${dim}:${PORTS[r.name]}  ${r.domain.padEnd(14)} ${r.lang}${off}`);
}
const up = results.filter((r) => r.up).length;
console.log(`\n  ${up} of ${results.length} services healthy\n`);
// exitCode, not process.exit(): exiting while fetch sockets are still closing
// trips a libuv assertion on Windows (Node 24) and turns a pass into a crash.
process.exitCode = up === results.length ? 0 : 1;
