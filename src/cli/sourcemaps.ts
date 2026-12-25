import { open, readFile, readdir, stat } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { parseArgs } from 'node:util';
import { parseDsn } from '../dsn.js';

export const MAX_FILE_BYTES = 20 * 1024 * 1024;
export const CONCURRENCY = 4;

const SOURCE_EXTENSIONS = ['.js', '.mjs', '.cjs'];
const LINK = /\/[/*][#@]\s*sourceMappingURL=([^\s*'"]+)/g;
const LINK_TAIL_BYTES = 4096;

export const HELP = `Usage:
  argos-sourcemaps upload --release <release> [--api <url>] [--project <id> | --dsn <dsn>]
                          [--app <slug>] [--token <t>] [--include-sources]
                          [--dry-run] <dir> [<dir>...]

Uploads every *.map under the given directories (node_modules skipped) to an
Argos release, so minified stack frames resolve to your original code.

Options:
  --release <release>  Required. Must be exactly the \`release\` passed to
                       Sentry.init / the Argos SDK init, or frames won't resolve.
                       Env: ARGOS_RELEASE
  --api <url>          Argos API base URL, e.g. https://argos.example.com.
                       Env: ARGOS_API_URL
  --project <id>       Project id. Or give --dsn (env ARGOS_DSN) and it is read
                       from the DSN.
  --dsn <dsn>          The project's DSN, used only for its project id.
  --app <slug>         The app the maps belong to (its slug in Argos). With a
                       project-wide token the maps go to that app; with an
                       app's token it must be that app. Omit to use the
                       token's app, or the project level. Env: ARGOS_APP
                       Alias: --component (env ARGOS_COMPONENT)
  --token <t>          Upload token from the app page in Argos. Prefer the env
                       var ARGOS_UPLOAD_TOKEN: a flag shows in the process list.
  --include-sources    Also upload the .js/.mjs/.cjs file next to each map.
  --dry-run            List what would be uploaded, send nothing.
  -h, --help           Show this help.

Files are named by their path relative to the directory given, with forward
slashes: dist/assets/app.js.map uploaded from "dist" is "assets/app.js.map".
A map that a bundle links to under another name (Next.js with Turbopack) takes
the bundle's name: that is the one a stack frame carries.

After the upload, one line per destination says where the files went: an
app, or the project level.

Exit codes: 0 all uploaded, 1 an upload failed, 2 bad usage.
`;

export interface Io {
  fetch: typeof fetch;
  out: (line: string) => void;
  err: (line: string) => void;
  sleep?: (ms: number) => Promise<void>;
}

export interface Config {
  release: string;
  api: string;
  project: string;
  component: string;
  token: string;
  includeSources: boolean;
  dryRun: boolean;
  dirs: string[];
}

export interface UploadFile {
  path: string;
  name: string;
  kind: 'source_map' | 'source';
  size: number;
}

export class UsageError extends Error {}

/** Plain http to a host that is not loopback, private or a bare container name. */
function sendsInTheClear(api: string): boolean {
  let url: URL;
  try {
    url = new URL(api);
  } catch {
    throw new UsageError('--api (or ARGOS_API_URL) must be a URL, e.g. https://argos.example.com');
  }
  const host = url.hostname;
  return (
    url.protocol === 'http:' &&
    /[.:]/.test(host) &&
    !/^(127|10|192\.168|172\.(1[6-9]|2\d|3[01]))(\.\d+)+$/.test(host) &&
    !/^\[(::1\]|f[cd][0-9a-f]{2}:)/.test(host) &&
    !/\.(localhost|local|internal|lan|test|home\.arpa)$/.test(host)
  );
}

export function resolveConfig(argv: string[], env: Record<string, string | undefined>): Config {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        release: { type: 'string' },
        api: { type: 'string' },
        project: { type: 'string' },
        dsn: { type: 'string' },
        component: { type: 'string' },
        app: { type: 'string' },
        token: { type: 'string' },
        'include-sources': { type: 'boolean', default: false },
        'dry-run': { type: 'boolean', default: false },
      },
    });
  } catch (error) {
    throw new UsageError((error as Error).message);
  }
  const { values, positionals } = parsed;
  const [command = '(none)', ...dirs] = positionals;
  if (command !== 'upload') throw new UsageError(`unknown command: ${command}`);
  if (dirs.length === 0) throw new UsageError('give at least one directory to scan');

  const release = values.release ?? env.ARGOS_RELEASE;
  if (!release) throw new UsageError('--release (or ARGOS_RELEASE) is required');
  const api = (values.api ?? env.ARGOS_API_URL)?.replace(/\/+$/, '');
  if (!api) throw new UsageError('--api (or ARGOS_API_URL) is required');
  if (sendsInTheClear(api) && env.ARGOS_ALLOW_HTTP !== '1') {
    throw new UsageError(
      '--api sends the upload token over plain http to a public host. Use https, or set ARGOS_ALLOW_HTTP=1 if that network is yours',
    );
  }

  let project = values.project;
  if (!project) {
    const dsn = values.dsn ?? env.ARGOS_DSN;
    if (!dsn) throw new UsageError('--project, --dsn or ARGOS_DSN is required');
    try {
      project = parseDsn(dsn).projectId;
    } catch (error) {
      throw new UsageError((error as Error).message);
    }
  }

  const dryRun = values['dry-run'];
  const token = values.token ?? env.ARGOS_UPLOAD_TOKEN ?? '';
  if (!token && !dryRun) throw new UsageError('--token (or ARGOS_UPLOAD_TOKEN) is required');

  const component =
    oneApp(values.component, values.app, '--component and --app') ??
    oneApp(env.ARGOS_COMPONENT, env.ARGOS_APP, 'ARGOS_COMPONENT and ARGOS_APP') ??
    '';

  return {
    release,
    api,
    project,
    component,
    token,
    includeSources: values['include-sources'],
    dryRun,
    dirs,
  };
}

