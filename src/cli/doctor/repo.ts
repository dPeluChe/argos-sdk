import { lstat, readFile, readdir, realpath, stat } from 'node:fs/promises';
import { basename, dirname, join, relative, sep } from 'node:path';
import { importsOf, sourceOf, type Import, type Source } from './source.js';

export const SDK = '@argos/browser';
const MAX_BYTES = 2 * 1024 * 1024;
const MAX_FILES = 10_000;
const MAX_DEPTH = 12;
const IGNORED =
  /^(?:\..*|node_modules|bower_components|dist|build|out|coverage|vendor|target|venv|__\w+__|tests?|e2e)$/;
const CODE = /\.(?:[cm]?[jt]sx?|vue|svelte|astro|html)$/;
const NOT_CODE = /\.(?:min\.js|d\.[cm]?ts)$|[.-](?:test|spec|stories)\.\w+$/;
/** Copied as they are, often thousands of files: read after the code. */
const ASSETS = /^(?:public|static|assets)$/;
const SECRETS = /^\.env|\.env(?:\.|$)/i;
/** Where a build is configured or run. */
const BUILD =
  /^(?:Dockerfile.*|.*\.Dockerfile|Makefile|[jt]sconfig[\w.-]*\.json|(?:vite|next|nuxt|webpack|rollup|rspack|astro|svelte|tsup|esbuild)[\w.-]*\.config\.[cm]?[jt]s|\.gitlab-ci\.yml|(?:azure|bitbucket)-pipelines\.yml|Jenkinsfile|manifest\.json|netlify\.toml|vercel\.json|nixpacks\.toml|railway\.\w+|.*\.sh|package\.json)$/;
/** A script, and not the test of one. */
const SCRIPT = /^(?!.*[.-](?:test|spec)\.).*\.(?:sh|[cm]?[jt]s)$/;
const RUNS =
  /^(?:next|nuxt|vite|astro|express|fastify|hono|koa|@nestjs\/core|@remix-run\/.*|react-scripts)$/;
const STARTS = /\b(?:next|nuxt|vite|astro|react-scripts)\b/;
/** A library can be built with vite, or try itself with it: only this proves that it runs. */
const PROOF =
  /\b(?:next|nuxt|astro|react-scripts|nest)\s+(?:dev|start|preview)\b|\b(?:tsx|node|bun)\s+(?:--)?watch\b|\b(?:nodemon|ts-node-dev)\b/;
const COMPILES = /\b(?:tsc|tsup|rollup|esbuild|swc|vite\s+build)\b/;
/** Sentry packages that work at build time and report nothing by themselves. */
const TOOLING = /^@sentry\/(?:cli|types|babel-|bundler-|.*-plugin)/;

type Deps = Record<string, string>;

interface Package {
  dir: string;
  name: string | undefined;
  deps: Deps;
  /** A framework it depends on or starts, and not one it only develops with. */
  runs: boolean;
  /** It runs by itself, even if another package imports it. */
  starts: boolean;
}

export interface App {
  dir: string;
  /** Relative to where the command looked; "." for the same place. */
  label: string;
  /** The same from the root of the git repo, so it does not depend on where the command ran. */
  home: string;
  /** Its own, plus Argos and Sentry when a package of this repo it is built from brings them. */
  deps: Deps;
  /** The folder whose package.json names the SDK: a shared package or the root may do it. */
  sdkIn: string | undefined;
  /** Folders of the other packages of this repo it is built from. */
  parts: string[];
  sources: Source[];
  imports: Import[];
  /** Files that configure, run or ship the build, of the app and of the whole repo. */
  build: Source[];
  installed: string | undefined;
  manager: 'npm' | 'pnpm' | 'yarn' | 'bun';
  /** Code left unread, too large or past the limit: what is not seen may be there. */
  unread: number;
}

export interface Repo {
  apps: App[];
  /** Packages that run something and have neither Argos nor Sentry. */
  others: string[];
}

export async function read(path: string): Promise<string | undefined> {
  if (SECRETS.test(basename(path))) return undefined;
  try {
    // lstat: a link could lead out of the repo.
    const info = await lstat(path);
    return info.isFile() && info.size <= MAX_BYTES ? await readFile(path, 'utf8') : undefined;
  } catch {
    return undefined;
  }
}

async function readPackage(dir: string): Promise<Package | undefined> {
  const text = await read(join(dir, 'package.json'));
  if (text === undefined) return undefined;
  try {
    const parsed = JSON.parse(text) as Record<string, unknown> | null;
    const deps: Deps = {};
    for (const field of ['devDependencies', 'dependencies']) {
      for (const [name, spec] of Object.entries(parsed?.[field] ?? {})) deps[name] = String(spec);
    }
    const name = typeof parsed?.name === 'string' ? parsed.name : undefined;
    const library = ['main', 'module', 'exports', 'types'].some((field) => parsed?.[field]);
    const scripts = Object.entries(parsed?.scripts ?? {}).map(([key, line]) => [key, String(line)]);
    const framed = scripts.some(([, line]) => STARTS.test(line));
    const starts = library
      ? scripts.some(
          ([key, line]) =>
            (/^(?:start|serve)(?::|$)/.test(key) && !COMPILES.test(line)) || PROOF.test(line),
        )
      : framed;
    return { dir, name, deps, runs: framed || has(parsed?.dependencies, RUNS), starts };
  } catch {
    return undefined;
  }
}

