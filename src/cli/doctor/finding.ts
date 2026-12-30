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
