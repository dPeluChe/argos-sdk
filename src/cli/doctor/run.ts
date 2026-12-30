import { stat } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { mapChecks } from './checks/maps.js';
import { optionChecks } from './checks/options.js';
import { serverChecks } from './checks/server.js';
import { versionChecks } from './checks/version.js';
import { wiringChecks } from './checks/wiring.js';
import { newsFor, readDecisions, rulesFor, settle } from './decisions.js';
import type { Context, Finding } from './finding.js';
import { readRepo, type App } from './repo.js';
import { printable, render, type AppReport, type Report } from './report.js';

declare const __ARGOS_VERSION__: string;

const LATEST = 'https://github.com/dPeluChe/argos-sdk/releases/latest';

export const HELP = `Usage:
  argos doctor [<dir>] [--json] [--ci] [--offline]

Reads the code of a repo and lists what is missing or worth changing in how it
reports to Argos, as steps a person or a coding agent can follow. It changes no
file, never opens a .env, and sends nothing about the repo: its one request
asks GitHub for the number of the newest SDK.

Options:
  <dir>        Where to look. Default: the current directory. In a monorepo it
               reports each app that uses Argos or Sentry.
  --json       The same report for a program.
  --ci         Exit 1 when something under TO DO is left.
  --offline    Do not ask for the newest version.
  -h, --help   Show this help.
  --version    Show the version of this command.

Exit codes: 0 done, 1 steps left (only with --ci), 2 bad usage or nothing to read.
`;

export interface Io {
  fetch: typeof fetch;
  out: (line: string) => void;
  err: (line: string) => void;
}

const CHECKS: ((context: Context) => Finding[])[] = [
  versionChecks,
  wiringChecks,
  serverChecks,
  mapChecks,
  optionChecks,
];

/** They say something is nowhere, which a file left unread can deny. */
const ABSENT = /^(?:browser|server|agent)-|^(?:pageviews|trace-fetch|not-found|errors-visit)$/;

/** Read off the redirect of the releases page: no API quota, and no token. */
async function newestSdk(io: Io): Promise<string | undefined> {
  try {
    const response = await io.fetch(LATEST, {
      method: 'HEAD',
      redirect: 'manual',
      signal: AbortSignal.timeout(5000),
    });
    return /\/tag\/v(\d+\.\d+\.\d+)$/.exec(response.headers.get('location') ?? '')?.[1];
  } catch {
    return undefined;
  }
}

async function judge(app: App, newest: string | undefined): Promise<AppReport> {
  const decisions = await readDecisions(app.dir);
  const findings = CHECKS.flatMap((check) => check({ app, newest }));
  if (app.unread > 0) {
    for (const f of findings) if (f.level === 'todo' && ABSENT.test(f.id)) f.level = 'check';
    findings.push({
      id: 'unread',
      level: 'check',
      title: `${String(app.unread)} files were too large or too many to read`,
    });
  }
  const { left, skipped } = settle(findings, decisions);
  return {
    app: app.label,
    sdk: app.installed ?? null,
    reviewed: decisions.reviewed ?? null,
    findings: left,
    skipped,
    news: newsFor(app, decisions.reviewed, __ARGOS_VERSION__),
    rules: rulesFor(app),
  };
}

async function doctor(dir: string, offline: boolean, io: Io): Promise<Report> {
  const [{ apps, others }, newest] = await Promise.all([
    readRepo(dir),
    offline ? undefined : newestSdk(io),
  ]);
  return {
    version: __ARGOS_VERSION__,
    newest: newest ?? null,
    apps: await Promise.all(apps.map((app) => judge(app, newest))),
    others,
  };
}

function parse(argv: string[]) {
  return parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      json: { type: 'boolean', default: false },
      ci: { type: 'boolean', default: false },
      offline: { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
      version: { type: 'boolean', default: false },
    },
  });
}

/** File names, versions and reasons come from the repo: nothing invisible in them gets out. */
function clean(io: Io): Io {
  return {
    fetch: io.fetch,
    out: (text) => {
      io.out(printable(text));
    },
    err: (text) => {
      io.err(printable(text));
    },
  };
}

export async function run(argv: string[], output: Io): Promise<number> {
  const io = clean(output);
  const refuse = (message: string): number => {
    io.err(`argos: ${message}\n\n${HELP}`);
    return 2;
  };
  let parsed;
  try {
    parsed = parse(argv);
  } catch (error) {
    return refuse((error as Error).message);
  }
  const { values, positionals } = parsed;
  if (values.version) {
    io.out(__ARGOS_VERSION__);
    return 0;
  }
  if (values.help) {
    io.out(HELP);
    return 0;
  }
  const [command = '(none)', dir = '.', ...rest] = positionals;
  if (command !== 'doctor') return refuse(`unknown command: ${command}`);
  if (rest.length > 0) return refuse('give one directory at most');
  const isDirectory = await stat(dir).then(
    (s) => s.isDirectory(),
    () => false,
  );
  if (!isDirectory) return refuse(`not a directory: ${dir}`);

  const report = await doctor(dir, values.offline, io);
  if (report.apps.length === 0) {
    const where = report.others.length > 0 ? ` Packages found: ${report.others.join(', ')}.` : '';
    io.err(
      `argos: no package here uses @argos/browser or Sentry.${where}\n` +
        'To install it, follow the recipe of your stack (Python, Go and Rust too):\n' +
        'https://github.com/dPeluChe/argos-sdk#recipes',
    );
    return 2;
  }
  if (values.json) io.out(JSON.stringify(report, null, 2));
  else for (const line of render(report)) io.out(line);
  const left = report.apps.some((a) => a.findings.some((f) => f.level === 'todo'));
  return values.ci && left ? 1 : 0;
}
