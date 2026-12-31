import type { App } from './repo.js';
import type { Options } from './source.js';

/** todo: missing or wrong. check: the code cannot tell. optional: off, and worth knowing. */
export type Level = 'ok' | 'todo' | 'check' | 'optional';

export interface Finding {
  /** Stable: a repo names it in .argos.json to say no. */
  id: string;
  level: Level;
  title: string;
  why?: string;
  /** `file:line`, or a file to create. */
  where?: string[];
  fix?: string;
  /** Heading of the README that explains it. */
  readme?: string;
}

/** Ends the id of a doubt: the code does not show whether it is there. */
export const UNSEEN = '-unseen';
const DOUBTS = ['environment', 'errors-visit', 'not-found', 'pageviews', 'release', 'trace-fetch'];

/** Every id a check can use, so a typo in .argos.json is told and not ignored. */
export const IDS = new Set([
  'agent-flush',
  'agent-runs',
  'agent-tokens',
  'argos-json',
  'browser-errors',
  'browser-init',
  'clicks-unmarked',
  'environment',
  'errors-visit',
  'maps-build',
  'maps-public',
  'maps-release',
  'maps-server',
  'maps-upload',
  'not-found',
  'options-elsewhere',
  'pageviews',
  'release',
  'release-differs',
  'requests',
  'requests-hook',
  'sdk-installed',
  'sdk-source',
  'sdk-version',
  'server-errors',
  'server-flush',
  'server-logs',
  'server-visit',
  'token-in-code',
  'trace-fetch',
  'unread',
  ...DOUBTS.map((id) => id + UNSEEN),
]);

/** 0.19.0 had one id for every doubt; a repo that skipped it still skips them all. */
export const ALL_UNSEEN = 'options-elsewhere';

export interface Context {
  app: App;
  /** The newest release of the SDK, undefined when it could not be read. */
  newest: string | undefined;
}

export const ok = (id: string, title: string): Finding => ({ id, level: 'ok', title });

export const at = (options: Options): string => `${options.source.path}:${String(options.line)}`;

/** The package.json that names the SDK, or the one that should. */
export function manifest(app: App): string {
  const folder = app.sdkIn ?? app.label;
  return folder === '.' ? 'package.json' : `${folder}/package.json`;
}
