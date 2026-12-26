import { LANGUAGES } from '../../shared/locales';
import { language, switchLanguage, t, verbatim } from '../i18n';
import { forgetAll, mayLeave } from '../unsaved';

/** The language of the screens, for this browser (copy-in). */
export function LanguagePicker() {
  return (
    <select
      className="mono"
      // Styled here: eighteen stylesheets differ, this must not.
      style={{ justifySelf: 'start', maxWidth: '100%', padding: '4px 6px', fontSize: 'inherit', color: 'inherit', background: 'transparent', border: '1px solid currentColor', borderRadius: 2 }}
      // In English, too: who cannot read the screen looks for a word they know.
      aria-label={language() === 'en' ? t('Language') : verbatim(`${t('Language')} / Language`)}
      value={language()}
      onChange={(e) => {
        if (!mayLeave()) return;
        forgetAll();
        switchLanguage(e.target.value);
      }}
    >
      {Object.entries(LANGUAGES).map(([code, { name }]) => (
        <option key={code} value={code} lang={code} style={{ color: '#111', background: '#fff' }}>
          {name}
        </option>
      ))}
    </select>
  );
}
