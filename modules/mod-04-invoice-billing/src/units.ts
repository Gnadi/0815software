import { UNITS, withUnit, type UnitCode } from '../shared/units';
import { said } from './i18n';

/** The units of a line, in the reader's language; stored and sent is the code (shared/units.ts). */
export const UNIT_NAME = Object.fromEntries(Object.entries(UNITS).map(([code, unit]) => [code, said(unit.name)])) as Record<UnitCode, string>;

/** "7,5 h", "3" — with the short form an invoice in the reader's language has. */
export const withUnitLabel = (quantity: string, unit: string | null | undefined): string => withUnit(quantity, unit, said);
