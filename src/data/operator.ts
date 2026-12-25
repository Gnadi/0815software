import readme from '../../README.md?raw';

/**
 * Who runs this site, for the imprint, the privacy policy and the footer.
 *
 * Not decided yet, so it says so — in both languages, in the same words
 * everywhere. An invented company with an invented VAT number reads like a real
 * one, which is worse than a gap. Fill in ONLY this file once the operator is
 * defined; every page reads it from here.
 */
export const NOT_DEFINED = '[not yet defined · noch nicht festgelegt]';

export const operator = {
  /** The person or company responsible, as registered. */
  name: NOT_DEFINED,
  legalForm: NOT_DEFINED,
  /** Full postal address: street, number, postcode, town. */
  address: NOT_DEFINED,
  /** Commercial register number and court, if registered. */
  register: NOT_DEFINED,
  vatId: NOT_DEFINED,
  /** Managing directors, for a company. */
  management: NOT_DEFINED,
  /** Trade authority, chamber and professional rules, where they apply. */
  authority: NOT_DEFINED,
  contentResponsible: NOT_DEFINED,
  email: 'hello@0815software.com',
};

/** "2026 Johannes Gnadlinger" — from the README: the AGPL's text in LICENSE names only its own author. */
export const copyrightNotice = readme.match(/^Copyright \(C\) (.+)$/m)![1]!.trim();
