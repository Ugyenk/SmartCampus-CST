// Local invoker. Calls a handler exactly the way the FaaS platform would:
// one JSON event in, one JSON result out, no state carried over.
//
//   node functions/invoke.js overdue-sweep
//   node functions/invoke.js weekly-digest '{"dryRun":true}'
//   node functions/invoke.js attendance-alert '{"payload":{"studentId":"02240337","moduleCode":"SWE302","percentage":68.2}}'

const FUNCTIONS = ['overdue-sweep', 'image-compress', 'attendance-alert', 'weekly-digest'];

const [name, rawEvent] = process.argv.slice(2);

if (!name || !FUNCTIONS.includes(name)) {
  console.error(`Usage: node functions/invoke.js <${FUNCTIONS.join('|')}> ['{"json":"event"}']`);
  process.exit(1);
}

let event = {};
if (rawEvent) {
  try {
    event = JSON.parse(rawEvent);
  } catch {
    console.error(`Not valid JSON: ${rawEvent}`);
    process.exit(1);
  }
}

const { handle } = await import(`./${name}/handler.js`);
const startedAt = Date.now();
const result = await handle(event);

console.log(JSON.stringify(result, null, 2));
console.error(`\n${name} completed in ${Date.now() - startedAt}ms`);
