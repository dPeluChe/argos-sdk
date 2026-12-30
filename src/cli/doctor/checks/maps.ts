import { configured, factsOf, isCode, releaseOf, type Facts } from '../facts.js';
import { at, ok, type Context, type Finding } from '../finding.js';
import type { App } from '../repo.js';
import { quoted, type Source } from '../source.js';

const BUNDLER =
  /^(?:next|nuxt|vite|astro|webpack|react-scripts|rollup|@rspack\/core|parcel|@sveltejs\/kit)$/;

/** A build of one of them in a script, a Dockerfile or a workflow. */
const BUILDS =
  /\b(?:next|nuxt|vite|astro|webpack|react-scripts|rspack|parcel|rsbuild)\s+(?:build|generate)\b|["\s&;](?:webpack|rollup)\s+(?:-|["&]|$)/gm;

const SETTING =
  /(?:\b(?:sourcemap|productionBrowserSourceMaps|devtool)\b\s*[:=](?!=)|--sourcemap\b[= ]?)\s*([^,;\n]*)|[{,]\s*sourcemap\s*(?=[,}])/g;
type Upload = ReturnType<typeof configured>[number];

/** Its command in one piece, and not only its name. */
const UPLOAD_COMMAND = /\bupload\b/;
const UPLOAD =
  /(?:argos-sourcemaps|@argos\/browser\/dist\/cli\/sourcemaps)(?:\.js)?[\s'"`,[\]\\]*\bupload\b|sentry-cli\b[^\n]*\bsourcemaps|\bsentry(?:Vite|Webpack|Rollup|Esbuild)Plugin\b|\bwithSentryConfig\b/g;
/** The command by name, with its `upload` out of sight or missing. */
const NAMED = /argos-sourcemaps|@argos\/browser\/dist\/cli\/sourcemaps/g;
/** The text names a file without running it: an echo, or a COPY that keeps its name. */
function isShown({ text }: Source, index: number): boolean {
  const end = text.indexOf('\n', index);
  const before = text.slice(text.lastIndexOf('\n', index) + 1, index);
  const rest = text.slice(index, end < 0 ? undefined : end).trim();
  if (/^\s*(?:COPY|ADD)\s/.test(before)) {
    const [file, to = '.'] = rest.split(/\s+/);
    return /[./]$/.test(to) || to.split('/').at(-1) === file.split('/').at(-1);
  }
  return /(?:^|[;&|"'`(])\s*(?:RUN\s+)?(?:echo|printf|cat|ls|chmod)\s[^;&|]*$/.test(before);
}

/** `find dist -name '*.map' -delete`, `rm dist/*.map` or rimraf; a script does it in two places. */
const REMOVES =
  /\.map\b.{0,300}-delete|\b(?:rm|rimraf)\b.{0,300}\.map\b|filesToDeleteAfterUpload|deleteSourcemapsAfterUpload/;

function removes(app: App): boolean {
  return app.build.some(
    (file) =>
      REMOVES.test(isCode(file) ? file.bare : file.text) ||
      (isCode(file) &&
        /\.map['"`]/.test(file.text) &&
        /\b(?:rm|rimraf|unlink)(?:Sync)?\(/.test(file.text)),
  );
}

/** webpack.dev.config.js: the file, and not a folder called dev-portal. */
const DEVELOPMENT = /[.-]dev(?:elopment)?\b[^/]*$/;

/** no: nothing asks for them. unsure: the config talks about them in a way we do not read. */
type Emits = 'no' | 'unsure' | 'hidden' | 'public';

function emits(app: App): { how: Emits; where: string[] } {
  const all = configured(app.build, SETTING)
    .filter(({ source }) => !DEVELOPMENT.test(source.path))
    .map(({ source, where, match }) => ({
      source,
      where,
      value: match.at(1)?.trim() ?? '',
      // `{ sourcemap }` says nothing of its value.
      shorthand: /^[{,]/.test(match[0]),
    }));
  const on = all.filter(
    ({ value, shorthand }) =>
      !shorthand && !/^(?:(?:false|0|undefined|['"]false)\b|['"]eval)/.test(value),
  );
  const where = on.map((setting) => setting.where);
  if (on.length > 0) {
    const open = on.some(({ value }) => /^(?:true|['"])/.test(value) && !value.includes('hidden'));
    return { how: open ? 'public' : 'hidden', where };
  }
  // The wrapper of Sentry for Next.js turns them on, and Create React App always writes them.
  const wrapped = configured(app.build, /\bwithSentryConfig\s*\(/g);
  const disabled = wrapped.some(({ source }) => /\bdisable\s*:/.test(source.bare));
  if (disabled) return { how: 'unsure', where: [] };
  if (wrapped.length > 0) return { how: 'hidden', where: wrapped.map((found) => found.where) };
  if ('react-scripts' in app.deps && all.length === 0) {
    const off = configured(app.build, /GENERATE_SOURCEMAP\s*[=:]\s*['"]?false/g).length > 0;
    return { how: off ? 'no' : 'public', where: [] };
  }
  const settled = new Set(all.map(({ source }) => source));
  const vague =
    all.some(({ shorthand }) => shorthand) ||
    app.build.some(
      (file) =>
        isCode(file) &&
        !DEVELOPMENT.test(file.path) &&
        !settled.has(file) &&
        /source-?map|devtool/i.test(file.bare),
    );
  return { how: vague ? 'unsure' : 'no', where };
}

/** In a monorepo a shared workflow can build or upload another app and not this one. */
function isOurs(app: App, { source, match }: ReturnType<typeof configured>[number]): boolean {
  if (app.home === '.') return true;
  const inside =
    app.label === '.' ? !source.path.startsWith('../') : source.path.startsWith(`${app.label}/`);
  if (inside) return true;
  const near = source.text.slice(Math.max(0, match.index - 400), match.index + 400);
  const words = near.replace(/--[\w-]+/g, ' ').split(/[^\w.-]+/);
  return words.includes(app.home.split('/').at(-1) ?? app.home);
}

const LOOSE_SCRIPT = /\.sh$|(?:^|\/)scripts\/.*\.[cm]?[jt]s$/;
/** What a person or a platform starts by its name. A suffix, as in build:maps, needs a caller. */
const STARTED =
  /^(?:(?:pre|post)?(?:build|deploy|release|publish|ship|ci|install|pack|prepare)(?:[:-](?:prod|production|staging|web|all|ci|docker))?|(?:vercel|now|gcp)-build|heroku-(?:pre|post)build)$/;

/** A Dockerfile, a workflow or a config runs by itself; a script, when something that runs names it. */
function isRun(app: App, file: Source, offset: number, seen = new Set<string>()): boolean {
  const scripts = file.path.endsWith('package.json');
  if (!scripts && !LOOSE_SCRIPT.test(file.path)) return true;
  const line = file.text.slice(file.text.lastIndexOf('\n', offset) + 1, offset);
  const step = scripts
    ? [...line.matchAll(/"([\w:.-]+)"\s*:/g)].at(-1)?.[1]
    : file.path
        .split('/')
        .at(-1)
        ?.replace(/\.\w+$/, '');
  if (step === undefined || STARTED.test(step)) return true;
  if (seen.has(step)) return false;
  seen.add(step);
  // npm runs premaps and postmaps around maps.
  const around = /^(?:pre|post)(.+)$/.exec(step)?.[1];
  const names = [step, ...(around && file.text.includes(`"${around}"`) ? [around] : [])];
  const family = /^(.+:)[^:]+$/.exec(step)?.[1];
  const spelled = [...names.map(quoted), ...(family ? [`${quoted(family)}\\*`] : [])].join('|');
  const suffix = scripts ? '(?![\\w:.-]|"\\s*:)' : '(?:\\.\\w+)?(?![\\w-])';
  const word = new RegExp(`(?<![\\w.-])(?:${spelled})${suffix}`, 'g');
  return configured(app.build, word).some(
    ({ source, match }) =>
      (source !== file || scripts) &&
      !isShown(source, match.index) &&
      isRun(app, source, match.index, seen),
  );
}

const nameOf = (text: string | undefined): string | undefined =>
  /^['"`]?([\w./-]+@)/.exec(text ?? '')?.[1];

/** none: the upload gives no release. unread: it comes from where this does not look. */
function uploadedAs(app: App, { source, match }: Upload): string {
  const text = isCode(source) ? source.bare : source.text;
  const given = /--release\b['"`,=\s\\]*([^\s'"`,\])]+)/.exec(
    text.slice(match.index, match.index + 400),
  )?.[1];
  if (given === undefined) {
    const apart = !UPLOAD_COMMAND.test(match[0]);
    const files = apart ? app.build : [source];
    const elsewhere =
      files.some((file) => /--release\b/.test(isCode(file) ? file.bare : file.text)) ||
      configured(app.build, /\bARGOS_RELEASE\b/g).length > 0;
    return elsewhere || !match[0].includes('argos') ? 'unread' : 'none';
  }
  const variable = /^\$?\{?([A-Za-z_]\w*)\}?$/.exec(given)?.[1];
  const assigned =
    variable === undefined
      ? given
      : new RegExp(`(?<![\\w$.-])${variable}\\s*[:=]\\s*(['"\`]?[\\w./-]+@)`).exec(text)?.[1];
  return nameOf(assigned) ?? 'unread';
}

/** Maps uploaded as other@1 serve no error of web@1. Only names written in both places compare. */
function releaseName(app: App, facts: Facts, uploads: Upload[]): Finding[] {
  const calls = [...facts.init, ...facts.sentryBrowser, ...facts.sentryServer];
  const given = uploads.map((upload) => uploadedAs(app, upload));
  const where = [...uploads.map((upload) => upload.where), ...calls.map(at)];
  if (given.length > 0 && given.every((name) => name === 'none')) {
    return [
      {
        id: 'maps-release',
        level: 'check',
        title: 'Give the upload of the source maps its release',
        why: 'No --release is in sight, and the command stops without one. Fine if ARGOS_RELEASE is set where it runs.',
        where,
        fix: '--release "<the release given to init>"',
        readme: 'source-maps',
      },
    ];
  }
  const names = new Set(calls.map((call) => nameOf(releaseOf(app, call))));
  names.delete(undefined);
  // Another app can upload next to this one: one that matches, or cannot be read, is enough.
  const matches = given.some((name) => name === 'unread' || names.has(name));
  if (names.size === 0 || given.length === 0 || matches) return [];
  return [
    {
      id: 'maps-release',
      level: 'check',
      title: 'Upload the source maps under the release that init() gives',
      why: `The upload says ${given.filter((name) => name !== 'none').join(', ')} and the app says ${[...names].join(', ')}: maps of another release are never used.`,
      where,
      readme: 'source-maps',
    },
  ];
}

/** Written as one command, or put together from its name and an 'upload' somewhere else. */
function uploadsIn(app: App): Upload[] {
  const whole = configured(app.build, UPLOAD);
  const apart = app.build.some((file) => isCode(file) && /(['"`])upload\1/.test(file.bare));
  if (whole.length > 0 || !apart) return whole;
  return configured(app.build, NAMED).filter(({ source, match }) => {
    const line = source.text.slice(source.text.lastIndexOf('\n', match.index) + 1, match.index);
    return isCode(source) && !/\bconsole\.|\[$/.test(line);
  });
}

export function mapChecks({ app }: Context): Finding[] {
  const facts = factsOf(app);
  const bundled = Object.keys(app.deps).some((name) => BUNDLER.test(name));
  const captures = [...facts.sentryBrowser, ...facts.sentryServer];
  if (captures.length === 0) return [];
  const builds = configured(app.build, BUILDS).some((build) => isOurs(app, build));
  // A server can have a bundler among its tools and never build with it.
  const page = facts.init.length > 0 || facts.sentryBrowser.length > 0;
  if (!bundled || (!builds && !page)) {
    return serverMaps(app, facts.sentryServer.map(at));
  }

  const { how, where } = emits(app);
  const found = uploadsIn(app);
  const uploads = found.filter((upload) => isOurs(app, upload));
  // Without a build in sight, or with one we half understand, it is a question and not a fault.
  const level = builds ? 'todo' : 'check';
  const config = app.build.find(
    (f) => /\.config\.[cm]?[jt]s$/.test(f.path) && !DEVELOPMENT.test(f.path),
  )?.path;
  const findings: Finding[] = [];
  if (how === 'no' || how === 'unsure') {
    findings.push({
      id: 'maps-build',
      level: how === 'no' && found.length === 0 ? level : 'check',
      title: 'Write source maps in the production build',
      why: 'Without them an error says main.a1b2.js:1:48213 instead of your file and line.',
      ...(config !== undefined && { where: [config] }),
      fix: facts.next
        ? 'productionBrowserSourceMaps: true'
        : "build: { sourcemap: 'hidden' } in Vite (Astro: inside vite), devtool: 'hidden-source-map' in webpack",
      readme: 'source-maps',
    });
  }
  const named = found.length === 0 ? configured(app.build, NAMED) : [];
  if (named.length > 0) {
    findings.push({
      id: 'maps-upload',
      level: 'check',
      title: 'Make sure the source maps are uploaded',
      why: 'argos-sourcemaps is named here, and its upload command is not in sight.',
      where: named.map((entry) => entry.where),
      readme: 'source-maps',
    });
  } else if (uploads.length === 0) {
    findings.push({
      id: 'maps-upload',
      level: found.length === 0 ? level : 'check',
      title: 'Upload the source maps to Argos after the build and before the deploy',
      why:
        found.length === 0
          ? 'No upload was found in package.json, scripts/, a Dockerfile or .github/workflows.'
          : `There is an upload, and it does not name ${app.home}.`,
      ...(found.length > 0 && { where: found.map((upload) => upload.where) }),
      fix: `ARGOS_UPLOAD_TOKEN from a secret, then: npx --no-install argos-sourcemaps upload --release "<the release given to init>" --api <Argos API> --dsn "$ARGOS_DSN" --app <slug> ${facts.next ? '.next' : 'dist'}`,
      readme: 'source-maps',
    });
  }
  findings.push(...releaseName(app, facts, uploads));
  if (how === 'no' || how === 'unsure') return findings;
  const run = uploads.find(({ source, match }) => isRun(app, source, match.index));
  if (run !== undefined) {
    findings.push(
      ok(
        'maps-upload',
        `source maps are written and uploaded (${run.where})${uploadedAs(app, run) === 'unread' ? '; the release they go under was not read' : ''}`,
      ),
    );
  } else if (uploads.length > 0) {
    findings.push({
      id: 'maps-upload',
      level: 'check',
      title: 'Run the upload of the source maps in every deploy',
      why: 'The script is there, and nothing in the files this command reads calls it.',
      where: uploads.map((upload) => upload.where),
      readme: 'source-maps',
    });
  }
  if (!removes(app)) {
    // Its wrapper deletes them by itself after the upload.
    const wrapped = uploads.some(({ match }) => match[0] === 'withSentryConfig');
    const quiet = wrapped ? 'optional' : 'check';
    findings.push({
      id: 'maps-public',
      level: how === 'public' ? 'todo' : quiet,
      title: 'Delete the .map files once they are uploaded',
      why: 'They hold your original source: whoever guesses their address can read it.',
      ...(where.length > 0 && { where }),
      fix: `find ${facts.next ? '.next' : 'dist'} -name '*.map' -delete, after the upload`,
      readme: 'source-maps',
    });
  }
  return findings;
}

/** Compiled with tsc or a bundler and no framework: readable without maps, only misplaced. */
function serverMaps(app: App, where: string[]): Finding[] {
  const compiled = /"(?:build|compile)"\s*:\s*"[^"]*\b(?:tsc|tsup|esbuild|swc|rollup|ncc)\b/;
  const pkg = app.build.find((f) => compiled.test(f.text));
  if (pkg === undefined || uploadsIn(app).length > 0) return [];
  return [
    {
      id: 'maps-server',
      level: 'optional',
      title: 'Upload the source maps of the compiled server',
      why: 'Its errors name the compiled file and line, not the TypeScript ones.',
      where: [pkg.path, ...where],
      readme: 'source-maps',
    },
  ];
}
