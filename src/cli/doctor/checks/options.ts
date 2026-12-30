import { OPTIONS } from '../catalog.js';
import { TEMPLATE, calls, factsOf, stateOf } from '../facts.js';
import { at, ok, type Context, type Finding } from '../finding.js';
import { SDK, type App } from '../repo.js';
import type { Options } from '../source.js';

export const isOption = (id: string): boolean =>
  Object.entries(OPTIONS).some(([name, option]) => option !== null && idOf(name) === id);

export function idOf(option: string): string {
  return option.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`);
}

/** autoClicks reports only marked elements: with none, it is on and says nothing. */
function unmarked(app: App, init: Options[]): Finding[] {
  // As an attribute or a quoted key: a help text that names it marks nothing.
  const written = /data-argos-event|\bargosEvent\b/;
  const key = /(['"`])data-argos-event\1/;
  const marked = app.sources.some(
    ({ path, text, masked, bare }) =>
      written.test(TEMPLATE.test(path) ? text : masked) || key.test(bare),
  );
  if (marked) return [];
  return [
    {
      id: 'clicks-unmarked',
      level: 'check',
      title: 'Mark what autoClicks should count: no data-argos-event is in sight',
      why: 'autoClicks is on and reports only the elements that have it, so it counts nothing.',
      where: init.map(at),
      readme: 'click-tracking-without-writing-javascript',
    },
  ];
}

/** Options that are off, and what each would show; one that cannot be seen says so. */
export function optionChecks({ app }: Context): Finding[] {
  const started = {
    browser: factsOf(app).init,
    server: calls(app, `${SDK}/server`, 'initServer'),
  };
  const on: string[] = [];
  const findings: Finding[] = [];
  for (const [name, option] of Object.entries(OPTIONS)) {
    if (option === null || started[option.half].length === 0) continue;
    const state = stateOf(started[option.half], name);
    if (state === 'on') {
      on.push(name);
      if (name === 'autoClicks') findings.push(...unmarked(app, started.browser));
      continue;
    }
    const { title, why, since, readme } = option;
    findings.push({
      id: idOf(name),
      level: 'optional',
      title: since === undefined ? title : `${title} (since ${since})`,
      why:
        state === 'unknown'
          ? `${why} It may already be on: init() takes its options from elsewhere.`
          : why,
      readme,
    });
  }
  return on.length > 0 ? [ok('options', `also on: ${on.join(', ')}`), ...findings] : findings;
}
