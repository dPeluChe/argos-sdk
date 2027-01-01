import { describe, expect, it } from 'vitest';
import { byteLength, fit } from '../src/limits.js';
import type { ArgosEvent } from '../src/types.js';

const event = (fields: Partial<ArgosEvent>): ArgosEvent =>
  ({ event_id: 'x', event_time: 'x', kind: 'product', name: 'x', ...fields }) as ArgosEvent;

describe('fit', () => {
  it('cuts by bytes and never through a character', () => {
    const e = event({
      name: 'ñ'.repeat(150),
      release: 'a' + '🛒'.repeat(60),
      environment: 'é'.repeat(51),
    });
    expect(fit(e)).toEqual([]);
    expect(e.name).toBe('ñ'.repeat(100));
    expect(e.release).toBe('a' + '🛒'.repeat(49));
    expect(e.environment).toBe('é'.repeat(50));
  });

  it('leaves alone what fits to the byte', () => {
    const e = event({ name: '🛒'.repeat(50), user_id: 'ñ'.repeat(100), account_id: 'acme' });
    const before = { ...e };
    expect(fit(e)).toEqual([]);
    expect(e).toEqual(before);
    expect(byteLength(e.name)).toBe(200);
  });

  it('leaves out an id that does not fit, since half of one may be somebody else', () => {
    const e = event({ user_id: 'ñ'.repeat(101), account_id: 'a'.repeat(201) });
    expect(fit(e)).toEqual(['user_id', 'account_id']);
    expect(Object.keys(e)).not.toContain('user_id');
    expect(Object.keys(e)).not.toContain('account_id');
  });
});
