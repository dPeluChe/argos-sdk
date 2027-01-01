import { gzipSync } from 'node:zlib';
import { readFileSync, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

/**
 * The bundle is the price every visitor of every instrumented page pays, on
 * their connection, before anything of ours is useful to them. Without a
 * ceiling it only ever goes up, one reasonable-looking dependency at a time,
 * and nobody notices because no single commit is the one that broke it.
 *
 * Gzip is the number that matters — it is what actually crosses the wire — and
 * the raw size is checked too, because that is what has to be parsed on a
 * phone, where parsing costs more than downloading.
 *
 * **Imports are followed.** Adding a second entry point made the browser file
 * shrink by seven kilobytes that had merely moved into a shared chunk it still
 * imports. A budget that can be satisfied by moving code sideways is not a
 * budget, so what is measured is the entry plus everything it pulls in.
 *
 * Raise these deliberately, in the commit that needs the room, with the reason
 * in the message. Never to make a build pass.
 */
// 0.9: +2.5 KB raw / +300 B gzip for debug mode, baggage merging and async beforeSend.
// Startup heartbeat: +1.5 KB raw / +400 B gzip (daily gate, Sentry detection, payload).
// 0.8.13: +5.5 KB raw / +1.3 KB gzip for engaged time per page, pageview_id,
// bfcache/prerender/hashchange handling and the 24-hour session cap.
// 0.8.14: +1.9 KB raw / +650 B gzip for the outdated-SDK notice, the reading
// heartbeat and the title re-read after navigation.
// Unload chunking: +0.7 KB raw / +220 B gzip to split the beacon under the 64 KB cap.
// Idle timers + append-only outbox: +1.7 KB raw / +0.5 KB gzip (mostly the WHY comments, which tsup keeps).
// Opt-in request timeout and abort in the shared transport (for agents flush): +0.3 KB raw / +0.1 KB gzip.
// Route settle timer, sessionStorage fallback and automation hint: +0.6 KB raw / +80 B gzip.
// GPC/DNT under the consent gate, plus the gate on Sentry correlation and trace headers: +1.1 KB raw / +0.3 KB gzip.
// Outbound links, file downloads, notFound() and the click reader list: +2.5 KB raw / +0.8 KB gzip.
// Opt-in deprecations capture (ReportingObserver, console.warn wrapper, the server's anchored
// phrase net, the tab-session throttle): +4.7 KB raw / +1.4 KB gzip, paid even with the option off.
// Secrets taken out of the URLs that are sent (nested links, login codes): +1.5 KB raw / +0.6 KB gzip.
// Batches split by bytes, an unencodable or refused event dropped alone, answers read to
// their end: +1.5 KB raw / +0.5 KB gzip, so a heavy page cannot block its own queue.
// The URLs of an error masked before it leaves, and the app's own private parameters: +2.4 KB raw / +0.8 KB gzip.
// Opt-in rage and dead clicks (watches the page for an answer): +5.2 KB raw / +1.4 KB gzip.
// Withdrawn consent: ids and unsent events erased, other tabs obeyed: +3.1 KB raw / +0.8 KB gzip.
// Texts cut by bytes, the pause ingest asks for, refused events not kept: +1.8 KB raw / +0.5 KB gzip,
// so a refused event is not sent again on every visit for a week.
// Limits are the measured size plus about 2%.
const BUDGETS = [
  { entry: 'dist/index.js', maxRawBytes: 78_600, maxGzipBytes: 24_000 },
  { entry: 'dist/index.cjs', maxRawBytes: 78_900, maxGzipBytes: 23_300 },
];

const IMPORT = /from\s*['"](\.[^'"]+)['"]/g;

/** Every file the entry loads, itself included, without repeats. */
function graph(entry, seen = new Set()) {
  const path = resolve(entry);
  if (seen.has(path)) return seen;
  seen.add(path);
  const source = readFileSync(path, 'utf8');
  for (const [, specifier] of source.matchAll(IMPORT)) {
    graph(resolve(dirname(path), specifier), seen);
  }
  return seen;
}

let failed = false;

for (const { entry, maxRawBytes, maxGzipBytes } of BUDGETS) {
  const files = [...graph(entry)];
  const raw = files.reduce((total, file) => total + statSync(file).size, 0);
  const gzip = files.reduce((total, file) => total + gzipSync(readFileSync(file)).length, 0);
  // The agents entry is Node-only: a browser bundle that pulls its code in is a bug.
  // The CLI ships in the same package, for a terminal only.
  const leaked = files.some((file) =>
    /invoke_agent|argos doctor|argos-sourcemaps upload|from ['"](?:node:)?(?:fs|path|util)\b/.test(
      readFileSync(file, 'utf8'),
    ),
  );
  if (leaked) console.error(`${entry} pulls in code of the agents entry or of the CLI`);
  const over = leaked || raw > maxRawBytes || gzip > maxGzipBytes;
  failed ||= over;

  const pct = Math.round((gzip / maxGzipBytes) * 100);
  const shape = files.length > 1 ? ` (${String(files.length)} files)` : '';
  console.log(
    `${over ? 'OVER  ' : 'ok    '}${entry}${shape}  raw ${raw}/${maxRawBytes}  gzip ${gzip}/${maxGzipBytes}  (${String(pct)}% of the gzip budget)`,
  );
}

if (failed) {
  console.error(
    '\nThe bundle grew past its budget. Either take the weight back out, or raise\n' +
      'the number in scripts/size-budget.mjs in the same commit, saying what bought\n' +
      'the room. A budget quietly raised to make a build pass is not a budget.',
  );
  process.exit(1);
}
