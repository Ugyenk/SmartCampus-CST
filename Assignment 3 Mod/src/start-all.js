// Starts every Node service in one process. One command, no orchestration,
// nothing to install — this is how the stack is demonstrated locally.
//
// In the Docker profile each service runs in its own container instead; the
// code is identical, only the process boundary moves.

import { NODE_SERVICES } from './manifest.js';
import { PORTS } from './shared/config.js';

const only = process.argv.slice(2).filter((a) => !a.startsWith('-'));
const wanted = only.length ? only : NODE_SERVICES;

// The registry has to be up before anything can register with it.
const ordered = ['service-registry', ...wanted.filter((n) => n !== 'service-registry')];

const started = [];
for (const name of ordered) {
  try {
    const mod = await import(`./services/${name}/index.js`);
    const svc = mod.build();
    await svc.start();
    started.push(name);
    if (name === 'service-registry') await new Promise((r) => setTimeout(r, 120));
  } catch (err) {
    process.stderr.write(`FAILED to start ${name}: ${err.stack || err}\n`);
  }
}

process.stdout.write(
  `\nSmartCampus CST — ${started.length} services up\n` +
  started.map((n) => `  ${String(PORTS[n]).padEnd(5)} ${n}`).join('\n') +
  `\n\nGateway: http://127.0.0.1:${PORTS['api-gateway']}/api/...\n` +
  `Health:  npm run health\n\n`
);
