import { closestOnPath } from './clicks.js';
import { withoutSecrets } from './secrets.js';
import type { Props } from './types.js';

/** Clicks inside an element with this attribute are never reported here. */
const IGNORE = '[data-argos-ignore]';
const ACTIONABLE =
  'a[href],button,summary,input[type=button],input[type=submit],input[type=image],[role=button],[role=link],[role=menuitem],[role=tab]';
/** Fields where repeated clicks are how one uses them. */
const FIELDS =
  'input:not([type=button],[type=submit],[type=image]),select,textarea,[contenteditable]';

const RAGE_CLICKS = 3;
const RAGE_GAP_MS = 1_000;
const RAGE_RADIUS_PX = 30;
/** How long the page has to answer a click before it counts as dead. */
const ANSWER_MS = 2_500;
/** A broken page must not become a flood. */
const MAX_PER_PAGE_LOAD = 20;

/** What counts as an answer besides a change in the document. */
const ANSWERS = [
  'scroll',
  'selectionchange',
  'input',
  'change',
  'invalid',
  'toggle',
  'play',
  'pause',
  'visibilitychange',
];
const WINDOW_ANSWERS = ['blur', 'beforeunload', 'pagehide', 'popstate', 'hashchange'];
/** Pressing the tab or page one is already on has nothing to change. */
const CURRENT = '[aria-selected=true],[aria-current]:not([aria-current=false])';

const MAX_SELECTOR = 200;
const MAX_DEPTH = 4;
/** Generated ids and classes change by row or by build; those with digits are left out. */
const STABLE = /^[a-z][a-z_-]*$/i;

/** Where a click landed, from tags and code-given names, never from the text. */
export function selectorOf(element: Element): string {
  const parts: string[] = [];
  let node: Element | null = element;
  while (node && parts.length < MAX_DEPTH && node !== document.body) {
    const part = describe(node);
    parts.unshift(part.text);
    if (part.unique) break;
    node = node.parentElement;
  }
  return parts.join(' > ').slice(0, MAX_SELECTOR);
}

function describe(node: Element): { text: string; unique: boolean } {
  const tag = node.localName;
  for (const name of ['data-argos-event', 'data-testid']) {
    const value = node.getAttribute(name);
    if (value && STABLE.test(value)) return { text: `${tag}[${name}="${value}"]`, unique: true };
  }
  if (STABLE.test(node.id)) return { text: `${tag}#${node.id}`, unique: true };
  const role = node.getAttribute('role');
  const classes = Array.from(node.classList).filter((name) => STABLE.test(name));
  return {
    text:
      [tag, ...classes.slice(0, 2)].join('.') + (role && STABLE.test(role) ? `[role=${role}]` : ''),
    unique: false,
  };
}

const DOWNLOAD_OR_TAB = 'a[download],a[target]:not([target=""],[target=_self])';

/**
 * True when the browser answers by itself, outside this page: a new tab, a file,
 * another program. `link` is the one around the click, which may hold a button.
 */
function leavesThePage(link: Element | undefined, event: MouseEvent): boolean {
  if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return true;
  if (!link) return false;
  const href = link.getAttribute('href') ?? '';
  return (
    link.matches(DOWNLOAD_OR_TAB) ||
    (/^[a-z][a-z+.-]*:/i.test(href) && !/^(https?|javascript):/i.test(href))
  );
}

/** A link that loads another page unless a handler takes over. */
function navigates(link: Element | undefined): boolean {
  const href = link?.getAttribute('href') ?? '';
  return href !== '' && !href.startsWith('#') && !/^javascript:/i.test(href);
}

/**
 * `rage_click`: several fast clicks on one spot. `dead_click`: a click on
 * something that looks clickable and nothing on the page answered. Both carry a
 * selector and the path. See docs/DEVELOPMENT.md, "Frustration".
 */
export class FrustrationTracker {
  private streak = { count: 0, at: 0, x: 0, y: 0 };
  private left = MAX_PER_PAGE_LOAD;
  private pending: { selector: string; path: string; event: Event; navigates: boolean } | undefined;
  private observer: MutationObserver | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private answered = false;
  private submit: Event | undefined;

  /** `emit` answers whether the event was taken: one refused for consent costs nothing. */
  constructor(private readonly emit: (name: string, props: Props) => boolean) {}

