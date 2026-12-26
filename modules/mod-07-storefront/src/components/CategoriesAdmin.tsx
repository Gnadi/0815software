import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { admin, ApiError, type AdminCategory } from '../api';
import { t } from '../i18n';

export function CategoriesAdmin({ onAuthLost }: { onAuthLost: () => void }) {
  const [categories, setCategories] = useState<AdminCategory[]>([]);
  const [error, setError] = useState('');
  const [name, setName] = useState('');
  const [editing, setEditing] = useState<{ id: number; name: string; position: string } | null>(null);
  const [busy, setBusy] = useState(false);

  const guard = useCallback(
    (err: unknown, fallback: string): string => {
      if (err instanceof ApiError && err.status === 401) {
        onAuthLost();
        return '';
      }
      return err instanceof ApiError ? err.message : fallback;
    },
    [onAuthLost],
  );

  const load = useCallback(async () => {
    try {
      setCategories((await admin.categories()).categories);
    } catch (err) {
      setError(guard(err, t('Could not load categories')));
    }
  }, [guard]);

  useEffect(() => {
    void load();
  }, [load]);

  async function create(event: FormEvent) {
    event.preventDefault();
    if (!name.trim()) return;
    setBusy(true);
    setError('');
    try {
      await admin.createCategory({ name: name.trim(), position: categories.length + 1 });
      setName('');
      await load();
    } catch (err) {
      setError(guard(err, t('Could not create the category')));
    } finally {
      setBusy(false);
    }
  }

  async function saveEdit() {
    if (!editing) return;
    setBusy(true);
    setError('');
    try {
      await admin.updateCategory(editing.id, {
        name: editing.name,
        position: Number(editing.position) || 0,
      });
      setEditing(null);
      await load();
    } catch (err) {
      setError(guard(err, t('Could not save the category')));
    } finally {
      setBusy(false);
    }
  }

  async function remove(category: AdminCategory) {
    if (!window.confirm(t('Delete category "{name}"?', { name: category.name }))) return;
    setError('');
    try {
      await admin.deleteCategory(category.id);
      await load();
    } catch (err) {
      setError(guard(err, t('Could not delete the category')));
    }
  }

  return (
    <section>
      <div className="resource__head">
        <div>
          <p className="resource__eyebrow mono">{t('CATEGORIES')}</p>
          <h1 className="resource__title">{t('Categories')}</h1>
          <p className="resource__desc">{t('Position controls the shop\'s ordering. A category with products cannot be deleted.')}</p>
        </div>
      </div>

      {error && <div className="resource__error mono" role="alert">{error}</div>}

      <form className="toolbar" onSubmit={(e) => void create(e)}>
        <input aria-label={t('New category name')}
          className="field__input toolbar__search"
          placeholder={t('New category name…')}
          value={name}
          onChange={(e) => setName(e.target.value)}
        />
        <button className="btn btn--primary" type="submit" disabled={busy || !name.trim()}>
          {t('ADD +')}
        </button>
      </form>

      <div className="table-wrap">
        <table className="table">
          <thead>
            <tr>
              <th className="mono">{t('POS')}</th>
              <th className="mono">{t('NAME')}</th>
              <th className="mono">{t('PRODUCTS')}</th>
              <th className="mono">{t('ACTIONS')}</th>
            </tr>
          </thead>
          <tbody>
            {categories.map((c) => (
              <tr key={c.id}>
                {editing?.id === c.id ? (
                  <>
                    <td>
                      <input aria-label={t('Position of {name}', { name: editing.name })}
                        className="field__input cartline__qty mono"
                        type="number"
                        value={editing.position}
                        onChange={(e) => setEditing({ ...editing, position: e.target.value })}
                      />
                    </td>
                    <td>
                      <input aria-label={t('Category name')}
                        className="field__input"
                        value={editing.name}
                        onChange={(e) => setEditing({ ...editing, name: e.target.value })}
                      />
                    </td>
                    <td className="table__num mono">{c.product_count}</td>
                    <td>
                      <div className="table__rowactions">
                        <button className="rowbtn mono" onClick={() => void saveEdit()} disabled={busy}>
                          {t('SAVE')}
                        </button>
                        <button className="rowbtn mono" onClick={() => setEditing(null)}>
                          {t('CANCEL')}
                        </button>
                      </div>
                    </td>
                  </>
                ) : (
                  <>
                    <td className="table__num mono">{c.position}</td>
                    <td>{c.name}</td>
                    <td className="table__num mono">{c.product_count}</td>
                    <td>
                      <div className="table__rowactions">
                        <button
                          className="rowbtn mono"
                          onClick={() => setEditing({ id: c.id, name: c.name, position: String(c.position) })}
                        >
                          {t('EDIT')}
                        </button>
                        <button
                          className="rowbtn rowbtn--danger mono"
                          onClick={() => void remove(c)}
                          disabled={c.product_count > 0}
                          title={c.product_count > 0 ? t('Move or delete its products first') : undefined}
                        >
                          {t('DELETE')}
                        </button>
                      </div>
                    </td>
                  </>
                )}
              </tr>
            ))}
            {categories.length === 0 && (
              <tr>
                <td className="table__empty mono" colSpan={4}>{t('NO CATEGORIES')}</td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </section>
  );
}
