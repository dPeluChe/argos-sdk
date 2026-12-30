const REGEX_MAY_FOLLOW = /(?:^|[(,=:[!&|?{;+\n]|\breturn|=>)\s*$/;
const MAX_REGEX = 500;
const MAX_CLAUSE = 2000;
const MAX_CALL = 20_000;
const MAX_FOUND = 200;

/** The end of a regex literal opened at `from`, or -1 when that slash is a division. */
function regexEnd(source: string, from: number): number {
  if (!REGEX_MAY_FOLLOW.test(source.slice(Math.max(0, from - 20), from))) return -1;
  let inClass = false;
  for (let i = from + 1; i < Math.min(source.length, from + MAX_REGEX); i++) {
    const c = source[i];
    if (c === '\n') return -1;
    if (c === '\\') i++;
    else if (c === '[') inClass = true;
    else if (c === ']') inClass = false;
    else if (c === '/' && !inClass) return i;
  }
  return -1;
}

/** The end of a quoted string, or of its line: an apostrophe in JSX text never closes. */
function quoteEnd(source: string, from: number): number {
  for (let i = from + 1; i < source.length; i++) {
    if (source[i] === '\\') i++;
    else if (source[i] === source[from] || source[i] === '\n') return i;
  }
  return source.length;
}

/** Where a template pauses: its closing backtick or a hole. -1 when neither comes. */
function templateEnd(source: string, from: number): number {
  for (let i = from; i < source.length; i++) {
    if (source[i] === '\\') i++;
    else if (source[i] === '`' || (source[i] === '$' && source[i + 1] === '{')) return i;
  }
  return -1;
}

const COMMENTS: [string, string][] = [
  ['/*', '*/'],
  ['<!--', '-->'],
];

/** Offsets of the comments and of the contents of strings, templates and regexes. */
function spansOf(source: string): { from: number; to: number; comment: boolean }[] {
  const spans: { from: number; to: number; comment: boolean }[] = [];
  const holes: number[] = [];
  // An opener without its end is text, as in the JSX `src/* and more`, and so are the next ones.
  const unclosed = new Set<string>();
  let depth = 0;

  const template = (from: number): number => {
    const end = unclosed.has('`') ? -1 : templateEnd(source, from);
    if (end === -1) {
      unclosed.add('`');
      return from;
    }
    spans.push({ from, to: end, comment: false });
    if (source[end] === '`') return end + 1;
    holes.push(depth);
    return end + 2;
  };
  const comment = (at: number): number => {
    if (source.startsWith('//', at)) return (source.indexOf('\n', at) + 1 || source.length + 1) - 1;
    for (const [open, close] of COMMENTS) {
      if (!source.startsWith(open, at) || unclosed.has(open)) continue;
      const end = source.indexOf(close, at + open.length);
      if (end !== -1) return end + close.length;
      unclosed.add(open);
    }
    return -1;
  };

  for (let i = 0; i < source.length;) {
    const c = source[i];
    const end = c === '/' || c === '<' ? comment(i) : -1;
    if (end !== -1) {
      spans.push({ from: i, to: end, comment: true });
      i = end;
    } else if (c === '"' || c === "'") {
      const close = quoteEnd(source, i);
      spans.push({ from: i + 1, to: close, comment: false });
      i = close + 1;
    } else if (c === '`') {
      i = template(i + 1);
    } else if (c === '}' && holes.at(-1) === depth) {
      holes.pop();
      i = template(i + 1);
    } else {
      if (c === '{') depth++;
      else if (c === '}') depth--;
      const close = c === '/' ? regexEnd(source, i) : -1;
      if (close !== -1) spans.push({ from: i + 1, to: close, comment: false });
      i = close === -1 ? i + 1 : close + 1;
    }
  }
  return spans;
}

function blank(source: string, spans: { from: number; to: number }[]): string {
  let out = '';
  let at = 0;
  for (const { from, to } of spans) {
    out += source.slice(at, from) + source.slice(from, to).replace(/[^\n]/g, ' ');
    at = to;
  }
  return out + source.slice(at);
}

/** Comments and string contents blanked, same length: offsets stay valid. */
export const mask = (source: string): string => blank(source, spansOf(source));

export interface Source {
  /** Relative to the directory the command was given, with forward slashes. */
  path: string;
  text: string;
  /** Without comments nor the contents of strings. */
  readonly masked: string;
  /** Without comments only. */
  readonly bare: string;
}

export function sourceOf(path: string, text: string): Source {
  let views: { masked: string; bare: string } | undefined;
  // Most files of a repo are never asked for theirs.
  const read = (): { masked: string; bare: string } => {
    if (views === undefined) {
      const spans = spansOf(text);
      views = {
        masked: blank(text, spans),
        bare: blank(
          text,
          spans.filter((s) => s.comment),
        ),
      };
    }
    return views;
  };
  return {
    path,
    text,
    get masked() {
      return read().masked;
    },
    get bare() {
      return read().bare;
    },
  };
}

export interface Options {
  /** Option name to the source text of its value; a shorthand carries its own name. */
  keys: Map<string, string>;
  /** Some options come from a spread or a variable, so an absent key proves nothing. */
  open: boolean;
  /** What was called, and where. */
  from: Import;
  source: Source;
  line: number;
  offset: number;
}

export function lineOf(source: Source, offset: number): number {
  return source.text.slice(0, offset).split('\n').length;
}

/** Offsets of the top-level pieces between a bracket at `open` and its pair; none without it. */
function pieces(masked: string, open: number): [number, number][] | undefined {
  const out: [number, number][] = [];
  let depth = 0;
  let from = open + 1;
  for (let i = open; i < Math.min(masked.length, open + MAX_CALL); i++) {
    const c = masked[i];
    if ('([{'.includes(c)) depth++;
    else if (')]}'.includes(c)) depth--;
    if ((c === ',' && depth === 1) || depth === 0) {
      if (masked.slice(from, i).trim() !== '') out.push([from, i]);
      from = i + 1;
      if (depth === 0) return out;
    }
  }
  return undefined;
}

export interface Import {
  source: Source;
  module: string;
  /** Exported name to the local one. */
  names: Map<string, string>;
  namespace: string | undefined;
  /** Passed on or loaded in a way this reader cannot follow, so no call seen proves nothing. */
  opaque: boolean;
}

/** The options a call receives as its first argument. `open` is the offset of its parenthesis. */
function optionsAt(from: Import, open: number): Options {
  const { source } = from;
  const options: Options = {
    keys: new Map(),
    open: false,
    from,
    source,
    line: lineOf(source, open),
    offset: open,
  };
  const passed = pieces(source.masked, open);
  if (passed === undefined) return { ...options, open: true };
  if (passed.length === 0) return options;
  const [first] = passed;
  const start = first[0] + source.masked.slice(...first).search(/\S/);
  if (source.masked[start] !== '{') return { ...options, open: true };
  for (const [begin, end] of pieces(source.masked, start) ?? []) {
    // Comments are blanked in the mask, so the first visible character starts the key.
    const at = begin + source.masked.slice(begin, end).search(/\S/);
    const text = source.bare.slice(at, end).trim();
    const key = /^['"]?([\w$-]+)['"]?\s*(?::|\(|$)/.exec(text)?.[1];
    if (key === undefined) options.open = true;
    else options.keys.set(key, text.replace(/^['"]?[\w$-]+['"]?\s*:?\s*/, '') || key);
  }
  return options;
}

export const quoted = (text: string): string => text.replace(/[\\^$.*+?()[\]{}|/-]/g, '\\$&');

/** Where an import is written, clause included, and what it binds as the mask shows it. */
interface Statement {
  clause: string;
  from: number;
  to: number;
  passedOn?: boolean;
}

function imported(source: Source, module: string, statement: Statement): Import {
  const { clause, from, to, passedOn = false } = statement;
  const names = new Map<string, string>();
  for (const part of (/\{([^}]*)\}/.exec(clause)?.[1] ?? '').split(',')) {
    const [name, local] = part.trim().split(/\s+as\s+|\s*:\s*/);
    if (name && !/^type\s/.test(name)) names.set(name, local || name);
  }
  const namespace = passedOn
    ? undefined
    : /(?:\*\s*as\s+|^)([\w$]+)\s*(?:,|$)/.exec(clause.trim())?.[1];
  let handed = false;
  if (namespace !== undefined) {
    // Used whole, as in `export { argos }`: its calls are where we do not look.
    const whole = new RegExp(`(?<![\\w$.])${quoted(namespace)}(?![\\w$])(?!\\s*\\??\\.)`);
    handed = whole.test(source.masked.slice(0, from)) || whole.test(source.masked.slice(to));
  }
  const nothing = names.size === 0 && namespace === undefined;
  return { source, module, names, namespace, opaque: passedOn || nothing || handed };
}

const FROM = /\bfrom\s*(['"])( *)\1/g;
const DYNAMIC = /\b(?:import|require)\s*\(\s*(['"])( *)\1\s*\)/g;
/** What receives a dynamic import: a variable before it, or the callback of its then(). */
const BEFORE = /(?:\b(?:const|let|var)\s+(\{[^{}]*\})|(?<![\w$.])([\w$]+))\s*=\s*(?:await\s+)?$/;
const AFTER =
  /^\s*\.then\(\s*(?:async\s+)?(?:function\s*)?\(?\s*(\{[^{}]*\}|[\w$]+)\s*\)?\s*(?:=>|\{)/;
const TOGETHER = /\[([^[\]=;]*)\]\s*=\s*await\s+$/;

/** `const [a, { b }] = await Promise.all([import('x'), import('y')])`, by offset of each import. */
function together(masked: string): Map<number, Statement> {
  const statements = new Map<number, Statement>();
  for (const match of [...masked.matchAll(/\bPromise\s*\.\s*all\s*\(\s*\[/g)].slice(0, MAX_FOUND)) {
    const before = masked.slice(Math.max(0, match.index - MAX_CLAUSE), match.index);
    const names = TOGETHER.exec(before)?.[0];
    if (names === undefined) continue;
    const bound = (pieces(names, 0) ?? []).map((name) => names.slice(...name).trim());
    const imports = pieces(masked, match.index + match[0].length - 1) ?? [];
    const to = imports.at(-1)?.[1] ?? match.index;
    imports.forEach(([start, end], i) => {
      const clause = bound.at(i);
      if (!clause) return;
      const at = start + masked.slice(start, end).search(/\S/);
      statements.set(at, { clause, from: match.index - names.length, to });
    });
  }
  return statements;
}

function dynamic(masked: string, from: number, to: number): Statement {
  const before = BEFORE.exec(masked.slice(Math.max(0, from - MAX_CLAUSE), from));
  if (before !== null) {
    return { clause: before[1] || before[2], from: from - before[0].length, to };
  }
  const after = AFTER.exec(masked.slice(to, to + MAX_CLAUSE));
  return { clause: after?.[1] ?? '', from, to: to + (after?.[0].length ?? 0) };
}

/** Read from the mask, so a comment or a string that talks about an import is not one. */
export function importsOf(source: Source): Import[] {
  if (!/@(?:argos|sentry)\//.test(source.text)) return [];
  const { masked, text } = source;
  const module = (match: RegExpExecArray): string => {
    const at = match.index + match[0].indexOf(match[1]) + 1;
    return text.slice(at, at + match[2].length);
  };
  const ours = (pattern: RegExp): RegExpExecArray[] =>
    [...masked.matchAll(pattern)]
      .filter((match) => /^@(?:argos|sentry)\//.test(module(match)))
      .slice(0, MAX_FOUND);
  const out: Import[] = [];
  for (const match of ours(FROM)) {
    const before = masked.slice(Math.max(0, match.index - MAX_CLAUSE), match.index);
    const start = [...before.matchAll(/(?<![\w$.])(?:import|export)(?![\w$])/g)].at(-1)?.index;
    if (start === undefined) continue;
    const clause = before.slice(start + 'import'.length).trim();
    if (/[;'"()=]|^type\s+[\w{*]/.test(clause)) continue;
    out.push(
      imported(source, module(match), {
        clause,
        from: match.index - before.length + start,
        to: match.index + match[0].length,
        passedOn: before.startsWith('export', start),
      }),
    );
  }
  const bound = together(masked);
  for (const match of ours(DYNAMIC)) {
    const statement =
      bound.get(match.index) ?? dynamic(masked, match.index, match.index + match[0].length);
    out.push(imported(source, module(match), statement));
  }
  return out;
}

/** Every call of an imported function, whether named or through its namespace. */
export function callsOf(from: Import, name: string): Options[] {
  const local = from.names.get(name);
  const callee = [
    ...(local === undefined ? [] : [quoted(local)]),
    ...(from.namespace === undefined ? [] : [`${quoted(from.namespace)}\\s*\\??\\.\\s*${name}`]),
  ];
  if (callee.length === 0) return [];
  const pattern = new RegExp(`(?<![\\w$.])(?:${callee.join('|')})\\s*(?:\\?\\.)?\\s*\\(`, 'g');
  return [...from.source.masked.matchAll(pattern)]
    .slice(0, MAX_FOUND)
    .map((match) => optionsAt(from, match.index + match[0].length - 1));
}

/** An imported name that appears again after its import. */
export function appears(from: Import, name: string): boolean {
  const local = from.names.get(name);
  if (local === undefined) return false;
  const pattern = new RegExp(`(?<![\\w$.])${quoted(local)}(?![\\w$])`, 'g');
  return [...from.source.masked.matchAll(pattern)].length > 1;
}

/** JSX text can look like a comment that hides the rest of its file: the plain text settles it. */
export function mentions({ source, names, namespace }: Import, name: string): boolean {
  const callee = [names.get(name) ?? name, ...(namespace ? [`${namespace}.${name}`] : [])];
  const pattern = `^(?![ \\t]*(?://|/?\\*)).*(?<![.\\w$])(?:${callee.map(quoted).join('|')})\\s*\\(`;
  return new RegExp(pattern, 'm').test(source.text);
}

/**
 * The function a call sits in, when it is declared with a name and not exported by default.
 * Read from the last line that starts at the margin, so an odd quote cannot unbalance it.
 */
export function functionAround({ masked }: Source, offset: number): string | undefined {
  // At the margin, it is in none.
  if (offset === 0 || masked[offset - 1] === '\n') return undefined;
  let line = '';
  for (let end = offset; end > 0 && !/^[^\s})\]]/.test(line);) {
    const start = masked.lastIndexOf('\n', end - 1) + 1;
    line = masked.slice(start, end);
    end = start - 1;
  }
  const declared =
    /^(?:export\s+)?(?:async\s+)?function\s+([\w$]+)/.exec(line) ??
    /^(?:export\s+)?const\s+([\w$]+)[^=]*=\s*(?:async\s*)?(?:\((?!\s*(?:async\b|\(|function\b))[^;]*(?:=>|[(,{]\s*$)|[\w$]+\s*=>)/.exec(
      line,
    );
  return declared?.[1];
}
