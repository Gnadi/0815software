import type { ReactNode } from 'react';
import { LanguagePicker } from './LanguagePicker';

/** The line above a public page's title, with the choice of language: a requester never sees the console, where the other one is. */
export function PublicEyebrow({ children }: { children: ReactNode }) {
  return (
    <div className="public__eyebrow public__eyebrow--lang mono">
      <span>{children}</span>
      <LanguagePicker />
    </div>
  );
}
