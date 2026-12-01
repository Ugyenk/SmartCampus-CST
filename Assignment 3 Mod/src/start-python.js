// Starts the two Python services (utilities-metering, analytics) side by side.
// Works the same on Windows PowerShell, macOS and Linux, and follows
// PORT_OFFSET like everything else:
//
//   npm run start:python
//   $env:PORT_OFFSET=1000; npm run start:python      (PowerShell)
//
// Ctrl+C stops both.

import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { PORTS, PORT_OFFSET } from './shared/config.js';

const cwd = fileURLToPath(new URL('../services-python/', import.meta.url));
const python = process.env.PYTHON || (process.platform === 'win32' ? 'python' : 'python3');

const services = [
  { name: 'utilities-metering', module: 'utilities_metering.main:app' },
  { name: 'analytics', module: 'analytics.main:app' },
];

const children = services.map(({ name, module }) => {
  const port = PORTS[name];
  const child = spawn(
    python,
    ['-m', 'uvicorn', module, '--host', '127.0.0.1', '--port', String(port), '--log-level', 'warning'],
    {
      cwd,
      stdio: 'inherit',
      // PORT makes the service register the address it actually listens on.
      env: { ...process.env, PORT: String(port), PORT_OFFSET: String(PORT_OFFSET) },
    },
  );
  child.on('exit', (code) => {
    if (code) process.stderr.write(`${name} exited with code ${code}` +
      ' (missing packages? run: pip install -r services-python/requirements.txt)\n');
  });
  process.stdout.write(`  ${String(port).padEnd(5)} ${name} (Python)\n`);
  return child;
});

const stop = () => { for (const c of children) c.kill(); process.exit(0); };
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
