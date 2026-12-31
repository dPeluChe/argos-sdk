import type { KeyValueStore } from './storage.js';

const DECISION = 'argos.consent';

export type ConsentState = 'granted' | 'denied' | 'unknown';
export type PrivacySignal = 'gpc' | 'dnt';

interface SignalSource {
  globalPrivacyControl?: boolean;
  doNotTrack?: string | null;
}

/** What the browser itself says: Global Privacy Control, or Do Not Track in any of its spellings. */
export function privacySignal(): PrivacySignal | undefined {
  const nav = globalThis.navigator as SignalSource | undefined;
  if (nav?.globalPrivacyControl === true) return 'gpc';
  // Safari and old IE expose DNT on window, and 'yes' is Firefox's old value.
  const dnt = [nav?.doNotTrack, (globalThis as SignalSource).doNotTrack];
  return dnt.some((value) => value === '1' || value === 'yes') ? 'dnt' : undefined;
}

/**
 * Whether this visitor has agreed to be measured.
 *
 * Off by default (`requireConsent: false`), so an install that does not need a
 * gate keeps working exactly as before and nobody's data quietly stops
 * arriving after an upgrade. Turned on, nothing is stored and nothing is sent
 * until consent is granted — not buffered until then, **dropped**: holding
 * events collected before a yes and releasing them after it is still having
 * collected them before the yes.
 *
 * With the gate on, a GPC or Do Not Track signal reads as a refusal until the
 * app records a choice of its own: a banner click outranks a browser default,
 * and without the gate the signal is ignored. It is read live and never stored.
 *
 * The decision itself is stored. A gate that forgets is a gate that asks on
 * every page, and the answer to that is always the banner everyone clicks away.
 */
export class Consent {
  constructor(
    private readonly store: KeyValueStore,
    private readonly required: boolean,
  ) {}

  private stored(): 'granted' | 'denied' | undefined {
    const stored = this.store.get(DECISION);
    return stored === 'granted' || stored === 'denied' ? stored : undefined;
  }

  /** The browser signal in force, only for installs that asked for the gate. */
  signal(): PrivacySignal | undefined {
    return this.required ? privacySignal() : undefined;
  }

  /** The signal, when it alone is why the state is `denied`; for the debug log. */
  cause(): PrivacySignal | undefined {
    return this.stored() ? undefined : this.signal();
  }

  state(): ConsentState {
    return this.stored() ?? (this.signal() ? 'denied' : 'unknown');
  }

  /** True when the SDK may store an identity and send an event. */
  allowed(): boolean {
    if (!this.required) return this.state() !== 'denied';
    return this.state() === 'granted';
  }

  /** Runs `then` when another tab of this site records a choice. Returns the undo. */
  onOtherTab(then: (decision: string | null) => void): () => void {
    const listener = (event: StorageEvent): void => {
      if (event.key === DECISION) then(event.newValue);
    };
    try {
      globalThis.addEventListener('storage', listener);
      return () => {
        globalThis.removeEventListener('storage', listener);
      };
    } catch {
      return () => undefined;
    }
  }

  grant(): void {
    this.store.set(DECISION, 'granted');
  }

  /**
   * A refusal outranks everything, including an install that does not require
   * consent: a visitor who has said no has said no, and a later page that
   * simply forgot to switch the gate on must not read as a fresh yes. This is
   * the one direction that must be sticky, which is why `allowed()` checks for
   * `denied` even when consent is not required.
   */
  revoke(): void {
    this.store.set(DECISION, 'denied');
  }
}
