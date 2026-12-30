import { OPTIONS } from '../catalog.js';
import { calls, factsOf, stateOf } from '../facts.js';
import { ok, type Context, type Finding } from '../finding.js';
import { SDK } from '../repo.js';

export const isOption = (id: string): boolean =>
  Object.entries(OPTIONS).some(([name, option]) => option !== null && idOf(name) === id);

export function idOf(option: string): string {
  return option.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`);
}

/** Options that are off, and what each would show. One that cannot be seen is left out. */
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
    if (state === 'on') on.push(name);
    if (state !== 'off') continue;
    const { title, why, since, readme } = option;
    findings.push({
      id: idOf(name),
      level: 'optional',
      title: since === undefined ? title : `${title} (since ${since})`,
      why,
      readme,
    });
  }
  return on.length > 0 ? [ok('options', `also on: ${on.join(', ')}`), ...findings] : findings;
}
