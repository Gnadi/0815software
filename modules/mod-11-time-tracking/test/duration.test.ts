import { describe, expect, it } from 'vitest';
import { parseDuration, parseHours } from '../src/format.js';

describe('durations typed into the day sheet', () => {
  it.each<[string, number | null]>([
    ['90', 90],
    ['90m', 90],
    ['90 min', 90],
    ['1:30', 90],
    ['1,5', 90],
    ['1.5h', 90],
    ['2h', 120],
    // With a decimal separator it is hours, whole or not: "8,0" was 8 minutes.
    ['8,0', 480],
    ['8.0', 480],
    ['7,5', 450],
    ['', null],
    ['0', null],
    ['-1:00', null],
    ['1:75', null],
    ['acht', null],
  ])('%j → %j minutes', (text, minutes) => {
    expect(parseDuration(text)).toBe(minutes);
  });

  it('everywhere else a bare number is hours', () => {
    expect(parseHours('8')).toBe(480);
    expect(parseHours('-2:15')).toBe(-135);
  });
});
