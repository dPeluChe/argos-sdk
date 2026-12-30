import {
  calls,
  configured,
  factsOf,
  importsFrom,
  nextFolders,
  releaseOf,
  stateOf,
  uses,
  type Facts,
  type State,
} from '../facts.js';
import { idle, notFoundUses } from '../reach.js';
import { UNSEEN, at, ok, type Context, type Finding } from '../finding.js';
import { SDK, type App } from '../repo.js';
import { appears, lineOf, mentions, quoted, type Options } from '../source.js';

type Missing = Omit<Finding, 'level'> & { level?: Finding['level'] };

interface Doubt {
  calls: Options[];
  why?: string;
}

/** ok when on, the finding when off; a doubt has an id of its own, so a no to it hides no more. */
function judge(state: State, title: string, missing: Missing, doubt: Doubt): Finding[] {
  if (state === 'on') return [ok(missing.id, title)];
  if (state === 'off') return [{ level: 'todo', ...missing }];
  return [
    {
      id: `${missing.id}${UNSEEN}`,
      level: 'check',
      title: `Confirm by hand: ${title}`,
      why:
        doubt.why ??
        'It comes from a variable, a spread or another module, which this command does not follow.',
      where: doubt.calls.map(at),
    },
  ];
}

/** The first that settles it: one yes is enough, and a doubt weighs more than a no. */
const either = (...states: State[]): State =>
  states.includes('on') ? 'on' : states.includes('unknown') ? 'unknown' : 'off';

