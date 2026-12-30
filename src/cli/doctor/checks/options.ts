import { OPTIONS } from '../catalog.js';
import { calls, factsOf, stateOf } from '../facts.js';
import { at, ok, type Context, type Finding } from '../finding.js';
import { SDK, type App } from '../repo.js';
import type { Options } from '../source.js';

export const isOption = (id: string): boolean =>
  Object.entries(OPTIONS).some(([name, option]) => option !== null && idOf(name) === id);

export function idOf(option: string): string {
  return option.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`);
}

const ATTRIBUTE = /(?<!\[)data-argos-event\]?\s*=/;
const KEY = /(['"`])(?:\[attr\.)?data-argos-event\]?\1|\[(['"`])argosEvent\2\]/;
/** JSX after other JSX on one line: an apostrophe in its text can look like the start of a string. */
const TAG = /(?:<\w.*>|\w'\w).*<\w[^<]*data-argos-event\s*=/;
const HTML =
  /\bhtml\s*`|\btemplate\s*:|(?:[Ii]nner|outer)HTML\b|\b__html\b|\binsertAdjacentHTML\b|\bdocument\.write|\bcreateContextualFragment\b|\.(?:html|append|prepend|before|after|replaceWith|send)\s*\(|\$\(/;

/** autoClicks reports only marked elements: with none, it is on and says nothing. */
function unmarked(app: App, init: Options[]): Finding[] {
  const marked = app.sources.some(({ path, masked, bare }) => {
    if (/\bargosEvent\b/.test(masked) || KEY.test(bare)) return true;
    // Inside a string it marks something only where strings become HTML: else it is a help text.
    const html = /\.(?:vue|svelte|astro|html)$/.test(path) || HTML.test(masked);
    if (ATTRIBUTE.test(html ? bare : masked)) return true;
    const lines = bare.split('\n').filter((line) => line.includes('data-argos-event'));
    return lines.some((line) => TAG.test(line));
  });
  if (marked) return [];
  return [
    {
      id: 'clicks-unmarked',
      level: 'check',
      title: 'Mark what autoClicks should count: no data-argos-event is in sight',
      why: 'autoClicks reports only the elements that have it, and nothing in the files this command reads does. Fine if a server template, MDX or another package marks them.',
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
        state === 'unknown' ? `${why} It may already be on: its options come from elsewhere.` : why,
      readme,
    });
  }
  return on.length > 0 ? [ok('options', `also on: ${on.join(', ')}`), ...findings] : findings;
}
