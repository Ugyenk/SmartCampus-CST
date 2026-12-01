// Service discovery. A service announces where it is running and heartbeats;
// the gateway asks the registry where to send a request. No service address is
// ever hard-coded.

import { config } from './config.js';

const HEARTBEAT_MS = 10_000;

export async function registerSelf({ name, url, log }) {
  const send = async () => {
    try {
      await fetch(`${config.registryUrl}/register`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name, url }),
      });
    } catch {
      // The registry may still be starting. Heartbeats retry, so this is not fatal.
    }
  };
  await send();
  const timer = setInterval(send, HEARTBEAT_MS);
  timer.unref?.();
  log?.debug('registered with service registry', { name, url });
  return () => clearInterval(timer);
}

export async function lookup(name) {
  const res = await fetch(`${config.registryUrl}/services/${encodeURIComponent(name)}`);
  if (!res.ok) return null;
  const body = await res.json();
  return body.url ?? null;
}

export async function listServices() {
  const res = await fetch(`${config.registryUrl}/services`);
  if (!res.ok) return [];
  return res.json();
}
