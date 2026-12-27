import type { ArgosClient } from './client.js';
import { withoutSecrets, withoutSecretsInText } from './secrets.js';

/**
 * The shape this needs off a Sentry event, declared structurally so no Sentry
 * package is imported. Keeping zero runtime dependencies is the reason; the
 * happy side effect is that this works against every Sentry SDK major, since
 * `tags` and `user.id` have not changed across any of them.
 *
 * No index signature: Sentry's `ErrorEvent` is an interface without one, and
 * would not be assignable. `| undefined` keeps `exactOptionalPropertyTypes` hosts happy.
 */
export interface CorrelatableEvent {
  tags?: Record<string, unknown> | undefined;
  user?: { id?: string | number | undefined } | undefined;
}

const URL_FIELD = /^(?:url|from|to|referer|filename|abs_path|code_file)$/i;
const QUERY_FIELD = /(?:^|[._])(?:query|query_string|fragment)$/;
const MAX_DEPTH = 100;

/**
 * A masked copy: the values of a breadcrumb can be the live objects of the host
 * app. `copies` keeps a cycle a cycle, or it would unroll into megabytes.
 */
function mask(
  value: unknown,
  prose: boolean,
  copies = new Map<object, unknown>(),
  field = '',
  depth = 0,
): unknown {
  if (typeof value === 'string') {
    // The rules look for what precedes a name, and a query comes without its `?`. SQL has spaces.
    if (QUERY_FIELD.test(field) && !/\s/.test(value)) return withoutSecrets(`?${value}`).slice(1);
    if (URL_FIELD.test(field)) return withoutSecrets(value);
    return prose ? withoutSecretsInText(value) : value;
  }
  if (typeof value !== 'object' || value === null || depth === MAX_DEPTH) return value;
  if (copies.has(value)) return copies.get(value);
  if (Array.isArray(value)) {
    const list: unknown[] = [];
    copies.set(value, list);
    for (const item of value) list.push(mask(item, prose, copies, field, depth + 1));
    return list;
  }
  const proto: unknown = Object.getPrototypeOf(value);
  if (proto !== null && proto !== Object.prototype) return value;
  const copy = Object.create(proto) as Record<string, unknown>;
  copies.set(value, copy);
  for (const [key, item] of Object.entries(value)) {
    copy[key] = mask(item, prose, copies, key, depth + 1);
  }
  return copy;
}

/** Masks the secrets in the URLs of an error. Its message stays: it decides the issue. */
export function cleanUrls(event: object): void {
  const parts = event as Record<string, unknown>;
  for (const part of ['request', 'breadcrumbs', 'exception', 'debug_meta']) {
    try {
      if (parts[part]) parts[part] = mask(parts[part], part === 'breadcrumbs');
    } catch {
      // Each part alone: an odd one must not leave the others unmasked, nor lose the error.
    }
  }
}

/**
 * Stamps this visit onto an event Argos does not own, so an error and the
 * clicks around it land in one session.
 *
 * Read per event, never cached: the session is renewed after 30 minutes of
 * inactivity, and an error is exactly the kind of thing that arrives after a
 * long idle. A value captured at `init` would file it under a session that
 * ended.
 *
 * Values already on the event win. Only Argos writes these keys, so a caller
 * who set one did it deliberately.
 *
 * The secrets in its URLs are masked first, with or without consent.
 *
 * `& object` sidesteps the weak-type check, so an event with neither key still passes.
 */
export function correlate<E extends CorrelatableEvent & object>(
  event: E,
  client: ArgosClient,
): E & CorrelatableEvent {
  cleanUrls(event);
  // Reading the correlation creates and stores an anon_id, which consent forbids.
  if (!client.collecting()) return event;
  const spine = client.correlation();

  event.tags = { ...spine, ...event.tags };

  // Sentry's own `user.id` is what ingest reads for the user column, so an app
  // that called `identify` should not also have to call `Sentry.setUser`.
  if (spine.argos_user_id !== undefined && event.user?.id === undefined) {
    event.user = { ...event.user, id: spine.argos_user_id };
  }

  return event;
}
