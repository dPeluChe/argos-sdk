import type { ArgosClient } from './client.js';
import { withoutSecrets } from './secrets.js';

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

/** Where a Sentry error carries URLs. Not on `CorrelatableEvent`: hosts would have to match it. */
interface ErrorUrls {
  request?: { url?: string; query_string?: unknown; headers?: Record<string, string> };
  breadcrumbs?: { data?: Record<string, unknown> }[];
  exception?: { values?: { stacktrace?: { frames?: object[] } }[] };
}

function clean(holder: object | undefined, ...keys: string[]): void {
  const fields = holder as Record<string, unknown> | undefined;
  for (const key of keys) {
    const url = fields?.[key];
    if (fields && typeof url === 'string') fields[key] = withoutSecrets(url);
  }
}

/** Masks the secrets in the URLs of an error. Never throws: that would lose the error. */
export function cleanUrls(event: object): void {
  try {
    const { request, breadcrumbs, exception } = event as ErrorUrls;
    clean(request, 'url');
    clean(request?.headers, 'Referer', 'referer');
    if (request && typeof request.query_string === 'string') {
      // The rules look for what precedes a name, and this one comes without its `?`.
      request.query_string = withoutSecrets(`?${request.query_string}`).slice(1);
    }
    for (const crumb of breadcrumbs ?? []) clean(crumb.data, 'url', 'from', 'to');
    // The frame of an inline script is named after the page.
    for (const { stacktrace } of exception?.values ?? []) {
      for (const frame of stacktrace?.frames ?? []) clean(frame, 'filename', 'abs_path');
    }
  } catch {
    // A frozen or odd event goes out as it came.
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