/** --app is an alias of --component: both given must agree. */
function oneApp(
  component: string | undefined,
  app: string | undefined,
  names: string,
): string | undefined {
  const [c, a] = [component?.trim(), app?.trim()];
  if (c && a && c !== a) throw new UsageError(`${names} name different apps: ${c}, ${a}`);
  return c || a || undefined;
}

async function* walk(dir: string): AsyncGenerator<string> {
  const entries = await readdir(dir, { withFileTypes: true });
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== 'node_modules') yield* walk(path);
    } else if (entry.isFile()) {
      yield path;
    }
  }
}

async function sizeOf(path: string): Promise<number | undefined> {
  try {
    const info = await stat(path);
    return info.isFile() ? info.size : undefined;
  } catch {
    return undefined;
  }
}

/** app.js.map pairs with app.js; app.map with app.js, app.mjs or app.cjs. */
async function pairedSource(mapPath: string): Promise<string | undefined> {
  const stem = mapPath.slice(0, -'.map'.length);
  const candidates = SOURCE_EXTENSIONS.some((ext) => stem.endsWith(ext))
    ? [stem]
    : SOURCE_EXTENSIONS.map((ext) => stem + ext);
  for (const candidate of candidates) {
    if ((await sizeOf(candidate)) !== undefined) return candidate;
  }
  return undefined;
}

/** The end of a file, "" when it cannot be read: its map keeps its own name. */
async function tailOf(path: string): Promise<string> {
  try {
    const file = await open(path);
    try {
      const { size } = await file.stat();
      const length = Math.min(size, LINK_TAIL_BYTES);
      const { buffer } = await file.read(Buffer.alloc(length), 0, length, size - length);
      return buffer.toString('utf8');
    } finally {
      await file.close();
    }
  } catch {
    return '';
  }
}

