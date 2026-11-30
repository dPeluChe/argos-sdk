import type { Props } from './types.js';

/** The attribute that names the event, and the prefix its props come from. */
export const EVENT_ATTRIBUTE = 'data-argos-event';
const PROP_PREFIX = 'data-argos-event-';

/** Wire limits, matched to the product event contract so a value that would be
 *  truncated server-side is truncated here instead of arriving surprising. */
const MAX_NAME = 200;
const MAX_VALUE = 500;
/** A dataset with fifty keys is a mistake, not instrumentation. Extra keys are
 *  dropped rather than the whole event, which would lose the click entirely. */
const MAX_PROPS = 20;

/**
 * Reads the event off one element. Exported for the test and for callers who
 * dispatch clicks themselves — a framework that swallows the real event can
 * still hand its node here.
 */
export function eventFrom(element: Element): { name: string; props: Props } | undefined {
  const name = element.getAttribute(EVENT_ATTRIBUTE)?.trim().slice(0, MAX_NAME);
  if (!name) return undefined;

  const props: Props = {};
  let count = 0;
  for (const attribute of Array.from(element.attributes)) {
    if (!attribute.name.startsWith(PROP_PREFIX)) continue;
    const key = attribute.name.slice(PROP_PREFIX.length);
    if (!key || count >= MAX_PROPS) continue;
    props[key] = attribute.value.slice(0, MAX_VALUE);
    count += 1;
  }
  return { name, props };
}

// auxclick so a reader can see the middle click, which opens a tab without firing click.
const CLICK_TYPES = ['click', 'auxclick'];

/** Turns one click into an event, or nothing. */
export type ClickReader = (event: MouseEvent) => { name: string; props: Props } | undefined;

/**
 * The nearest element on the click's path matching `selector`. The composed
 * path crosses shadow roots, so a click inside a web component still finds it.
 */
export function closestOnPath(event: Event, selector: string): Element | undefined {
  const path = event.composedPath();
  const nodes = path.length ? path : [event.target];
  for (const node of nodes) {
    if (node instanceof Element && node.matches(selector)) return node;
  }
  return undefined;
}

/** The `data-argos-event` reader: a primary click on the nearest marked ancestor. */
export const markedClick: ClickReader = (event) => {
  if (event.type !== 'click') return undefined;
  // Nearest marked ancestor, so marking a button still reports when the click
  // lands on the icon or the text node inside it.
  const marked = closestOnPath(event, `[${EVENT_ATTRIBUTE}]`);
  return marked ? eventFrom(marked) : undefined;
};

/**
 * Click tracking without writing JavaScript for each event: mark the element
 * and it reports itself. Outbound links and downloads ride the same listener
 * as extra readers.
 *
 * One delegated listener rather than one per element, because the elements a
 * single-page app cares about are mounted and unmounted constantly and a
 * per-element listener would need a mutation observer to keep up — and would
 * leak the ones it missed.
 *
 * The listener is passive and never calls preventDefault. An analytics
 * listener that can cancel a click can break a checkout button, and a
 * navigation that leaves the page is covered by the unload flush the transport
 * already installs.
 */
export class ClickTracker {
  private listener: ((event: Event) => void) | undefined;

  constructor(
    private readonly emit: (name: string, props: Props) => void,
    private readonly readers: ClickReader[] = [markedClick],
  ) {}

  start(): void {
    if (this.listener) return;
    const target = globalThis.document as Document | undefined;
    if (!target) return;

    this.listener = (event: Event) => {
      this.capture(event as MouseEvent);
    };
    // Capture phase: a handler that stops propagation on the way up — common in
    // menus and modals — would otherwise silently delete the event.
    for (const type of CLICK_TYPES) {
      target.addEventListener(type, this.listener, { capture: true, passive: true });
    }
  }

  stop(): void {
    if (!this.listener) return;
    const target = globalThis.document as Document | undefined;
    for (const type of CLICK_TYPES) {
      target?.removeEventListener(type, this.listener, { capture: true });
    }
    this.listener = undefined;
  }

  private capture(event: MouseEvent): void {
    for (const read of this.readers) {
      const found = read(event);
      if (found) this.emit(found.name, found.props);
    }
  }
}
