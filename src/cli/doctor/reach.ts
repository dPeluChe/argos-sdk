import { posix } from 'node:path';
import { calls, configured, dependsOn, importsFrom } from './facts.js';
import { SDK, type App } from './repo.js';
import { functionAround, quoted, type Options, type Source } from './source.js';

/** Files a framework, a page or a bundler loads by their name. */
const ENTRY =
  /(?:^|\/)(?:(?:main|index|app|_app|_layout|application|sentry\.client\.config|client|root|layout|page|template|providers?|not-found|404|(?:_|global-)?error)\.\w+|(?:\+|instrumentation|hooks\.|gatsby-|entry[.-])[^/]*|[^/]*\.(?:vue|svelte|astro|html))$/i;
/** Those whose exports a framework calls; an index or a main only runs. */
const CALLED =
  /(?:^|\/)(?:(?:_app|_layout|root|layout|page|template)\.\w+|(?:\+|instrumentation|hooks\.|gatsby-|entry[.-]|middleware)[^/]*)$/;
/** And by their folder, which in a plain Vite app is only a folder. */
const ROUTED = /(?:^|\/)(?:app|plugins|pages|routes|boot|middleware)\/.*$/;
/** In app/ of Next.js only these names; the rest has to be imported. */
const NEXT_APP =
  /(?:^|\/)app\/(?:.*\/)?(?:page|layout|template|loading|default|route|not-found|(?:global-)?error|forbidden|unauthorized)\.\w+$/;
const NEXT_REST = /(?:^|\/)(?:pages|middleware)\/.*$/;
/** Nuxt imports by itself what these folders export. */
const NUXT = /(?:^|\/)(?:composables|utils)\/.*$/;
const ROUTES_BY_FILE =
  /^(?:next|nuxt|astro|gatsby|quasar|vike|vite-plugin-(?:pages|ssr)|unplugin-vue-router|expo-router|@sveltejs\/kit|@(?:remix-run|react-router|redwoodjs|analogjs)\/.*|@tanstack\/.*(?:router|start).*)$/;
/** A template names a function inside a string, which the mask hides. */
const TEMPLATE = /\.(?:vue|svelte|astro|html)$/;
/** Called by the framework, wherever they are. */
const HOOKS =
  /^(?:load|loader|action|clientLoader|clientAction|register|setup|bootstrap|onClientEntry|getRouter|Component|ErrorBoundary|HydrateFallback|Layout)$/;
/** Types are gone when the code runs. */
const TYPES =
  /\b(?:import|export)\s+type\s+(?!from\b)(?:(?!\b(?:import|export)\b)[^;'"`=])*?\bfrom\s*(['"])[^'"\n]*\1|\btypeof\s+import\s*\([^)]*\)/g;
const CLAUSE = /\b(?:import|export)\s*(?:type\s*)?\{[^{}]*\}/g;
/** Tailwind names folders to read their classes, not to run them. */
const CONFIG = /\.config\.\w+$/;

const bare = (path: string): string => path.replace(/\.\w+$/, '');
/** The bundler of Expo picks argos.web.ts for './argos'. */
const target = (path: string): string => bare(path).replace(/\.(?:web|native|ios|android)$/, '');

/** It names an installed package, which can end in the same word as a file. */
const isPackage = (app: App, spec: string): boolean =>
  (/^(?:@[^/]+\/)?[^/]+/.exec(spec)?.[0] ?? spec) in app.deps || /^@(?:argos|sentry)\//.test(spec);

function isRouted(app: App, path: string): boolean {
  if ('next' in app.deps) return NEXT_APP.test(path) || NEXT_REST.test(path);
  if ('nuxt' in app.deps && NUXT.test(path)) return true;
  if (/(?:^|\/)router\.\w+$/.test(path)) return dependsOn(app, /^@tanstack\/.*-start$/);
  return ROUTED.test(path) && dependsOn(app, ROUTES_BY_FILE);
}
const isEntry = (app: App, path: string): boolean => ENTRY.test(path) || isRouted(app, path);

