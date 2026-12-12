// ─── Explainer videos ───────────────────────────────────────────────────────
// One short screen recording per module: the real module, signed in, with its
// demo data, a caption per step. Read by the video centre (/videos) and by each
// module's detail page.
//
// videos.json is written by the recording pipeline beside the files it encodes
// (public/video/modules/<slug>.mp4 and .jpg), so a length shown on the site is
// the length of the file served. An entry may name its own src and poster: the
// AI agents video predates the series and lives at /video/.
import raw from './videos.json';
import { modules, type ModuleEntry } from './modules';

interface VideoMeta { seconds: number; src?: string; poster?: string }

export interface ModuleVideo {
  mod: ModuleEntry;
  src: string;
  poster: string;
  seconds: number;
  /** m:ss, as the player would show it. */
  length: string;
}

const meta = raw as Record<string, VideoMeta>;

// A recording for a module the registry no longer has is a stale file, not a
// video to show: fail the build rather than link to a page that is gone.
for (const folder of Object.keys(meta)) {
  if (!modules.some((m) => m.folder === folder)) throw new Error(`src/data/videos.json names ${folder}, which modules/registry.json does not list`);
}

const mmss = (s: number) => `${Math.floor(s / 60)}:${String(Math.round(s % 60)).padStart(2, '0')}`;

/** In catalogue order; modules without a recording are simply absent. */
export const videos: ModuleVideo[] = modules
  .filter((mod) => meta[mod.folder])
  .map((mod) => {
    const m = meta[mod.folder]!;
    return {
      mod,
      src: m.src ?? `/video/modules/${mod.slug}.mp4`,
      poster: m.poster ?? `/video/modules/${mod.slug}.jpg`,
      seconds: m.seconds,
      length: mmss(m.seconds),
    };
  });

export function videoFor(slug: string): ModuleVideo | undefined {
  return videos.find((v) => v.mod.slug === slug);
}
