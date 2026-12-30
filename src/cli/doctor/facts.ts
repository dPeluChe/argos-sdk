import { posix } from 'node:path';
import { SDK, type App } from './repo.js';
import {
  appears,
  callsOf,
  functionAround,
  lineOf,
  mentions,
  quoted,
  type Import,
  type Options,
  type Source,
} from './source.js';

const WEB = /^(?:next|nuxt|vite|astro|react-dom|vue|svelte|@angular\/core|react-scripts|webpack)$/;
const SERVER =
  /^(?:next|nuxt|express|fastify|hono|koa|@nestjs\/core|@hapi\/hapi|@sentry\/(?:node|bun|nextjs|nestjs))$/;
const ROUTER =
  /^(?:next|nuxt|react-router(?:-dom)?|vue-router|@tanstack\/react-router|wouter|@angular\/router)$/;
const NODE_SENTRY = /^@sentry\/(?:node|bun|deno|nestjs|aws-serverless|google-cloud-serverless)/;
/** They start Sentry from the config of the framework, or a script tag does. */
const SENTRY_ELSEWHERE = /@sentry\/(?:astro|nuxt|sveltekit|gatsby)\b|\bsentry-cdn\.com\b/;

const dependsOn = (app: App, pattern: RegExp): boolean =>
  Object.keys(app.deps).some((name) => pattern.test(name));

export type State = 'on' | 'off' | 'unknown';

export function importsFrom(app: App, module: string): Import[] {
  return app.imports.filter((entry) => entry.module === module);
}

export function calls(app: App, module: string, name: string): Options[] {
  return importsFrom(app, module).flatMap((entry) => callsOf(entry, name));
}

/** Imported and never named again is not used. Unknown when it goes where we do not follow. */
export function uses(app: App, module: string, ...names: string[]): State {
  const from = importsFrom(app, module);
  const used = from.some(
    (entry) =>
      !entry.opaque && names.some((n) => appears(entry, n) || callsOf(entry, n).length > 0),
  );
  if (used) return 'on';
  const hidden = from.some(
    (entry) => entry.opaque || names.some((n) => entry.names.has(n) && mentions(entry, n)),
  );
  return hidden ? 'unknown' : 'off';
}

/** Files a framework, a page or a bundler loads by their name or their folder. */
const ENTRY =
  /(?:^|\/)(?:(?:main|index|app|_app|_layout|application|sentry\.client\.config|client|root|layout|page|template|providers?)\.\w+|(?:\+|instrumentation|hooks\.|gatsby-|entry[.-])[^/]*|(?:plugins|pages|routes|boot|middleware)\/.*|[^/]*\.(?:vue|svelte|astro|html))$/i;
/** A template names a function inside a string, which the mask hides. */
export const TEMPLATE = /\.(?:vue|svelte|astro|html)$/;
/** Called by the framework, wherever they are. */
const HOOKS = /^(?:load|loader|clientLoader|register|setup|bootstrap|onClientEntry)$/;

const count = (text: string, pattern: RegExp): number => text.match(pattern)?.length ?? 0;

function isImported(app: App, { path }: Source): boolean {
  // A shared package is loaded by its own name, and the app depends on it.
  const shared = app.label !== '.' && !path.startsWith(`${app.label}/`);
  if (shared || path.startsWith('../') || ENTRY.test(path)) return true;
  const plain = posix.basename(path).replace(/\.\w+$/, '');
  const file = quoted(plain);
  const folder = quoted(path.split('/').at(-2) ?? '');
  const named = new RegExp(
    `['"\`][^'"\`\\n]*(?<![\\w.-])${file}(?:\\.\\w+)?(?:\\?[^'"\`\\n]*)?['"\`]`,
  );
  // import.meta.glob and the like load a folder without naming its files.
  const glob = new RegExp(`(?<![\\w.-])${folder}/(?:\\*|\\$\\{)`);
  const built = new RegExp(`(?<![\\w.-])${file}\\.\\w+(?![\\w-])`, 'g');
  return (
    app.sources.some(
      (source) =>
        source.path !== path &&
        ((source.text.includes(plain) && named.test(source.bare)) ||
          (folder !== '' && glob.test(source.text))),
    ) || configured(app.build, built).length > 0
  );
}

/** Why a call may never run: nothing imports its file, or nothing names its function again. */
export function idle(app: App, { source, offset }: Options): string | undefined {
  if (!isImported(app, source)) return `nothing here imports ${source.path}`;
  const name = functionAround(source, offset);
  if (name === undefined || HOOKS.test(name) || /(?:^|\/)\+/.test(source.path)) return undefined;
  const word = new RegExp(`(?<![\\w$])${quoted(name)}(?![\\w$])`, 'g');
  const clause = /\b(?:import|export)\s*(?:type\s*)?\{[^{}]*\}/g;
  const named = app.sources.some((file) => {
    if (!file.text.includes(name)) return false;
    // Under another name it cannot be told apart, so it counts as called.
    const plain = (text: string): string => (/\bas\b/.test(text) ? text : '');
    const text = TEMPLATE.test(file.path) ? file.text : file.masked.replace(clause, plain);
    return count(text, word) > (file === source ? 1 : 0);
  });
  return named ? undefined : `it is inside ${name}(), and nothing here calls that`;
}

