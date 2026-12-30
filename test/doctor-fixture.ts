import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, vi } from 'vitest';
import type { Report } from '../src/cli/doctor/report.js';
import { run } from '../src/cli/doctor/run.js';

export const url = (v: string): string =>
  `https://github.com/dPeluChe/argos-sdk/releases/download/v${v}/argos-browser-${v}.tgz`;

export const WIRED = `
import * as Sentry from '@sentry/browser';
import { argosBeforeSend, init, instrumentFetch } from '@argos/browser';
init({ dsn, release, environment, autoPageviews: true });
instrumentFetch();
Sentry.init({ dsn, release, environment, beforeSend: argosBeforeSend });
`;

export let root: string;

/** A repo of its own for each test of the file that calls this. */
export function useRepo(): void {
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'argos-doctor-'));
    await mkdir(join(root, '.git'));
    // Source maps have their own test file.
    await put({
      'src/main.ts': "import './argos';",
      'vite.config.ts': "export default { build: { sourcemap: 'hidden' } };",
      'scripts/deploy.sh':
        "argos-sourcemaps upload --release $R dist\nfind dist -name '*.map' -delete\n",
    });
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });
}

export async function put(files: Record<string, string>): Promise<void> {
  for (const [path, content] of Object.entries(files)) {
    await mkdir(join(root, path, '..'), { recursive: true });
    await writeFile(join(root, path), content);
  }
}

export function manifest(dependencies: Record<string, string>): string {
  return JSON.stringify({ name: 'app', dependencies });
}

export const web = (extra: Record<string, string> = {}): string =>
  manifest({ '@argos/browser': url('0.18.0'), '@sentry/browser': '^11.0.0', vite: '8', ...extra });

export const sdk = (version: string): string => JSON.stringify({ name: '@argos/browser', version });

interface Run {
  code: number;
  text: string;
  err: string;
  fetch: ReturnType<typeof vi.fn<typeof globalThis.fetch>>;
}

export async function doctor(args: string[] = [], newest = '0.18.0'): Promise<Run> {
  const out: string[] = [];
  const err: string[] = [];
  const fetch = vi.fn<typeof globalThis.fetch>(() =>
    Promise.resolve(
      new Response(null, {
        status: 302,
        headers: { location: `https://github.com/dPeluChe/argos-sdk/releases/tag/v${newest}` },
      }),
    ),
  );
  const code = await run(['doctor', root, ...args], {
    fetch,
    out: (line) => out.push(line),
    err: (line) => err.push(line),
  });
  return { code, text: out.join('\n'), err: err.join('\n'), fetch };
}

export async function report(newest?: string): Promise<Report> {
  return JSON.parse((await doctor(['--json'], newest)).text) as Report;
}

export async function ids(level: string, app = 0): Promise<string[]> {
  const { apps } = await report();
  return apps[app].findings.filter((f) => f.level === level).map((f) => f.id);
}