interface Listing {
  files: string[];
  dirs: string[];
}

async function list(dir: string): Promise<Listing> {
  try {
    if (!(await lstat(dir)).isDirectory()) return { files: [], dirs: [] };
    const entries = await readdir(dir, { withFileTypes: true });
    const names = (keep: 'isFile' | 'isDirectory'): string[] =>
      entries
        .filter((entry) => entry[keep]())
        .map((entry) => entry.name)
        .sort((a, b) => Number(ASSETS.test(a)) - Number(ASSETS.test(b)) || (a < b ? -1 : 1));
    return { files: names('isFile'), dirs: names('isDirectory') };
  } catch {
    return { files: [], dirs: [] };
  }
}

const reports = (deps: Deps): boolean =>
  SDK in deps ||
  Object.keys(deps).some((name) => name.startsWith('@sentry/') && !TOOLING.test(name));

const has = (deps: unknown, pattern: RegExp): boolean =>
  Object.keys(deps ?? {}).some((name) => pattern.test(name));

/** The directory and the ones above it, up to the root of its git repo, or to `start` without one. */
async function upwards(from: string, start: string): Promise<string[]> {
  const chain: string[] = [];
  for (let dir = from; ; dir = dirname(dir)) {
    chain.push(dir);
    const isRoot = await stat(join(dir, '.git')).then(
      () => true,
      () => false,
    );
    if (isRoot) return chain;
    if (dirname(dir) === dir) return chain.slice(0, Math.max(1, chain.indexOf(start) + 1));
  }
}

async function packagesUnder(dir: string, depth = 0): Promise<Package[]> {
  const pkg = await readPackage(dir);
  const own = pkg === undefined ? [] : [pkg];
  if (depth >= MAX_DEPTH) return own;
  const nested: Package[] = [];
  for (const name of (await list(dir)).dirs) {
    if (!IGNORED.test(name)) nested.push(...(await packagesUnder(join(dir, name), depth + 1)));
  }
  return [...own, ...nested];
}

/** Its version, from the folder npm or the link pnpm leaves in node_modules. */
async function installedIn(chain: string[]): Promise<string | undefined> {
  for (const dir of chain) {
    try {
      const text = await readFile(join(dir, 'node_modules', SDK, 'package.json'), 'utf8');
      const { version } = JSON.parse(text) as { version?: unknown };
      return /^\d+\.\d+\.\d+(?:-[\w.]+)?$/.exec(String(version))?.[0];
    } catch {
      continue;
    }
  }
  return undefined;
}

async function managerOf(chain: string[]): Promise<App['manager']> {
  for (const dir of chain) {
    const { files } = await list(dir);
    if (files.includes('pnpm-lock.yaml')) return 'pnpm';
    if (files.includes('yarn.lock')) return 'yarn';
    if (files.some((name) => /^bun\.lockb?$/.test(name))) return 'bun';
    if (files.includes('package-lock.json')) return 'npm';
  }
  return 'npm';
}

async function buildPaths(chain: string[]): Promise<string[]> {
  const paths: string[] = [];
  const add = async (at: string, keep: RegExp): Promise<void> => {
    const { files } = await list(at);
    paths.push(...files.filter((name) => keep.test(name)).map((name) => join(at, name)));
  };
  for (const dir of chain) {
    const scripts = join(dir, 'scripts');
    await add(dir, BUILD);
    await add(join(dir, '.github/workflows'), /\.ya?ml$/);
    await add(join(dir, '.circleci'), /\.ya?ml$/);
    await add(scripts, SCRIPT);
    for (const name of (await list(scripts)).dirs) {
      if (!IGNORED.test(name)) await add(join(scripts, name), SCRIPT);
    }
  }
  return paths;
}

interface Paths {
  code: string[];
  /** Under public/ and the like: worth a look, and no doubt cast when one is too large. */
  assets: string[];
}

/** The code of a package, without that of another one that is an app by itself. */
async function codePaths(dir: string, apart: Set<string>): Promise<Paths> {
  const paths: Paths = { code: [], assets: [] };
  const walk = async (at: string, kind: keyof Paths, depth: number): Promise<void> => {
    const { files, dirs } = await list(at);
    for (const name of files) {
      if (CODE.test(name) && !NOT_CODE.test(name) && !SECRETS.test(name)) {
        paths[kind].push(join(at, name));
      }
    }
    if (depth >= MAX_DEPTH) return;
    for (const name of dirs) {
      const next = join(at, name);
      if (paths[kind].length > MAX_FILES) return;
      if (IGNORED.test(name) || apart.has(next)) continue;
      await walk(next, ASSETS.test(name) ? 'assets' : kind, depth + 1);
    }
  };
  await walk(dir, 'code', 0);
  return paths;
}

