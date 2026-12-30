import { run } from './doctor/run.js';

process.exitCode = await run(process.argv.slice(2), {
  fetch: globalThis.fetch,
  out: (line) => {
    console.log(line);
  },
  err: (line) => {
    console.error(line);
  },
});
