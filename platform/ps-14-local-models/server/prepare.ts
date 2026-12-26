import type { Models } from './models.js';

/** Between two looks while the engine starts or a download runs. */
const LOOK_MS = 30_000;
/** A download that failed is tried again after a minute, then ever later — at most four times a day. */
const FIRST_RETRY_MS = 60_000;
const LAST_RETRY_MS = 6 * 3_600_000;

/**
 * Bring the default model up: download it when allowed and missing, then load
 * it. The engine may still be starting, so this looks every half minute until
 * the model is loaded — a stack must not need a second start because PS-14 was
 * quicker than its engine.
 *
 * A failed download is another matter. It was started again every half minute
 * for ever: with a full disk, or a tag republished with other weights, the
 * server fetched gigabytes around the clock and deleted them. It now waits
 * longer each time, and weights that are not the pinned ones are not fetched
 * again at all — not after a restart either — until an admin asks for it or
 * the catalogue pins others.
 */
export async function prepareDefault(models: Models, id: string, autoInstall: boolean, wait: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms))): Promise<void> {
  let retry = FIRST_RETRY_MS;
  for (;;) {
    try {
      const view = (await models.list()).find((m) => m.id === id)!;
      if (view.state === 'ready') {
        await models.warm();
        console.log(`[ps-14] ${id} is loaded`);
        return;
      }
      if (view.state === 'downloading') {
        // wait for it
      } else if (autoInstall && models.gotOtherWeights(id)) {
        console.error(`[ps-14] ${id}: the download is not the version the catalogue pins — not fetched again by itself. Update PS-14, or install it in the admin`);
        return;
      } else if (autoInstall && view.state === 'failed') {
        console.warn(`[ps-14] ${id} could not be downloaded (${view.problem}) — next attempt in ${Math.round(retry / 60_000)} min`);
        await wait(retry);
        retry = Math.min(retry * 2, LAST_RETRY_MS);
        // An admin may have started it, or put it there, in the meantime.
        const now = (await models.list()).find((m) => m.id === id)!;
        if (now.state === 'failed' || now.state === 'missing') models.install(id, 'environment');
      } else if (autoInstall && view.state === 'missing') {
        models.install(id, 'environment');
        console.log(`[ps-14] downloading ${id} (${view.size_mb} MB)`);
      } else {
        console.warn(`[ps-14] ${id} is ${view.state}${view.problem ? ` — ${view.problem}` : ''}; install it in the admin or set LOCAL_MODELS_AUTO_INSTALL=true`);
        return;
      }
    } catch (err) {
      console.warn(`[ps-14] engine not ready yet: ${(err as Error).message}`);
    }
    await wait(LOOK_MS);
  }
}