function notFoundPage(app: App, next: boolean): string {
  const paths = app.sources.map((source) => source.path);
  const page = paths.find((path) => /(?:^|\/)(?:not-?found|404)(?:page)?\.\w+$/i.test(path));
  if (page !== undefined) return page;
  if (next) {
    const folder = nextFolders(app);
    return folder.app === undefined && folder.pages !== undefined
      ? `${folder.pages}pages/404.tsx (create it)`
      : `${folder.home}app/not-found.tsx (create it)`;
  }
  for (const source of app.sources) {
    const catchAll = /\bpath\s*[=:]\s*\{?\s*['"]\*['"]/.exec(source.text);
    if (catchAll) return `${source.path}:${String(lineOf(source, catchAll.index))}`;
  }
  return "the component of the router's catch-all route (create it)";
}

/** Every call must set it: Sentry and the SDK each send their own. */
function everywhere(
  calls: Options[],
  key: string,
): { state: State; lacking: Options[]; unseen: Options[] } {
  const lacking = calls.filter((call) => stateOf([call], key) === 'off');
  const unseen = calls.filter((call) => stateOf([call], key) === 'unknown');
  return {
    state: lacking.length > 0 ? 'off' : unseen.length > 0 ? 'unknown' : 'on',
    lacking,
    unseen,
  };
}

/** The page sends its events with one init and its errors with another. */
function sameRelease(app: App, calls: Options[]): Finding[] {
  const texts = calls.map((call) => releaseOf(app, call)).filter((text) => text !== undefined);
  const different = new Set(texts.map((text) => text.replace(/['"`]/g, '"')));
  if (different.size < 2) return [];
  const written = texts.every((text) => /^(['"`])[^$]*\1$/.test(text));
  return [
    {
      id: 'release-differs',
      level: written ? 'todo' : 'check',
      title: 'Give init() and Sentry.init the same release',
      why: 'With two names, Argos cannot tie an error to the visits and source maps of its version.',
      where: calls.map(at),
      readme: 'quick-start',
    },
  ];
}

/** What is imported from anywhere but a file of the repo, Sentry aside. */
const PACKAGED = /\bimport\s+([^;'"]*?)\bfrom\s*['"](?![./]|@sentry\/)[^'"\n]+['"]/g;

/** An error keeps its visit only when argosBeforeSend runs on it. */
function hooked(app: App, call: Options): State {
  const value = call.keys.get('beforeSend');
  if (value === undefined) return call.open ? 'unknown' : 'off';
  const local = importsFrom(app, SDK).map((entry) => entry.names.get('argosBeforeSend'));
  const ours = ['argosBeforeSend', ...local].filter((name) => name !== undefined).map(quoted);
  if (new RegExp(`(?<![\\w$])(?:${ours.join('|')})(?![\\w$])`).test(value)) return 'on';
  // What comes from another package can be calling it out of sight.
  const packaged = [...call.source.bare.matchAll(PACKAGED)].some(([, clause]) =>
    (clause.match(/[\w$]+/g) ?? []).some((name) =>
      new RegExp(`(?<![\\w$.])${quoted(name)}(?![\\w$])`).test(value),
    ),
  );
  if (packaged) return 'unknown';
  // Named nowhere in the repo, no hook of its own can be calling it.
  if (!app.sources.some((file) => file.bare.includes('argosBeforeSend'))) return 'off';
  // A hook written here that calls nothing cannot be calling ours.
  return /=>|function/.test(value) &&
    !/[\w$]\s*\(/.test(value.replace(/^\S*function\s*\w*\s*\(/, ''))
    ? 'off'
    : 'unknown';
}

interface Running {
  id: string;
  title: string;
  doubt: string;
  why: string;
  readme: string;
}

/** ok unless every call sits where nothing in the repo reaches it. */
function running(app: App, calls: Options[], { id, title, doubt, why, readme }: Running): Finding {
  const reasons = calls.map(({ source, offset }) => idle(app, source, offset));
  if (reasons.includes(undefined)) return ok(id, title);
  return {
    id,
    level: 'check',
    title: doubt,
    why: `As far as this command can see, ${String(reasons[0])}: ${why}.`,
    where: calls.map(at),
    readme,
  };
}

function notFoundChecks(app: App, facts: Facts, init: Options[]): Finding[] {
  const readme = 'outbound-links-file-downloads-and-404s';
  const state = uses(app, SDK, 'notFound');
  const used = state === 'on' ? notFoundUses(app) : [];
  const reasons = used.map(({ source, offset }) => idle(app, source, offset));
  if (state === 'on' && !reasons.includes(undefined)) {
    return [
      {
        id: 'not-found',
        level: 'check',
        title: 'Make sure notFound() runs when an address does not exist',
        why: `As far as this command can see, ${reasons[0] ?? 'it is imported or passed on, and nothing here calls it'}.`,
        where: [...new Set(used.map(({ source }) => source.path))],
        readme,
      },
    ];
  }
  return judge(
    state,
    state === 'on'
      ? 'notFound() is called; whether every unknown address gets there is not checked'
      : 'the 404 page calls notFound()',
    {
      id: 'not-found',
      title: 'Call notFound() from the 404 page',
      why: 'It shows which addresses people look for and do not find, and who links to them.',
      where: [notFoundPage(app, facts.next)],
      fix: 'notFound() when the page mounts; notFound(path), with the address asked for, when the route redirects',
      readme,
    },
    { calls: init },
  );
}

function browser(app: App, facts: Facts): Finding[] {
  const { init, sentryBrowser: sentry } = facts;
  const where = init.map(at);
  const errors = sentry.map(at);
  const recipe = facts.next ? 'recipe-nextjs' : 'recipe-browser';
  if (init.length === 0) {
    const reached = importsFrom(app, SDK);
    const elsewhere = app.imports.some((entry) => entry.module.startsWith(`${SDK}/`));
    const hidden = reached.find(
      (entry) => entry.opaque || appears(entry, 'init') || mentions(entry, 'init'),
    );
    // A server or an agent can depend on a web library and still have no page.
    const doubt = hidden !== undefined || (reached.length === 0 && elsewhere && !facts.next);
    return [
      {
        id: 'browser-init',
        level: doubt ? 'check' : 'todo',
        title: 'Call init() once when the page starts',
        why: doubt
          ? `No call to init() of ${SDK} is in sight. Fine if it runs through another module, or if this has no page.`
          : `${SDK} is installed, and nothing calls its init() in the browser.`,
        ...(hidden !== undefined && { where: [hidden.source.path] }),
        readme: recipe,
      },
    ];
  }
  const findings = [
    running(app, init, {
      id: 'browser-init',
      title: `init() runs (${where.join(', ')})`,
      doubt: 'Make sure init() runs',
      why: 'nothing is measured if it never runs',
      readme: recipe,
    }),
  ];
  // Convex talks over a socket: there is no request to mark.
  const socket = 'convex' in app.deps && !facts.server;
  const traced = uses(app, SDK, 'instrumentFetch', 'traceHeaders');
  findings.push(
    ...judge(
      either(uses(app, SDK, 'pageview'), stateOf(init, 'autoPageviews')),
      'pages are counted',
      {
        id: 'pageviews',
        title: 'Turn on autoPageviews',
        why: 'Without it Argos has no visits, pages, sources or bounce rate for this app.',
        where,
        fix: 'autoPageviews: true in init()',
        readme: 'automatic-pageviews',
      },
      { calls: init },
    ),
  );
  if (traced !== 'off' || !socket) {
    findings.push(
      ...judge(
        traced,
        'requests carry the visit',
        {
          id: 'trace-fetch',
          level: facts.next ? 'todo' : 'check',
          title: facts.next
            ? 'Call instrumentFetch() after init()'
            : 'If this app calls a backend of yours, call instrumentFetch() after init()',
          why: 'Without it an error of the backend cannot be tied to the visit that caused it.',
          where,
          fix: "instrumentFetch(), or instrumentFetch({ origins: ['https://api.example.com'] }) for an API on another host, whose CORS must allow traceparent and baggage",
          readme: 'instrumentfetch-options',
        },
        { calls: init },
      ),
    );
  }
  if (facts.router) findings.push(...notFoundChecks(app, facts, init));
  if (sentry.length === 0) {
    findings.push({
      id: 'browser-errors',
      level: facts.sentryHidden ? 'check' : 'todo',
      title: 'Start Sentry in the browser with the Argos DSN',
      why: 'This SDK does not capture errors: a Sentry SDK does. No Sentry.init is in sight.',
      readme: recipe,
    });
    return findings;
  }
  findings.push(
    running(app, sentry, {
      id: 'browser-errors',
      title: `browser errors are captured (${errors.join(', ')})`,
      doubt: 'Make sure Sentry.init runs in the browser',
      why: 'no error arrives if it never runs',
      readme: recipe,
    }),
  );
  const unhooked = sentry.filter((call) => hooked(app, call) === 'off');
  const doubtful = sentry.some((call) => hooked(app, call) === 'unknown');
  findings.push(
    ...judge(
      unhooked.length > 0 ? 'off' : doubtful ? 'unknown' : 'on',
      'errors carry the visit',
      {
        id: 'errors-visit',
        title: 'Pass argosBeforeSend to Sentry.init',
        why: 'It ties each error to its visit and takes secrets out of its URLs.',
        where: unhooked.map(at),
        fix: 'beforeSend: argosBeforeSend, or call argosBeforeSend(event) at the end of your own hook',
        readme: recipe,
      },
      { calls: sentry },
    ),
  );
  return findings;
}

export function wiringChecks({ app }: Context): Finding[] {
  const facts = factsOf(app);
  const findings: Finding[] = [];
  if (facts.web && SDK in app.deps) findings.push(...browser(app, facts));

  const all = [
    ...facts.init,
    ...facts.sentryBrowser,
    ...facts.sentryServer,
    ...calls(app, `${SDK}/server`, 'initServer'),
    ...calls(app, `${SDK}/agents`, 'initAgents'),
  ];
  findings.push(...sameRelease(app, [...facts.init, ...facts.sentryBrowser]));
  const named = everywhere(all, 'release');
  const injected = configured(app.build, /\bsentry(?:Vite|Webpack|Rollup|Esbuild)Plugin\b/g);
  // Sentry for Node reads both from the environment by itself.
  const fromEnv = (name: string, lacking: Options[]): State =>
    lacking.length > 0 &&
    lacking.every((call) => facts.sentryServer.includes(call)) &&
    configured(app.build, new RegExp(`\\b${name}\\s*[=:]`, 'g')).length > 0
      ? 'on'
      : 'off';
  if (all.length > 0) {
    findings.push(
      ...judge(
        either(
          fromEnv('SENTRY_RELEASE', named.lacking),
          // Its bundler plugins write the release into the bundle.
          injected.length > 0 && named.state === 'off' ? 'unknown' : named.state,
        ),
        'events name their release',
        {
          id: 'release',
          title: 'Set release in every init of Argos and Sentry, the same value in all',
          why: 'Source maps, regressions and "fixed in" all hang from it.',
          where: named.lacking.map(at),
          fix: 'release: "<app>@<version or commit>", from the variable the build already has',
          readme: 'quick-start',
        },
        named.unseen.length > 0
          ? { calls: named.unseen }
          : {
              calls: named.lacking,
              why: 'The bundler plugin of Sentry may write it into the bundle.',
            },
      ),
    );
    const placed = everywhere(all, 'environment');
    findings.push(
      ...judge(
        either(fromEnv('SENTRY_ENVIRONMENT', placed.lacking), placed.state),
        'events name their environment',
        {
          id: 'environment',
          title: 'Set environment from configuration',
          why: 'init() says production when nobody sets it, so local and test runs count as real.',
          where: placed.lacking.map(at),
          readme: 'init-options',
        },
        { calls: placed.unseen },
      ),
    );
  }
  return findings;
}
