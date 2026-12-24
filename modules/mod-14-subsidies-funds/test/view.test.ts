import { describe, expect, it } from 'vitest';
import { countsAsInput } from '../src/unsaved';
import { hashOf, viewOf, type Screens } from '../src/view';

/**
 * A screen and its address are the same thing twice (src/view.ts, copy-in).
 * What does not survive the way there and back opens the wrong record from a
 * link, or a white page; what an address may not name must not open at all.
 */

type View =
  | { name: 'list'; status?: string }
  | { name: 'record'; id: number }
  | { name: 'editor'; id: number | null }
  | { name: 'ticket'; ref: string }
  | { name: 'shown-once'; codes: string[] };

const SCREENS: Screens<View> = { list: ['status?'], record: ['id'], editor: ['id'], ticket: ['ref'], 'shown-once': null };

describe('the address of a screen', () => {
  it('leads back to the same screen', () => {
    const views: View[] = [
      { name: 'list' },
      { name: 'list', status: 'overdue' },
      { name: 'record', id: 12 },
      { name: 'editor', id: null },
      { name: 'ticket', ref: 'TKT-2026-0001' },
      // Text that looks like something else stays text.
      { name: 'ticket', ref: '0012' },
      { name: 'ticket', ref: 'null' },
      { name: 'ticket', ref: '"quoted" & more ?=#' },
      { name: 'ticket', ref: '' },
    ];
    for (const view of views) expect(viewOf(hashOf(view, SCREENS)!, SCREENS), JSON.stringify(view)).toEqual(view);
    expect(hashOf({ name: 'record', id: 12 }, SCREENS)).toBe('#record?id=12');
  });

  it('names nothing where nothing may be passed on', () => {
    expect(hashOf({ name: 'shown-once', codes: ['a'] }, SCREENS)).toBeNull();
    expect(viewOf('#shown-once', SCREENS)).toBeNull();
  });

  it('opens no screen that does not exist, or that lacks what it needs', () => {
    for (const hash of ['', '#', '#nowhere', '#record', '#record?other=1', '#constructor', '#__proto__', '#toString?id=1']) {
      expect(viewOf(hash, SCREENS), hash).toBeNull();
    }
  });

  it('takes only the fields the screen has', () => {
    expect(viewOf('#record?id=3&admin=true&__proto__=x', SCREENS)).toEqual({ name: 'record', id: 3 });
  });
});

describe('what counts as unsaved', () => {
  it('is everything typed but a search', () => {
    expect(countsAsInput({ type: 'text' })).toBe(true);
    expect(countsAsInput({ type: 'textarea' })).toBe(true);
    expect(countsAsInput({ type: 'search' })).toBe(false);
  });
});
