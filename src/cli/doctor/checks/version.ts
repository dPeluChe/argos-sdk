import { compareVersions } from '../../../heartbeat.js';
import { manifest, ok, type Context, type Finding } from '../finding.js';
import { SDK, type App } from '../repo.js';

const TARBALL = 'https://github.com/dPeluChe/argos-sdk/releases/download';
const NUMBER = /\d+\.\d+\.\d+/;

const ADD = { npm: 'npm install ', pnpm: 'pnpm add ', bun: 'bun add ' } as const;

/** Yarn 2 and newer refuse a tarball without its package name. */
export function installCommand(app: App, version: string): string {
  const add = app.manager === 'yarn' ? `yarn add ${SDK}@` : ADD[app.manager];
  const command = `${add}${TARBALL}/v${version}/argos-browser-${version}.tgz`;
  const folder = app.sdkIn ?? app.label;
  return folder === '.' ? command : `in ${folder}: ${command}`;
}

export function versionChecks({ app, newest }: Context): Finding[] {
  const declared = app.deps[SDK] as string | undefined;
  if (declared === undefined) {
    return [
      {
        id: 'sdk-installed',
        level: 'todo',
        title: `Install ${SDK}`,
        why: 'Sentry reports the errors, but no visit, page or agent run reaches Argos without it.',
        where: [manifest(app)],
        fix: newest === undefined ? 'See Install in the README.' : installCommand(app, newest),
        readme: 'install',
      },
    ];
  }

  const findings: Finding[] = [];
  const wanted = NUMBER.exec(declared)?.[0];
  const exact = !/^[~^><=*]/.test(declared);
  const current = app.installed ?? wanted;
  const { installed } = app;
  const stale = exact && installed !== undefined && wanted !== undefined && installed !== wanted;
  const behind = (version: string | undefined): boolean =>
    newest !== undefined && version !== undefined && compareVersions(version, newest) < 0;
  // When package.json already asks for the newest, the install is the whole update.
  const from = stale ? wanted : current;
  const outdated = behind(from);
  const fromGit = /^(?:github:|git[+:])/.test(declared);
  // An update by the tarball command below already leaves git behind.
  if (fromGit && !outdated) {
    findings.push({
      id: 'sdk-source',
      level: 'todo',
      title: 'Install the SDK from the release tarball, not from git',
      why: 'A git dependency needs an SSH key, so npm ci fails in Docker and in CI.',
      where: [manifest(app)],
      ...(newest !== undefined && { fix: installCommand(app, newest) }),
      readme: 'install',
    });
  }
  // The update command installs too.
  if (stale && !outdated) {
    findings.push({
      id: 'sdk-installed',
      level: 'todo',
      title: `node_modules has ${installed} and package.json asks for ${wanted}`,
      fix: `Run ${app.manager} install, then run this command again.`,
    });
  }
  if (newest === undefined) {
    findings.push({
      id: 'sdk-version',
      level: 'check',
      title: `Compare ${current ?? 'the installed version'} with the newest release`,
      why: 'It could not be read from GitHub.',
      where: ['https://github.com/dPeluChe/argos-sdk/releases/latest'],
    });
  } else if (outdated) {
    findings.push({
      id: 'sdk-version',
      level: 'todo',
      title: `Update the SDK from ${from ?? 'an older version'} to ${newest}, then run this command again`,
      why: 'Do it first: the new version brings its own list of what to change.',
      where: [manifest(app)],
      fix: installCommand(app, newest),
    });
  } else if (current !== undefined && !stale) {
    findings.push(ok('sdk-version', `SDK ${current} is the newest`));
  }
  return findings;
}
