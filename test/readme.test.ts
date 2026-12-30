import { readFileSync, readdirSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const README = readFileSync('README.md', 'utf8');

describe('README recipes', () => {
  // argos-frontend's agent brief links to these anchors for an app with no
  // platform set; renaming a heading breaks those links silently.
  it.each(['browser', 'nextjs', 'node', 'python', 'go', 'http'])(
    'keeps the heading behind #recipe-%s',
    (stack) => {
      expect(README).toContain(`\n### Recipe: ${stack}\n`);
    },
  );

  it('reads the DSN from configuration in every recipe', () => {
    const start = README.indexOf('## Recipes');
    const recipes = README.slice(start, README.indexOf('\n## ', start + 1));
    expect(recipes).not.toMatch(/dsn: '/);
    expect(recipes).not.toMatch(/dsn="/);
  });
});

describe('argos doctor', () => {
  it('sends people only to headings this README has', () => {
    const dir = 'src/cli/doctor';
    const code = readdirSync(dir, { recursive: true, encoding: 'utf8' })
      .filter((file) => file.endsWith('.ts'))
      .map((file) => readFileSync(`${dir}/${file}`, 'utf8'));
    const anchors = [...code.join('\n').matchAll(/readme: '([^']+)'|'(recipe-\w+)'/g)].map(
      (match) => match[1] || match[2],
    );
    const headings = [...README.matchAll(/^#+ (.+)$/gm)].map((match) =>
      match[1]
        .toLowerCase()
        .replace(/[^\w\s-]/g, '')
        .replace(/\s/g, '-'),
    );
    expect(anchors.length).toBeGreaterThan(5);
    expect(anchors.filter((anchor) => !headings.includes(anchor))).toEqual([]);
  });
});