/** The map a bundle names in its sourceMappingURL comment, as an absolute path. */
async function linkedMap(sourcePath: string): Promise<string | undefined> {
  const tail = await tailOf(sourcePath);
  const url = [...tail.matchAll(LINK)].at(-1)?.[1].replace(/[?#].*$/, '');
  if (!url || /^[a-z][a-z\d+.-]*:|^\//i.test(url)) return undefined;
  try {
    return resolve(dirname(sourcePath), decodeURIComponent(url));
  } catch {
    return undefined;
  }
}

export async function collect(dirs: string[], includeSources: boolean): Promise<UploadFile[]> {
  const files: UploadFile[] = [];
  for (const dir of dirs) {
    const nameOf = (path: string): string => relative(dir, path).split(sep).join('/');
    const maps: string[] = [];
    const bundlesOf = new Map<string, string[]>();
    for await (const path of walk(dir)) {
      if (path.endsWith('.map')) maps.push(path);
      if (!SOURCE_EXTENSIONS.some((ext) => path.endsWith(ext))) continue;
      // A map already named after the bundle wins: a renamed or merged file can
      // still carry the comment of another one.
      if ((await sizeOf(`${path}.map`)) !== undefined) continue;
      const map = await linkedMap(path);
      if (map) bundlesOf.set(map, [...(bundlesOf.get(map) ?? []), path]);
    }
    for (const path of maps) {
      const size = (await sizeOf(path)) ?? 0;
      const linked = bundlesOf.get(resolve(path));
      const names = linked ? linked.map((bundle) => `${nameOf(bundle)}.map`) : [nameOf(path)];
      for (const name of names) files.push({ path, name, kind: 'source_map', size });
      if (!includeSources) continue;
      const beside = linked ? undefined : await pairedSource(path);
      for (const source of linked ?? (beside ? [beside] : [])) {
        const bytes = (await sizeOf(source)) ?? 0;
        files.push({ path: source, name: nameOf(source), kind: 'source', size: bytes });
      }
    }
  }
  return files;
}

export function uploadUrl(config: Config, file: UploadFile): string {
  const query = new URLSearchParams({ name: file.name, kind: file.kind });
  if (config.component) query.set('component', config.component);
  return `${config.api}/api/projects/${encodeURIComponent(config.project)}/releases/${encodeURIComponent(config.release)}/files?${query.toString()}`;
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${String(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

class Abort extends Error {}

const FATAL: Record<number, string> = {
  401: 'the upload token was rejected (wrong, revoked, or for another installation)',
  403: 'the upload token is bound to another app than --app',
  404: 'project or app not found: check --project / the DSN against --api, and --app',
};

type Outcome = 'uploaded' | 'skipped' | 'failed';

/** Where the server stored a file: an app slug, null for the project level,
 *  undefined when an older server does not say. */
type Destination = string | null | undefined;

interface Result {
  outcome: Outcome;
  destination?: string | null;
}

async function destinationOf(response: Response): Promise<Destination> {
  try {
    const body = (await response.json()) as { component?: unknown };
    return typeof body.component === 'string' || body.component === null
      ? body.component
      : undefined;
  } catch {
    return undefined;
  }
}

async function uploadOne(config: Config, file: UploadFile, io: Io): Promise<Result> {
  const label = `${file.name}  ${formatSize(file.size)}`;
  if (file.size > MAX_FILE_BYTES) {
    io.err(`skipped   ${label}  larger than 20 MiB`);
    return { outcome: 'skipped' };
  }
  const body = await readFile(file.path);
  const sleep = io.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));

  for (let attempt = 0; ; attempt++) {
    let status: number | string;
    try {
      const response = await io.fetch(uploadUrl(config, file), {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${config.token}`,
          'Content-Type': 'application/octet-stream',
        },
        body,
      });
      if (response.ok) {
        io.out(`uploaded  ${label}  ${String(response.status)}`);
        return { outcome: 'uploaded', destination: await destinationOf(response) };
      }
      const fatal = FATAL[response.status];
      if (fatal) throw new Abort(`${String(response.status)}: ${fatal}`);
      if (response.status === 413) {
        io.err(`failed    ${label}  413 too large for the server`);
        return { outcome: 'failed' };
      }
      status = response.status;
      if (status < 500) {
        io.err(`failed    ${label}  ${String(status)}`);
        return { outcome: 'failed' };
      }
    } catch (error) {
      if (error instanceof Abort) throw error;
      status = `network error: ${(error as Error).message}`;
    }
    if (attempt >= 1) {
      io.err(`failed    ${label}  ${String(status)}`);
      return { outcome: 'failed' };
    }
    await sleep(1000);
  }
}

function plural(n: number, noun: string): string {
  return `${String(n)} ${noun}${n === 1 ? '' : 's'}`;
}

function whereOf(destination: Destination): string {
  if (destination === undefined) return '';
  if (destination === null) return ', project level (no app)';
  return `, app ${destination}`;
}

/** One line per destination, e.g. "126 source maps -> release web@1, app web". */
export function destinationLines(
  release: string,
  stored: Map<Destination, Record<UploadFile['kind'], number>>,
): string[] {
  const lines: string[] = [];
  // Uploads finish out of order; apps first by slug, then the project level.
  const tier = (d: Destination): number => (d === null ? 1 : d === undefined ? 2 : 0);
  const sorted = [...stored].sort(
    ([a], [b]) => tier(a) - tier(b) || String(a).localeCompare(String(b)),
  );
  for (const [destination, n] of sorted) {
    const what = (
      [
        [n.source_map, 'source map'],
        [n.source, 'source'],
      ] as const
    )
      .filter(([count]) => count > 0)
      .map(([count, noun]) => plural(count, noun))
      .join(', ');
    lines.push(`${what} -> release ${release}${whereOf(destination)}`);
    if (destination === null) {
      lines.push('  to store them for one app, pass --app <slug> or use a token bound to the app');
    }
  }
  return lines;
}

export async function upload(config: Config, files: UploadFile[], io: Io): Promise<number> {
  const counts: Record<Outcome, number> = { uploaded: 0, skipped: 0, failed: 0 };
  const stored = new Map<Destination, Record<UploadFile['kind'], number>>();
  let next = 0;
  let aborted: Abort | undefined;

  const worker = async (): Promise<void> => {
    while (!aborted && next < files.length) {
      const file = files[next++];
      try {
        const { outcome, destination } = await uploadOne(config, file, io);
        counts[outcome]++;
        if (outcome === 'uploaded') {
          const n = stored.get(destination) ?? { source_map: 0, source: 0 };
          n[file.kind]++;
          stored.set(destination, n);
        }
      } catch (error) {
        if (error instanceof Abort) {
          aborted ??= error;
        } else {
          io.err(`failed    ${file.name}  ${(error as Error).message}`);
          counts.failed++;
        }
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, files.length) }, worker));

  if (aborted) {
    io.err(`aborted: ${aborted.message}`);
    return 1;
  }
  for (const line of destinationLines(config.release, stored)) io.out(line);
  io.out(
    `${String(counts.uploaded)} uploaded, ${String(counts.skipped)} skipped, ${String(counts.failed)} failed (release ${config.release})`,
  );
  return counts.failed > 0 ? 1 : 0;
}

export async function run(
  argv: string[],
  env: Record<string, string | undefined>,
  io: Io,
): Promise<number> {
  if (argv.length === 0 || argv.includes('--help') || argv.includes('-h')) {
    io.out(HELP);
    return argv.length === 0 ? 2 : 0;
  }

  let config: Config;
  try {
    config = resolveConfig(argv, env);
  } catch (error) {
    if (!(error instanceof UsageError)) throw error;
    io.err(`argos-sourcemaps: ${error.message}\n\n${HELP}`);
    return 2;
  }

  // Defense in depth: nothing we print should ever carry the token, even echoed back.
  const mask = (line: string): string =>
    config.token ? line.split(config.token).join('***') : line;
  const safe: Io = {
    ...io,
    out: (l) => {
      io.out(mask(l));
    },
    err: (l) => {
      io.err(mask(l));
    },
  };

  let files: UploadFile[];
  try {
    files = await collect(config.dirs, config.includeSources);
  } catch (error) {
    safe.err(`argos-sourcemaps: ${(error as Error).message}`);
    return 2;
  }
  if (files.length === 0) {
    safe.err('no .map files found; is the build emitting source maps?');
    return 1;
  }

  if (config.dryRun) {
    for (const file of files) {
      safe.out(`would upload  ${file.name}  ${formatSize(file.size)}  ${file.kind}`);
    }
    const app = config.component ? ` app ${config.component}` : '';
    safe.out(
      `${String(files.length)} files for release ${config.release} to ${config.api} project ${config.project}${app} (dry run)`,
    );
    return 0;
  }
  return upload(config, files, safe);
}
