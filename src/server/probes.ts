const PROBE_KEY = 'argos.probe';

/** The parts of a Sentry transaction this reads, structural for the same reason as `CorrelatableEvent`. */
export interface ProbeTransaction {
  request?: { url?: string | undefined } | undefined;
  transaction?: string | undefined;
  tags?: Record<string, unknown> | undefined;
  contexts?: { trace?: { data?: Record<string, unknown> | undefined } | undefined } | undefined;
}

/** A Sentry log record: the path travels as the OTel `url.path` attribute. */
export interface ProbeLog {
  attributes?: Record<string, unknown> | undefined;
}

// The same whole-string glob as ingest's httproute.Glob: '*' spans slashes.
function glob(pattern: string, s: string): boolean {
  const [head = '', ...rest] = pattern.split('*');
  if (rest.length === 0) return pattern === s;
  const tail = rest.pop() ?? '';
  if (!s.startsWith(head)) return false;
  let remaining = s.slice(head.length);
  for (const part of rest) {
    const at = remaining.indexOf(part);
    if (at < 0) return false;
    remaining = remaining.slice(at + part.length);
  }
  return remaining.endsWith(tail);
}

export function matchesProbe(globs: readonly string[], path: string): boolean {
  const cut = path.search(/[?#]/);
  const bare = cut < 0 ? path : path.slice(0, cut);
  return globs.some((pattern) => glob(pattern, bare));
}

/** A transaction knows its path from `request.url`, else from a `GET /healthz` name. */
function transactionPath(event: ProbeTransaction): string | undefined {
  const url = event.request?.url;
  if (url) return url.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/?#]*/i, '');
  return event.transaction?.split(' ').pop();
}

export function markTransaction<E extends ProbeTransaction & object>(
  globs: readonly string[],
  event: E,
): E {
  const path = transactionPath(event);
  if (path === undefined || !matchesProbe(globs, path)) return event;
  event.tags = { [PROBE_KEY]: 'true', ...event.tags };
  const trace = event.contexts?.trace;
  if (trace) trace.data = { [PROBE_KEY]: true, ...trace.data };
  return event;
}

export function markLog<L extends ProbeLog & object>(globs: readonly string[], log: L): L {
  const path = log.attributes?.['url.path'];
  if (typeof path !== 'string' || !matchesProbe(globs, path)) return log;
  log.attributes = { [PROBE_KEY]: true, ...log.attributes };
  return log;
}
