// The names are the ones argos-workers filters at ingest (internal/redact): change both.
const SECRET_NAME =
  /(?:authorization|cookies?|password(?:confirm|confirmation|again|hash)?|cardnumber|ccnumber|cvv|cvc|iban|passwd|passphrase|pwd|secret|(?:secret|private|api|access)key|credentials?|token|tokenhash|idtokenhint|jwt|jwtassertion|signature)$/;
const PLAIN_TOKEN =
  /(?:page|next|prev|pagination|continuation|resume|sync|cursor|progress|per|first|last|max|stop|eos|bos|pad|unk)token$/;
const LOGIN_CODE =
  /^(?:code|ticket|auth|clerkticket|oobcode|authcode|authorizationcode|devicecode)$/;
const NOT_A_SECRET = /^(?:\d{0,3}|true|false|null|none|undefined|expired|\[filtered\])$/i;

const PARAM = /([?&#;])([^?&#;=]*)=([^?&#;]*)/g;
const PASSWORD = /(:\/\/[^/?#\s:@]*:)[^/?#&\s]*@/g;
const MAX_NESTING = 4;
// The regexes below look for the end of the name, and would try from every digit of a long one.
const MAX_NAME = 100;

function decoded(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    // One broken escape must not hide the rest of a link.
    return text.replace(/%[2-7][\da-f]/gi, (escape) =>
      String.fromCharCode(parseInt(escape.slice(1), 16)),
    );
  }
}

// Module state, so what leaves before the next init() or after close() is masked too.
let appNames = new Set<string>();

function appName(name: string): string {
  return decoded(name.slice(-MAX_NAME).replace(/\+/g, ' '))
    .replace(/(?:\[\d*\])+$/, '')
    .replace(/[-_\s]/g, '')
    .toLowerCase();
}

/** The names in an option typed by hand: one alone counts, and what is not a name is skipped. */
export function nameList(value: unknown): string[] {
  const list = typeof value === 'string' ? [value] : value instanceof Set ? [...value] : value;
  return Array.isArray(list) ? list.filter((name) => typeof name === 'string') : [];
}

/** The parameters this app wants masked besides the ones named like a secret. Replaces the last list. */
export function maskParams(names?: unknown): void {
  appNames = new Set(nameList(names).map(appName));
  appNames.delete('');
}

export function isAppSecret(name: string): boolean {
  if (appNames.size === 0) return false;
  const plain = appName(name);
  // order[folio] is a folio too.
  return appNames.has(plain) || appNames.has(/\[([^[\]]+)\]$/.exec(plain)?.[1] ?? '');
}

function isSecret(name: string, value: string): boolean {
  // An empty value too: a raw `;` may be hiding the rest of it.
  if (isAppSecret(name)) return true;
  const plain = decoded(name.slice(-MAX_NAME))
    .replace(/[-_]/g, '')
    .replace(/[[\]\d.]+$/, '')
    .toLowerCase();
  if (NOT_A_SECRET.test(value)) return false;
  if (SECRET_NAME.test(plain)) return !PLAIN_TOKEN.test(plain);
  // These are often something else, so the value has to look like a secret too.
  if (!/\d/.test(value)) return plain === 'pass' && value.length >= 6;
  if (plain === 'otp' || plain === 'sig') return true;
  if (plain === 'pass') return value.length >= 6;
  if (plain === 'key') return value.length > 36 && !/[/.%]/.test(value);
  return value.length >= 16 && LOGIN_CODE.test(plain);
}

/** A URL without its password nor the values of its secret parameters: a reset link opens an account. */
export function withoutSecrets(url: string, depth = 0): string {
  const clean = masked(url, depth);
  // A raw `;` or `?` inside the value of an app's parameter: what follows is not another one.
  return appNames.size === 0
    ? clean
    : clean.replace(/(=\[Filtered\])(?:[;?][^?&#;=]*(?=[?&#;]|$))+/g, '$1');
}

/** The same for prose that may hold URLs: each one ends at a space or a quote. */
export function withoutSecretsInText(text: string): string {
  return text.replace(/[^\s"'`<>]+/g, (word) => withoutSecrets(word));
}

function masked(url: string, depth: number): string {
  return url
    .replace(PASSWORD, '$1[Filtered]@')
    .replace(PARAM, (all, before: string, name: string, value: string) => {
      if (isSecret(name, value)) return `${before}${name}=[Filtered]`;
      // A link inside a parameter comes escaped: ?next=%2Freset%3Ftoken%3D…
      if (depth === MAX_NESTING || !value.includes('%')) return all;
      const inner = decoded(value);
      const clean = withoutSecrets(inner, depth + 1);
      if (clean === inner) return all;
      return `${before}${name}=${encodeURIComponent(clean).replace(/%5BFiltered%5D/g, '[Filtered]')}`;
    });
}
