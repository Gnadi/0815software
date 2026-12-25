import type { FieldDef, ResourceDef } from '../shared/resources';
import { language, said, t } from './i18n';

/**
 * The names of the configured data model (`shared/resources.ts`) in the
 * reader's language. The model itself stays as the server sent it: field names
 * and options are what is filtered by and saved, and one without a translation
 * reads as it was written.
 */
export const labelOf = (named: Pick<ResourceDef | FieldDef, 'label'>): string => said(named.label);

/** Inside a sentence: "Search customers…", while a German noun keeps its capital. */
export const labelInText = (named: Pick<ResourceDef, 'label'>): string => (language() === 'en' ? named.label.toLowerCase() : labelOf(named));

export const optionText = (option: string): string => said(option);

export const yesNo = (value: unknown): string => (value ? t('YES') : t('NO'));

/** "Name is required": the server puts the field's name in front of what is wrong with it. */
export function refusalText(resource: ResourceDef, detail: { field: string; message: string }): string {
  const field = resource.fields.find((f) => f.name === detail.field);
  if (!field || !detail.message.startsWith(`${field.label} `)) return said(detail.message);
  return `${labelOf(field)} ${said(detail.message.slice(field.label.length + 1))}`;
}
