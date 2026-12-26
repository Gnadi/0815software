/**
 * Taking markup apart in one pass.
 *
 * Every pattern that says "from `<` to the next `>`" starts over at each `<`
 * and reads to the end of the text when the `>` is missing: 300 KB of `<`
 * takes a minute, a few MB hours, and the thread is gone for that long. A
 * search for the end that failed once fails for every later start, so these
 * stop at the first one.
 */

/** ASCII lower case, one unit for one unit — `toLowerCase` can change the length, and with it every offset. */
export const asciiLower = (s: string): string => s.replace(/[A-Z]+/g, (c) => c.toLowerCase());

/** Every `<…>` replaced by what `on` makes of it; a `<` that never closes stays text. */
export function replaceTags(html: string, on: (inner: string) => string = () => ''): string {
  const out: string[] = [];
  let at = 0;
  for (;;) {
    const lt = html.indexOf('<', at);
    const gt = lt < 0 ? -1 : html.indexOf('>', lt + 1);
    if (gt < 0) break;
    out.push(html.slice(at, lt), on(html.slice(lt + 1, gt)));
    at = gt + 1;
  }
  out.push(html.slice(at));
  return out.join('');
}

/** Everything from `open` to the next `close` dropped, both included; unclosed, it stays. */
export function dropBetween(text: string, open: string, close: string): string {
  const out: string[] = [];
  let at = 0;
  for (;;) {
    const start = text.indexOf(open, at);
    const end = start < 0 ? -1 : text.indexOf(close, start + open.length);
    if (end < 0) break;
    out.push(text.slice(at, start));
    at = end + close.length;
  }
  out.push(text.slice(at));
  return out.join('');
}

export interface Tag {
  /** Offset of the `<`. */
  start: number;
  /** Offset just past the `>`. */
  end: number;
  closing: boolean;
  /** Lower case. */
  name: string;
  attrs: string;
}

const NAME = /^\/?([a-zA-Z][a-zA-Z0-9-]*)/;

/** The next tag at or after `from`, or null when there is none that closes. */
export function nextTag(html: string, from: number): Tag | null {
  for (let lt = html.indexOf('<', from); lt >= 0; lt = html.indexOf('<', lt + 1)) {
    const name = NAME.exec(html.slice(lt + 1, lt + 66))?.[1];
    if (name === undefined) continue;
    const gt = html.indexOf('>', lt + 1);
    if (gt < 0) return null;
    const closing = html[lt + 1] === '/';
    return { start: lt, end: gt + 1, closing, name: name.toLowerCase(), attrs: html.slice(lt + 1 + (closing ? 1 : 0) + name.length, gt) };
  }
  return null;
}

/** Elements dropped with their content, up to the first matching end tag. */
export function dropElements(html: string, names: readonly string[]): string {
  const lower = asciiLower(html);
  const out: string[] = [];
  /** Names whose end tag was looked for and is not there any more. */
  const unclosed = new Set<string>();
  let at = 0;
  for (let from = 0; ; ) {
    const tag = nextTag(html, from);
    if (tag === null) break;
    from = tag.end;
    if (tag.closing || !names.includes(tag.name) || unclosed.has(tag.name)) continue;
    const end = endTag(html, lower, tag.name, tag.end);
    if (end === null) {
      unclosed.add(tag.name);
      continue;
    }
    out.push(html.slice(at, tag.start));
    at = from = end;
  }
  out.push(html.slice(at));
  return out.join('');
}

/** Just past `</name …>`, or null. */
function endTag(html: string, lower: string, name: string, from: number): number | null {
  for (let i = lower.indexOf(`</${name}`, from); i >= 0; i = lower.indexOf(`</${name}`, i + 2)) {
    if (/[a-z0-9-]/.test(lower[i + 2 + name.length] ?? '')) continue; // </scripts>
    const gt = html.indexOf('>', i);
    return gt < 0 ? null : gt + 1;
  }
  return null;
}
