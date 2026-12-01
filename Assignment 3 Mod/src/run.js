// Starts one service in its own process — what each container does.
//   node src/run.js fault-reporting
//   SERVICE=fault-reporting node src/run.js      (how the Docker image runs it)
const name = process.argv[2] || process.env.SERVICE;
if (!name) {
  process.stderr.write('usage: node src/run.js <service-name>   (or set SERVICE)\n');
  process.exit(1);
}

let svc;
try {
  const mod = await import(`./services/${name}/index.js`);
  svc = mod.build();
  await svc.start();
} catch (err) {
  // Unsafe production settings or an unreachable database: say why and stop,
  // so the orchestrator shows a failed container rather than a broken one.
  process.stderr.write(`${name} failed to start: ${err.message}\n`);
  process.exit(1);
}

// docker stop sends SIGTERM: finish in-flight requests, make every write
// durable, close the database pool, then exit.
let stopping = false;
for (const signal of ['SIGTERM', 'SIGINT']) {
  process.on(signal, async () => {
    if (stopping) return;
    stopping = true;
    const force = setTimeout(() => process.exit(1), 10_000);
    force.unref();
    try { await svc.stop(); } finally { process.exit(0); }
  });
}
