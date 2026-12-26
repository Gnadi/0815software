import { useEffect, useRef } from 'react';
import { FRAME_ALLOW } from '../frame';

/**
 * A module in a frame — copy-in for MOD-15 and MOD-16.
 *
 * `url` redeems a ticket and works once, so it is set when it changes and never
 * again by a render. A frame that is open already is sent on with
 * `location.replace`: the module asks before typed input is dropped
 * (src/unsaved.tsx there), and the browser's history gets no entry of its own —
 * with a new `src`, Back would first walk back inside the frame.
 */
export function ModuleFrame({ url, title, className }: { url: string; title: string; className: string }) {
  const frame = useRef<HTMLIFrameElement>(null);
  const first = useRef(url).current;
  const shown = useRef(url);
  useEffect(() => {
    if (shown.current === url) return;
    shown.current = url;
    frame.current?.contentWindow?.location.replace(url);
  }, [url]);
  return (
    <iframe
      ref={frame}
      className={className}
      src={first}
      title={title}
      // The module is a first-party component of this same stack, named in its
      // own SHELL_ORIGIN — not third-party content to be sandboxed away from
      // its own cookies. Its CSP frame-ancestors is what authorises this frame,
      // and that decision belongs to the module, not to this attribute.
      referrerPolicy="no-referrer"
      // The camera (a receipt's code, a barcode), the clipboard and full
      // screen are the module's to ask for — the frame only lets it ask.
      allow={FRAME_ALLOW}
    />
  );
}