/** Whether a text written in one file can be the address of another, with or without extension. */
function names(spec: string, from: string, path: string): boolean {
  const wanted = target(path);
  const said = spec.replace(/\?.*$/, '');
  const same = (test: (text: string) => boolean): boolean => test(said) || test(bare(said));
  if (/^\.\.?\//.test(said)) {
    const base = posix.dirname(from);
    return same((text) => posix.join(base, text) === wanted);
  }
  // An alias, a base folder or a script tag: the end of the path has to be the same.
  const tail = (text: string): boolean => `/${wanted}`.endsWith(`/${text}`);
  return same((text) => tail(text.replace(/^\//, '')) || tail(text.replace(/^[^/]*\//, '')));
}

function isImported(app: App, { path }: Source): boolean {
  // A shared package is loaded by its own name, and the app depends on it.
  const shared = app.parts.some((dir) => path.startsWith(`${dir}/`));
  if (shared || path.startsWith('../') || isEntry(app, path)) return true;
  const name = posix.basename(target(path));
  const file = quoted(name);
  const written = new RegExp(
    `(\\b(?:from|import|require)\\b[\\s(]*)?['"\`]([^'"\`\\s]*(?<![\\w.-])${file}(?:\\.\\w+)?(?:\\?[^'"\`\\s]*)?)['"\`]`,
    'g',
  );
  const folder = quoted(path.split('/').at(-2) ?? '');
  // import.meta.glob and the like load a folder without naming its files.
  const glob = new RegExp(`(?<![\\w.-])${folder}/(?:\\*|\\$\\{)`);
  const built = new RegExp(`[\\w@./-]*(?<![\\w.-])${file}\\.\\w+(?![\\w-])`, 'g');
  return (
    app.sources.some((source) => {
      if (source.path === path) return false;
      if (folder !== '' && !CONFIG.test(source.path) && glob.test(source.text)) return true;
      if (!source.text.includes(name)) return false;
      return [...source.bare.replace(TYPES, '').matchAll(written)].some(([, imports, spec]) => {
        // A lone word is an address only where something is imported.
        if (!imports && !/[/.]/.test(spec)) return false;
        if (isPackage(app, spec)) return `/${target(path)}`.endsWith(`/${bare(spec)}`);
        // A config can sit in a folder and name files from the root.
        const fromRoot = CONFIG.test(source.path) && names(spec.replace(/^[./]+/, ''), '', path);
        return fromRoot || names(spec, source.path, path);
      });
    }) ||
    configured(app.build, built).some(({ match }) =>
      names(match[0].replace(/^(?:\.\/)+/, ''), '', path),
    )
  );
}

/** Every place that uses a name, clauses of import and export and its declaration aside. */
function sites(source: Source, name: string): number[] {
  if (!source.text.includes(name)) return [];
  // Under another name it cannot be told apart, so it counts as used.
  const text = source.masked.replace(CLAUSE, (clause) =>
    /\bas\b/.test(clause) || (CALLED.test(source.path) && clause.startsWith('export'))
      ? clause
      : ' '.repeat(clause.length),
  );
  const word = new RegExp(`(?<![\\w$])${quoted(name)}(?![\\w$])`, 'g');
  return [...text.matchAll(word)]
    .map(({ index }) => index)
    .filter(
      (at) => !/\b(?:function\s*\*?|const|let|var)\s+$/.test(text.slice(Math.max(0, at - 20), at)),
    );
}

/** The function around a place, unless a framework calls it. */
function holder(app: App, source: Source, offset: number): string | undefined {
  const name = functionAround(source, offset);
  if (name === undefined || HOOKS.test(name)) return undefined;
  if (!CALLED.test(source.path) && !isRouted(app, source.path)) return name;
  const exported = new RegExp(`\\bexport\\s[^\\n;=(]*(?<![\\w$])${quoted(name)}(?![\\w$])`);
  return exported.test(source.masked) ? undefined : name;
}

const LOADS = /\b(?:from|import|require)\b[\s(]*(['"`])([^'"`\s]+)\1/g;

/** What holds a whole module: a namespace, or the name that receives a dynamic import. */
const WHOLE =
  /\bimport\s*\*\s*as\s+([\w$]+)|\bimport\s*\([^()]*\)\s*\.then\(\s*(?:async\s+)?\(?\s*([\w$]+)|\b(?:const|let|var)\s+([\w$]+)\s*=\s*await\s+import\b/g;

/** Uses of a function in another file: one that loads its module, imports its name or has it as a member. */
function borrowed(app: App, file: Source, name: string, home: Source): number[] {
  if (!file.text.includes(name)) return [];
  // Nuxt imports what a composable exports without saying so.
  if ('nuxt' in app.deps) return sites(file, name);
  const loads = [...file.bare.matchAll(LOADS)];
  if (loads.some(([, , spec]) => names(spec, file.path, home.path))) return sites(file, name);
  // Through a barrel only the name is the same.
  const word = new RegExp(`(?<![\\w$])${quoted(name)}(?![\\w$])`);
  const clauses = file.masked.match(/\bimport\b[^;'"()]*\bfrom\b/g) ?? [];
  if (clauses.some((clause) => word.test(clause))) return sites(file, name);
  // Not called on the spot, range.start is any field: only one of a whole module counts.
  const whole = [...file.masked.matchAll(WHOLE)].map(([, as, then, awaited]) =>
    quoted(as || then || awaited),
  );
  const field =
    whole.length > 0 ? `|(?<=(?<![\\w$.])(?:${whole.join('|')}))\\.${quoted(name)}(?![\\w$])` : '';
  const member = new RegExp(`\\.\\s*${quoted(name)}\\s*(?:\\?\\.\\s*)?\\(${field}`, 'g');
  return [...file.masked.matchAll(member)].map(({ index }) => index);
}

/** The function around a place when no chain of callers leaves the functions of the repo. */
function unreached(app: App, source: Source, offset: number): string | undefined {
  const first = holder(app, source, offset);
  if (first === undefined) return undefined;
  // It grows while it is walked: each function of each file is looked at once.
  const waiting = new Map([[`${source.path} ${first}`, { home: source, name: first }]]);
  for (const { home, name } of waiting.values()) {
    const word = new RegExp(
      `(?<![\\w$])(?<!\\b(?:function|const|let)\\s+)${quoted(name)}(?![\\w$])`,
    );
    for (const file of app.sources) {
      if (TEMPLATE.test(file.path)) {
        if (word.test(file.text)) return undefined;
        continue;
      }
      for (const at of file === home ? sites(file, name) : borrowed(app, file, name, home)) {
        const caller = holder(app, file, at);
        if (caller === undefined) return undefined;
        waiting.set(`${file.path} ${caller}`, { home: file, name: caller });
      }
    }
  }
  return first;
}

/** Why a call may never run: nothing imports its file, or nothing calls its function. */
export function idle(app: App, source: Source, offset: number): string | undefined {
  if (!isImported(app, source)) return `nothing here imports ${source.path}`;
  const name = unreached(app, source, offset);
  return name === undefined
    ? undefined
    : `it is inside ${name}(), and nothing that runs calls that`;
}

/** Where notFound() of the SDK is used, also through a module that only passes it on. */
export function notFoundUses(app: App): Pick<Options, 'source' | 'offset'>[] {
  const direct = calls(app, SDK, 'notFound');
  if (direct.length > 0) return direct;
  const locals = new Map(
    importsFrom(app, SDK).map((entry) => [entry.source, entry.names.get('notFound')]),
  );
  return (
    app.sources
      // Next.js has a notFound() of its own, which reports nothing.
      .filter((source) => !/\bnotFound\b[^;'"]*from\s*['"]next\//.test(source.bare))
      .flatMap((source) =>
        sites(source, locals.get(source) ?? 'notFound').map((offset) => ({ source, offset })),
      )
  );
}
