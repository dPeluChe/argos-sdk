// The names are the ones argos-workers filters at ingest (internal/redact): change both.
const SECRET_NAME =
  /(?:authorization|cookies?|password|passwd|passphrase|pwd|secret|(?:secret|private|api|access)key|credentials?|token|tokenhash|idtokenhint|jwt|jwtassertion|signature)$/;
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
    return text;
  }
}

// Module state, so what leaves before the next init() or after close() is masked too.
let appNames = new Set<string>();

function appName(name: string): string {
  return decoded(name.slice(-MAX_NAME))
    .replace(/(?:\[\d*\])+$/, '')
    .replace(/[-_]/g, '')
    .toLowerCase();
}

/** The parameters this app wants masked besides the ones named like a secret. Replaces the last list. */
export function maskParams(names: readonly string[] = []): void {
  appNames = new Set(names.map(appName));
}

function isSecret(name: string, value: string): boolean {
  if (appNames.size > 0 && appNames.has(appName(name))) return value !== '';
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
