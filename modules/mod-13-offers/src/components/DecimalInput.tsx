import { useEffect, useRef, type InputHTMLAttributes } from 'react';
import { parseDecimal, parseEurToCents, readBack } from '../numbers';
import { t } from '../i18n';

interface Props extends Omit<InputHTMLAttributes<HTMLInputElement>, 'value' | 'onChange' | 'type' | 'min' | 'max'> {
  value: string;
  onText: (text: string) => void;
  /** An amount in euros: at most two decimals, never negative. */
  money?: boolean;
  /** Negative numbers make sense here (a correction). */
  signed?: boolean;
}

/**
 * A field for a number, as text: a browser's number field drops or reinterprets
 * the separators before anyone can look (src/numbers.ts). What cannot be read
 * is said at the field and stops the form; what was typed with a point is
 * shown the way it was understood.
 */
export function DecimalInput({ value, onText, money = false, signed = false, className = 'field__input', ...rest }: Props) {
  const ref = useRef<HTMLInputElement>(null);
  const typed = value.trim();
  const cents = money ? parseEurToCents(typed) : null;
  const read = money ? (cents === null ? null : cents / 100) : parseDecimal(typed);
  let problem = '';
  if (typed !== '' && read === null) problem = money ? t('Not an amount — e.g. 1.250,00') : t('Not a number — e.g. 1.250,5');
  else if (typed !== '' && !signed && read! < 0) problem = t('Not below zero');

  // The browser refuses to submit the form and names the field.
  useEffect(() => ref.current?.setCustomValidity(problem), [problem]);

  const unclear = /[.'’]/.test(typed) || (typed.match(/,/g)?.length ?? 0) > 1;
  return (
    <>
      <input
        {...rest}
        ref={ref}
        className={className}
        // The iOS decimal pad has no minus.
        inputMode={signed ? 'text' : 'decimal'}
        aria-invalid={problem !== '' || undefined}
        value={value}
        onChange={(e) => onText(e.target.value)}
      />
      {problem !== '' ? (
        <span className="field__read field__read--bad mono" role="alert">
          {problem}
        </span>
      ) : (
        unclear && read !== null && <span className="field__read mono">= {readBack(read, money ? 2 : 0)}</span>
      )}
    </>
  );
}
