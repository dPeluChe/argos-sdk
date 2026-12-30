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

/** A framework calls what these files export. */
const ENTRY = /(?:^|\/)(?:instrumentation|hooks\.|gatsby-|entry[.-])[^/]*$/;

/** The function that holds this call when nothing in the app names it again. */
export function neverCalled(app: App, call: Options): string | undefined {
  if (ENTRY.test(call.source.path)) return undefined;
  const name = functionAround(call.source, call.offset);
  if (name === undefined) return undefined;
  const word = new RegExp(`(?<![\\w$])${quoted(name)}(?![\\w$])`, 'g');
  const clause = /\b(?:import|export)\s*(?:type\s*)?\{[^{}]*\}|\bimport\s+[\w$]+\s+from\b/g;
  const named = app.sources.some((source) => {
    if (!source.text.includes(name)) return false;
    // Under another name it cannot be told apart, so it counts as called.
    const plain = (text: string): string => (/\bas\b/.test(text) ? text : '');
    const found = source.masked.replace(clause, plain).match(word)?.length ?? 0;
    return found > (source === call.source ? 1 : 0);
  });
  return named ? undefined : name;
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
