import { compareVersions } from '../../heartbeat.js';
import { FILE, type News } from './decisions.js';
import type { Finding, Level } from './finding.js';

export interface AppReport {
  app: string;
  sdk: string | null;
  /** The version .argos.json says somebody went through, and what it says no to. */
  reviewed: string | null;
  findings: Finding[];
  skipped: { id: string; reason: string }[];
  news: News[];
  rules: string[];
}

export interface Report {
  version: string;
  newest: string | null;
  apps: AppReport[];
  others: string[];
}

const README = 'node_modules/@argos/browser/README.md';

const LEVELS: [Exclude<Level, 'ok'>, string][] = [
  ['todo', 'TO DO'],
  ['check', 'CHECK BY HAND (the code does not say)'],
  ['optional', 'OPTIONAL (the owner of the app decides: ask before turning one on)'],
];

function entry(finding: Finding, bullet: string): string[] {
  const pad = ' '.repeat(bullet.length);
  return [
    `${bullet}${finding.title}  [${finding.id}]`,
    ...(finding.why === undefined ? [] : [`${pad}why:   ${finding.why}`]),
    ...(finding.where === undefined || finding.where.length === 0
      ? []
      : [`${pad}where: ${finding.where.join(', ')}`]),
    ...(finding.fix === undefined ? [] : [`${pad}do:    ${finding.fix}`]),
    ...(finding.readme === undefined ? [] : [`${pad}read:  ${README}#${finding.readme}`]),
  ];
}

function appLines({ app, sdk, reviewed, findings, skipped, news, rules }: AppReport): string[] {
  const lines = ['', `== ${app}  (${sdk === null ? 'SDK not installed' : `SDK ${sdk}`})`];
  const good = findings.filter((f) => f.level === 'ok');
  if (good.length > 0) lines.push('', 'OK', ...good.map((f) => `  - ${f.title}`));
  for (const [level, heading] of LEVELS) {
    const some = findings.filter((f) => f.level === level);
    if (some.length === 0) {
      if (level === 'todo') lines.push('', `${heading}: nothing`);
      continue;
    }
    lines.push('', heading);
    some.forEach((finding, i) => {
      lines.push(...entry(finding, level === 'todo' ? `  ${String(i + 1)}. ` : '  - '));
    });
  }
  const list = (heading: string, items: string[]): void => {
    if (items.length > 0) lines.push('', heading, ...items.map((item) => `  - ${item}`));
  };
  list(
    reviewed === null ? 'CHANGED IN THE LAST VERSIONS' : `CHANGED SINCE ${reviewed}`,
    news.map(({ version, text }) => `${version}: ${text}`),
  );
  list('RULES', rules);
  list(
    `SKIPPED by ${FILE}`,
    skipped.map(({ id, reason }) => `${id}: ${reason}`),
  );
  return lines;
}

/** No escape can move the cursor, and no invisible letter can talk to an agent alone. */
export function printable(text: string): string {
  return text.replace(/[^\P{C}\n]|[\u2028\u2029]/gu, '?');
}

export function render(report: Report): string[] {
  const { version, newest, apps, others } = report;
  const lines = [
    `argos doctor ${version}  (newest SDK: ${newest ?? 'unknown'})`,
    'Read only: nothing in this repo was changed, and nothing about it was sent anywhere.',
    ...apps.flatMap(appLines),
  ];
  if (others.length > 0) {
    lines.push('', `Packages here that report nothing to Argos: ${others.join(', ')}`);
  }
  if (apps.some((a) => a.findings.some((f) => f.level === 'todo'))) {
    lines.push('', 'Apply the steps in order, one app at a time, and run this command again.');
  }
  if (apps.some((a) => a.reviewed === null || compareVersions(a.reviewed, version) < 0)) {
    lines.push(
      '',
      `When done, write ${FILE} next to the package.json of each app, so the next run shows only what`,
      `is new: { "reviewed": "${version}", "skip": { "<id in brackets>": "<why not>" } }`,
    );
  } else if (apps.some((a) => a.findings.some((f) => f.level !== 'ok' && f.level !== 'todo'))) {
    lines.push('', `What was looked at and is fine goes in the "skip" of ${FILE}, by its id.`);
  }
  lines.push(
    '',
    'This reads code, not production. After the deploy, confirm with argos_setup_check (Argos MCP)',
    'that events, release and source maps arrive.',
  );
  return lines.map((line) => line.replaceAll('\n', ' '));
}
