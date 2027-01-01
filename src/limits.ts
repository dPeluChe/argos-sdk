import type { ArgosEvent } from './types.js';

// What ingest stores, in bytes of UTF-8: one more and it refuses the whole event.
const MAX_BYTES = { name: 200, release: 200, environment: 100 } as const;
const MAX_ID_BYTES = 200;

export function byteLength(text: string): number {
  return new TextEncoder().encode(text).length;
}

/** The start of a text that fits, never half a character. */
function cut(text: string, most: number): string {
  // At most three bytes for each unit of length, so a short text needs no count.
  if (text.length * 3 <= most || byteLength(text) <= most) return text;
  let bytes = 0;
  let kept = '';
  for (const char of text) {
    bytes += byteLength(char);
    if (bytes > most) break;
    kept += char;
  }
  return kept;
}

export const idFits = (id: string): boolean => byteLength(id) <= MAX_ID_BYTES;

/**
 * Makes an event one ingest takes. A name, a release and an environment are cut; an id is left
 * out, since half of one may be somebody else's. Returns the ids it left out.
 */
export function fit(event: ArgosEvent): string[] {
  for (const field of ['name', 'release', 'environment'] as const) {
    const value = event[field];
    if (typeof value === 'string') event[field] = cut(value, MAX_BYTES[field]);
  }
  const out: string[] = [];
  for (const field of ['user_id', 'account_id'] as const) {
    const value = event[field];
    if (typeof value !== 'string' || idFits(value)) continue;
    // eslint-disable-next-line @typescript-eslint/no-dynamic-delete -- one of two known names
    delete event[field];
    out.push(field);
  }
  return out;
}