export interface Facts {
  next: boolean;
  web: boolean;
  server: boolean;
  router: boolean;
  /** init() of the browser SDK, and Sentry.init on each side. */
  init: Options[];
  sentryBrowser: Options[];
  sentryServer: Options[];
  /** Sentry is here, and may start in a way that shows no Sentry.init. */
  sentryHidden: boolean;
}

export function factsOf(app: App): Facts {
  const sentry = app.imports.filter((entry) => entry.module.startsWith('@sentry/'));
  const started = sentry.flatMap((entry) => callsOf(entry, 'init'));
  const onServer = ({ from }: Options): boolean =>
    NODE_SENTRY.test(from.module) ||
    /(?:^|[/.])(?:server|edge)[/.]|(?:^|\/)instrumentation\.\w+$/.test(from.source.path);
  const init = calls(app, SDK, 'init');
  return {
    next: 'next' in app.deps,
    web: init.length > 0 || dependsOn(app, WEB),
    server: importsFrom(app, `${SDK}/server`).length > 0 || dependsOn(app, SERVER),
    router: dependsOn(app, ROUTER),
    init,
    sentryBrowser: started.filter((call) => !onServer(call)),
    sentryServer: started.filter(onServer),
    sentryHidden:
      sentry.length > 0 || app.sources.some((source) => SENTRY_ELSEWHERE.test(source.text)),
  };
}

/** One option over every call that could set it. */
export function stateOf(options: Options[], key: string): State {
  const values = options.map((o) => o.keys.get(key));
  const off = /^(?:false|undefined|null|0|''|""|``)$/;
  if (values.some((value) => value !== undefined && !off.test(value))) return 'on';
  return options.some((o) => o.open && !o.keys.has(key)) ? 'unknown' : 'off';
}

/** The text of a release, following a constant to where the app writes it; none if it is lost. */
export function releaseOf(app: App, { keys, source }: Options): string | undefined {
  const plain = (text: string | undefined): string | undefined =>
    text?.trim().replace(/!$|\s+as\s+\w+$/, '');
  const value = plain(keys.get('release'));
  if (value === undefined || !/^[\w$]+$/.test(value)) return value;
  const alias = new RegExp(`([\\w$]+)\\s+as\\s+${quoted(value)}(?![\\w$])`).exec(source.bare)?.[1];
  const name = alias ?? value;
  const constant = new RegExp(`\\bconst\\s+${quoted(name)}\\s*(?::[^=]*)?=\\s*([^;\\n]+)`);
  const read = (file: Source): string | undefined =>
    file.text.includes(name) ? plain(constant.exec(file.bare)?.[1]) : undefined;
  const own = alias === undefined ? read(source) : undefined;
  if (own !== undefined) return own;
  const found = new Set(app.sources.filter((file) => file !== source).map(read));
  found.delete(undefined);
  // Two constants of one name: which one it imports is not known here.
  return found.size === 1 ? [...found][0] : undefined;
}

/** Matches of a pattern outside comments, in a script, a Dockerfile, a workflow or a config. */
export function configured(
  files: Source[],
  pattern: RegExp,
): { source: Source; where: string; match: RegExpExecArray }[] {
  return files.flatMap((source) =>
    [...(isCode(source) ? source.bare : source.text).matchAll(pattern)]
      .filter(({ index }) => {
        const line = source.text.slice(source.text.lastIndexOf('\n', index) + 1, index);
        return isCode(source) || !/^\s*#/.test(line);
      })
      .map((match) => ({
        source,
        match,
        where: `${source.path}:${String(lineOf(source, match.index))}`,
      })),
  );
}

/** Where Next.js keeps app/ and pages/, with src/ and the folder of the app: "" for the root. */
export function nextFolders(app: App): {
  app: string | undefined;
  pages: string | undefined;
  /** The one that holds the routes, whichever they are. */
  home: string;
} {
  const folder = (file: RegExp): string | undefined =>
    app.sources
      .map((source) => file.exec(source.path)?.[1])
      .filter((found) => found !== undefined)
      .sort((a, b) => a.length - b.length)
      .at(0);
  const routes = folder(/^(.*\/|)app\/(?:.*\/)?layout\.\w+$/);
  const pages = folder(/^(.*\/|)pages\/(?:_app|index)\.\w+$/);
  return {
    app: routes,
    pages,
    home: routes ?? pages ?? (app.label === '.' ? '' : `${app.label}/`),
  };
}

export const isCode = ({ path }: Source): boolean => /\.[cm]?[jt]s$/.test(path);
