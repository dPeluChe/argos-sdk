import { uuidv4, uuidv7 } from './ids.js';
import type { KeyValueStore } from './storage.js';

export const SESSION_IDLE_MS = 30 * 60 * 1000;
/** A tab left open all day is not one visit. */
export const SESSION_MAX_MS = 24 * 60 * 60 * 1000;

const VISITOR_ID = 'argos.visitor_id';
const ANON_ID = 'argos.anon_id';
const SESSION_ID = 'argos.session_id';
const SEEN_AT = 'argos.session_seen_at';
const STARTED_AT = 'argos.session_started_at';
const USER_ID = 'argos.user_id';
const ACCOUNT_ID = 'argos.account_id';
const ENTRY_SENT = 'argos.entry_sent';

/**
 * `anon_id` lives in `local` (one device) and the visit in `session`, which the
 * browser client also points at localStorage so every tab shares the visit.
 * Both are read through the stores, so a client rebuilt on the next page still
 * lands on the same ids.
 */
export class Identity {
  constructor(
    private readonly local: KeyValueStore,
    private readonly session: KeyValueStore,
    private readonly now: () => number = Date.now,
  ) {}

  anonId(): string {
    let id = this.local.get(ANON_ID);
    if (!id) {
      id = uuidv4();
      this.local.set(ANON_ID, id);
    }
    return id;
  }

  /**
   * Random id of this browser, for recognising a return visit. Undefined without
   * durable storage: a per-page id would count every page as a new visitor.
   * Separate from `anon_id` so the opt-out and the identity alias stay independent.
   */
  visitorId(): string | undefined {
    if (!this.local.persistent) return undefined;
    let id = this.local.get(VISITOR_ID);
    if (!id || id.length > 64) {
      id = uuidv4();
      this.local.set(VISITOR_ID, id);
    }
    return id;
  }

  /** The session an event belongs to. Tracking *is* the activity signal: it renews the idle window. */
  sessionId(): string {
    const id = this.peekSessionId();
    this.session.set(SEEN_AT, String(this.now()));
    return id;
  }

  /** The current session without counting as activity (background polls, error reports). */
  peekSessionId(): string {
    const at = this.now();
    const seenAt = Number(this.session.get(SEEN_AT));
    const startedAt = Number(this.session.get(STARTED_AT) ?? seenAt);
    const expired =
      !Number.isFinite(seenAt) ||
      at - seenAt >= SESSION_IDLE_MS ||
      !Number.isFinite(startedAt) ||
      at - startedAt >= SESSION_MAX_MS;
    let id = this.session.get(SESSION_ID);
    if (!id || expired) {
      id = uuidv7();
      this.session.set(SESSION_ID, id);
      this.session.set(STARTED_AT, String(at));
      this.session.set(SEEN_AT, String(at));
    }
    return id;
  }

  /**
   * True for the first caller of each visit, false after. Keyed by session id,
   * so a session renewed past the idle window is a new entry.
   */
  claimEntry(): boolean {
    const sessionId = this.sessionId();
    if (this.session.get(ENTRY_SENT) === sessionId) return false;
    this.session.set(ENTRY_SENT, sessionId);
    return true;
  }

  userId(): string | undefined {
    return this.local.get(USER_ID) ?? undefined;
  }

  setUserId(userId: string): void {
    this.local.set(USER_ID, userId);
  }

  accountId(): string | undefined {
    return this.local.get(ACCOUNT_ID) ?? undefined;
  }

  setAccount(accountId: string): void {
    this.local.set(ACCOUNT_ID, accountId);
  }

  /**
   * Signing out forgets the person and the tenant, and keeps the anon id: that
   * one is about this device, and clearing it would count the same browser as a
   * new visitor every time somebody logs out.
   */
  clearUser(): void {
    this.local.remove(USER_ID);
    this.local.remove(ACCOUNT_ID);
  }

  /** Consent withdrawn: nothing that recognises this browser stays on it. */
  forget(here?: boolean): void {
    for (const key of [USER_ID, ACCOUNT_ID, VISITOR_ID, ANON_ID]) this.local.remove(key, here);
    for (const key of [SESSION_ID, SEEN_AT, STARTED_AT, ENTRY_SENT]) this.session.remove(key, here);
  }
}
