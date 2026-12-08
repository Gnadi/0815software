import type { Engine } from './engine.js';

/** Placeholder until the Chromium engine lands (Phase 4.2). */
export function chromiumEngine(_opts: { executablePath?: string }): Engine {
  return {
    async open() {
      throw new Error('no browser engine yet');
    },
  };
}