/** What each package of a repo is built from, and which of them are apps. */
function arrange(packages: Package[]) {
  const byName = new Map<string, Package>();
  for (const pkg of packages) {
    const known = pkg.name === undefined ? undefined : byName.get(pkg.name);
    // A template can repeat the name of the real one: the one that reports is meant.
    if (pkg.name !== undefined && (!known || (!reports(known.deps) && reports(pkg.deps)))) {
      byName.set(pkg.name, pkg);
    }
  }
  /** A package with the ones of this repo it is built from, itself first, up to the ones in `stop`. */
  const family = (
    pkg: Package,
    stop = new Set<Package>(),
    seen = new Set<Package>(),
  ): Package[] => {
    if (seen.has(pkg)) return [];
    seen.add(pkg);
    const local = Object.keys(pkg.deps).flatMap((name) => byName.get(name) ?? []);
    return [pkg, ...local.flatMap((next) => (stop.has(next) ? [] : family(next, stop, seen)))];
  };
  const above = (pkg: Package): Package[] =>
    packages.filter((p) => p !== pkg && pkg.dir.startsWith(p.dir + sep) && reports(p.deps));

  const direct = packages.filter((pkg) => family(pkg).some((p) => reports(p.deps)));
  const used = new Set(packages.flatMap((pkg) => family(pkg).slice(1)));
  // A server can export its types to a page and still be an app of its own.
  const alone = (pkg: Package): boolean => !used.has(pkg) || pkg.starts;
  // The root of a monorepo can hold the SDK for the apps below it.
  const inheriting = packages.filter(
    (pkg) => !direct.includes(pkg) && pkg.runs && alone(pkg) && above(pkg).length > 0,
  );
  const apps = direct.filter(alone);
  // Packages that depend on each other are all parts: one of them has to speak for the rest.
  for (const pkg of direct) {
    if (!apps.some((app) => family(app).includes(pkg))) apps.push(pkg);
  }
  const all = new Set([...apps, ...inheriting]);
  const members = new Map(
    [...all].map((pkg) => [
      pkg,
      [...family(pkg, all), ...(inheriting.includes(pkg) ? above(pkg) : [])],
    ]),
  );
  // It only depends on an app that reports: its own code does not.
  for (const [pkg, own] of members) if (!own.some((p) => reports(p.deps))) members.delete(pkg);
  return {
    members,
    inheriting,
    isHolder: (pkg: Package) => !pkg.runs && inheriting.some((app) => above(app).includes(pkg)),
    apart: new Set([...all, ...direct, ...[...members.values()].flat()].map((pkg) => pkg.dir)),
    others: packages.filter((pkg) => pkg.runs && !members.has(pkg) && alone(pkg)),
  };
}

export async function readRepo(directory: string): Promise<Repo> {
  const start = await realpath(directory);
  const shown = (path: string): string => relative(start, path).split(sep).join('/') || '.';
  const packages = await packagesUnder(start);
  const { members, inheriting, isHolder, apart, others } = arrange(packages);
  const load = async (paths: string[]): Promise<Source[]> => {
    const sources: Source[] = [];
    for (const path of paths) {
      const text = await read(path);
      if (text !== undefined) sources.push(sourceOf(shown(path), text));
    }
    return sources;
  };

  // One at a time: a monorepo would otherwise hold all its files in memory at once.
  const apps: App[] = [];
  const silent: Package[] = [];
  for (const pkg of packages) {
    const built = members.get(pkg);
    if (built === undefined) continue;
    const code: string[] = [];
    const assets: string[] = [];
    for (const { dir } of built) {
      if (pkg.dir.startsWith(dir + sep)) continue;
      const paths = await codePaths(dir, apart);
      code.push(...paths.code);
      assets.push(...paths.assets);
    }
    const own = await load(code.slice(0, MAX_FILES));
    const sources = [...own, ...(await load(assets.slice(0, MAX_FILES)))];
    const imports = sources.flatMap(importsOf);
    if (imports.length === 0 && isHolder(pkg)) continue;
    if (imports.length === 0 && inheriting.includes(pkg)) {
      silent.push(pkg);
      continue;
    }
    const deps = { ...pkg.deps };
    for (const [name, spec] of built.flatMap((p) => Object.entries(p.deps))) {
      if (name === SDK || name.startsWith('@sentry/')) deps[name] ??= spec;
    }
    const chain = await upwards(pkg.dir, start);
    const sdkIn = built.find((p) => SDK in p.deps)?.dir;
    apps.push({
      dir: pkg.dir,
      label: shown(pkg.dir),
      home:
        relative(chain.at(-1) ?? pkg.dir, pkg.dir)
          .split(sep)
          .join('/') || '.',
      deps,
      sdkIn: sdkIn === undefined ? undefined : shown(sdkIn),
      parts: built.filter((p) => p !== pkg).map((p) => shown(p.dir)),
      sources,
      imports,
      build: await load(await buildPaths(chain)),
      installed: await installedIn(sdkIn === undefined ? chain : [sdkIn, ...chain]),
      manager: await managerOf(chain),
      unread: code.length - own.length,
    });
  }
  return { apps, others: [...silent, ...others].map((pkg) => shown(pkg.dir)).sort() };
}