  start(): void {
    const doc = globalThis.document as Document | undefined;
    doc?.addEventListener('pointerdown', this.onPress, { capture: true, passive: true });
    doc?.addEventListener('click', this.onClick, { capture: true, passive: true });
  }

  stop(): void {
    const doc = globalThis.document as Document | undefined;
    doc?.removeEventListener('pointerdown', this.onPress, { capture: true });
    doc?.removeEventListener('click', this.onClick, { capture: true });
    this.unwatch();
  }

  /** Menus often open on press, before the click exists. */
  private readonly onPress = (event: Event): void => {
    if (this.left > 0 && !this.pending && closestOnPath(event, ACTIONABLE)) this.watch(event);
  };

  private readonly onClick = (event: MouseEvent): void => {
    // detail 0 is the keyboard or a script, which have no spot on the page.
    if (this.left <= 0 || event.detail === 0 || closestOnPath(event, IGNORE)) return;
    const path = withoutSecrets(location.pathname);
    this.rage(event, path);
    const target = closestOnPath(event, ACTIONABLE);
    const link = closestOnPath(event, 'a[href]');
    if (!target || this.pending || target.matches(CURRENT) || leavesThePage(link, event)) return;
    if (!this.observer) this.watch(event);
    this.pending = { selector: selectorOf(target), path, event, navigates: navigates(link) };
  };

  private rage(event: MouseEvent, path: string): void {
    const { streak } = this;
    const at = Date.now();
    const near = Math.hypot(event.clientX - streak.x, event.clientY - streak.y) <= RAGE_RADIUS_PX;
    const count = near && at - streak.at <= RAGE_GAP_MS ? streak.count + 1 : 1;
    this.streak = { count, at, x: event.clientX, y: event.clientY };
    // Once per streak. Fast clicks also select text or step a number, on purpose.
    if (count !== RAGE_CLICKS || closestOnPath(event, FIELDS)) return;
    if (getSelection()?.isCollapsed === false) return;
    const target = closestOnPath(event, ACTIONABLE) ?? closestOnPath(event, '*');
    const selector = target && selectorOf(target);
    if (selector) this.report('rage_click', selector, path);
  }

  private report(name: string, selector: string, path: string): void {
    if (this.emit(name, { selector, path })) this.left -= 1;
  }

  private watch(event: Event): void {
    this.unwatch();
    this.answered = false;
    this.submit = undefined;
    this.observer = new MutationObserver(this.onAnswer);
    const changes = { subtree: true, childList: true, attributes: true, characterData: true };
    this.observer.observe(document, changes);
    // A change inside a shadow root is not seen from outside it.
    for (const node of event.composedPath()) {
      if (node instanceof ShadowRoot) this.observer.observe(node, changes);
    }
    for (const type of ANSWERS)
      document.addEventListener(type, this.onAnswer, { capture: true, passive: true });
    document.addEventListener('submit', this.onSubmit, { capture: true });
    for (const type of WINDOW_ANSWERS) addEventListener(type, this.onAnswer);
    this.timer = setTimeout(this.onTimeout, ANSWER_MS);
  }

  private readonly onSubmit = (event: Event): void => {
    this.submit = event;
  };

  private readonly onAnswer = (): void => {
    this.answered = true;
    this.observer?.disconnect();
  };

  private readonly onTimeout = (): void => {
    const { pending, submit } = this;
    const answered = this.answered || Boolean(this.observer?.takeRecords().length);
    this.unwatch();
    // A form or a link no handler took over: the browser is loading the next page.
    const leaving = submit && !submit.defaultPrevented;
    if (!pending || answered || leaving || (pending.navigates && !pending.event.defaultPrevented))
      return;
    this.report('dead_click', pending.selector, pending.path);
  };

  private unwatch(): void {
    clearTimeout(this.timer);
    this.observer?.disconnect();
    this.observer = undefined;
    this.pending = undefined;
    for (const type of ANSWERS)
      document.removeEventListener(type, this.onAnswer, { capture: true });
    document.removeEventListener('submit', this.onSubmit, { capture: true });
    for (const type of WINDOW_ANSWERS) removeEventListener(type, this.onAnswer);
  }
}
