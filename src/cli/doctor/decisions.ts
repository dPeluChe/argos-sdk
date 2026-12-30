import { join } from 'node:path';
import { compareVersions } from '../../heartbeat.js';
import { CHANGES, RULES, type Half } from './catalog.js';
import { isOption } from './checks/options.js';
import { ALL_UNSEEN, IDS, UNSEEN, type Finding } from './finding.js';
import { SDK, read, type App } from './repo.js';

export const FILE = '.argos.json';

/** What a repo already decided. Its people write the file; this command only reads it. */
export interface Decisions {
  reviewed: string | undefined;
  skip: Map<string, string>;
  broken: boolean;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export async function readDecisions(dir: string): Promise<Decisions> {
  const decisions: Decisions = { reviewed: undefined, skip: new Map(), broken: false };
  const text = await read(join(dir, FILE));
  if (text === undefined) return decisions;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch {
    return { ...decisions, broken: true };
  }
  if (!isRecord(parsed)) return { ...decisions, broken: true };
  const { reviewed, skip } = parsed;
  if (typeof reviewed === 'string') decisions.reviewed = /^v?(\d+\.\d+\.\d+)$/.exec(reviewed)?.[1];
  if (isRecord(skip)) {
    for (const [id, reason] of Object.entries(skip)) {
      decisions.skip.set(
        id,
        typeof reason === 'string' && reason.trim() ? reason : '(no reason given)',
      );
    }
  }
  decisions.broken =
    (reviewed !== undefined && decisions.reviewed === undefined) ||
    (skip !== undefined && !isRecord(skip));
  return decisions;
}

export interface News {
  version: string;
  text: string;
}

function halvesOf(app: App): Set<Half> {
  const from = (module: string): boolean => app.imports.some((entry) => entry.module === module);
  return new Set([
    ...(from(SDK) ? (['browser'] as const) : []),
    ...(from(`${SDK}/server`) ? (['server'] as const) : []),
    ...(from(`${SDK}/agents`) ? (['agents'] as const) : []),
  ]);
}

/** Changes after the last review, or all of them: nobody knows which version the app came from. */
export function newsFor(app: App, reviewed: string | undefined, running: string): News[] {
  const halves = halvesOf(app);
  const unseen = Object.keys(CHANGES)
    .filter((version) => compareVersions(version, running) <= 0)
    .filter((version) => reviewed === undefined || compareVersions(version, reviewed) > 0)
    .sort(compareVersions);
  return unseen.flatMap((version) =>
    CHANGES[version]
      .filter((change) => halves.has(change.half))
      .map(({ text }) => ({ version, text })),
  );
}

export function rulesFor(app: App): string[] {
  const halves = halvesOf(app);
  return RULES.filter((rule) => halves.has(rule.half)).map((rule) => rule.text);
}

/** Splits what the repo said no to from the rest. What is right already needs no excuse. */
export function settle(
  findings: Finding[],
  { skip, broken }: Decisions,
): { left: Finding[]; skipped: { id: string; reason: string }[] } {
  const reasonOf = (id: string): string | undefined =>
    skip.get(id) ?? (id.endsWith(UNSEEN) ? skip.get(ALL_UNSEEN) : undefined);
  const skipped = findings.filter((f) => f.level !== 'ok' && reasonOf(f.id) !== undefined);
  const left = findings
    .filter((f) => !skipped.includes(f))
    .map((f) => (f.where === undefined ? f : { ...f, where: [...new Set(f.where)] }));
  if (broken) {
    left.push({
      id: 'argos-json',
      level: 'todo',
      title: `Fix ${FILE}: some of it could not be understood`,
      fix: '{ "reviewed": "<version>", "skip": { "<id>": "<why not>" } }',
    });
  }
  const unknown = [...skip.keys()].filter((id) => !IDS.has(id) && !isOption(id));
  if (unknown.length > 0) {
    left.push({
      id: 'argos-json',
      level: 'todo',
      title: `Fix ${FILE}: it skips ${unknown.join(', ')}, which is not an id of this command`,
      why: 'The ids are the ones in brackets in this report.',
    });
  }
  return { left, skipped: skipped.map(({ id }) => ({ id, reason: reasonOf(id) ?? '' })) };
}
