import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parseAst } from 'vitest/node';

/**
 * What a screen must not lose for somebody without a mouse or without sight.
 *
 * Eighteen modules carry their own screens, so each of these came back in one
 * module after being right in the next: a table row that opens only on a click,
 * a dialog the keyboard never enters, a select a screen reader calls "ALL".
 * Read from the source, because a browser run over every screen of every
 * module is not something a pull request waits for.
 */
const modules = fileURLToPath(new URL('../../modules', import.meta.url));
const slugs = readdirSync(modules).filter((m) => m.startsWith('mod-'));
const read = (path: string): string => readFileSync(`${modules}/${path}`, 'utf8');

/** An element as it is written, with what it stands in and what stands in it. */
interface El {
  at: string;
  tag: string;
  /** Attribute name to its value: the string itself, or the source of the expression. */
  attrs: Map<string, string>;
  /** `{...props}`: what else it carries is not visible here. */
  spread: boolean;
  parents: El[];
  within: El[];
  source: string;
}

interface Node {
  type: string;
  start: number;
  end: number;
  [key: string]: unknown;
}
const isNode = (value: unknown): value is Node => typeof value === 'object' && value !== null && typeof (value as Node).type === 'string';

/** Stands for the <label> a helper or a component of the module puts around what it is given. */
const LABEL: El = { at: '', tag: 'label', attrs: new Map(), spread: false, parents: [], within: [], source: '' };

function elementsOf(path: string): El[] {
  const source = read(path);
  const found: El[] = [];
  const visit = (node: Node, parents: El[]): void => {
    let inner = parents;
    // A helper that puts its argument into a <label>: `field('title', 'Ziel', <input …/>)`.
    if (node.type === 'CallExpression' && source.slice((node.callee as Node).start, (node.callee as Node).end) === 'field') inner = [...parents, LABEL];
    // And one that only ever hands the element to it.
    if (node.type === 'VariableDeclarator' && /^(text|textarea)$/.test(source.slice((node.id as Node).start, (node.id as Node).end)) && /\bfield\(/.test(source)) inner = [...parents, LABEL];
    if (node.type === 'JSXElement') {
      const opening = node.openingElement as Node & { name: Node; attributes: (Node & { name: Node & { name: string }; value: Node | null })[] };
      const el: El = {
        at: `${path}:${source.slice(0, opening.start).split('\n').length}`,
        tag: source.slice(opening.name.start, opening.name.end),
        attrs: new Map(
          opening.attributes
            .filter((a) => a.type === 'JSXAttribute')
            .map((a) => [source.slice(a.name.start, a.name.end), a.value === null ? '' : a.value.type === 'Literal' ? String(a.value.value) : source.slice(a.value.start, a.value.end)]),
        ),
        spread: opening.attributes.some((a) => a.type === 'JSXSpreadAttribute'),
        parents,
        within: [],
        source,
      };
      for (const p of parents) p.within.push(el);
      found.push(el);
      inner = [...parents, el];
    }
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) value.filter(isNode).forEach((n) => visit(n, inner));
      else if (isNode(value)) visit(value, inner);
    }
  };
  visit(parseAst(source, { lang: 'tsx' }) as unknown as Node, []);
  return found;
}

const screens = slugs.flatMap((slug) =>
  (readdirSync(`${modules}/${slug}/src`, { recursive: true }) as string[]).filter((f) => f.endsWith('.tsx')).map((f) => elementsOf(`${slug}/src/${f}`)),
);
const elements = screens.flat();
const where = (test: (el: El) => boolean): string[] => elements.filter(test).map((el) => el.at);

const FIELDS = new Set(['input', 'select', 'textarea', 'DecimalInput']);
const PRESSABLE = new Set(['button', 'a']);

describe('screens of every module', () => {
  it('found the screens at all', () => {
    expect(screens.length).toBeGreaterThan(100);
    expect(elements.length).toBeGreaterThan(3000);
  });

  it('a table row that opens something holds a button or link that opens it too', () => {
    expect(where((el) => el.tag === 'tr' && el.attrs.has('onClick') && !el.within.some((n) => PRESSABLE.has(n.tag)))).toEqual([]);
  });

  it('a field has a name: a label around it, a label for its id, or an aria-label', () => {
    const named = (el: El): boolean =>
      el.spread ||
      el.attrs.get('type') === 'hidden' ||
      el.attrs.has('aria-label') ||
      el.attrs.has('aria-labelledby') ||
      // <Field label=…> of MOD-10 is a <label> as well.
      el.parents.some((p) => p.tag === 'label' || (p.tag === 'Field' && p.attrs.has('label'))) ||
      (el.attrs.has('id') && [`htmlFor="${el.attrs.get('id')}"`, `htmlFor=${el.attrs.get('id')}`].some((l) => el.source.includes(l)));
    expect(where((el) => FIELDS.has(el.tag) && !named(el))).toEqual([]);
  });

  it('a dialog is the native one, with the focus it brings', () => {
    expect(where((el) => (el.attrs.get('className') === 'modal' && el.tag !== 'dialog') || el.attrs.has('aria-modal'))).toEqual([]);
  });

  it('the two shells lay the same sheet over their board', () => {
    expect(read('mod-16-mosaic/src/components/Sheet.tsx')).toBe(read('mod-15-workspace/src/components/Sheet.tsx'));
  });

  it('an error is announced', () => {
    expect(where((el) => /(^|\s)[a-z]+__error(\s|$)/.test(el.attrs.get('className') ?? '') && ![el, ...el.parents].some((p) => p.attrs.has('role')))).toEqual([]);
  });
});

describe('what every module draws with', () => {
  const luminance = (hex: string): number => {
    const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
  };
  const contrast = (a: string, b: string): number => {
    const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
    return (hi! + 0.05) / (lo! + 0.05);
  };

  it.each(slugs)('%s: every text colour reaches 4.5:1, and the focused element is outlined', (slug) => {
    const css = read(`${slug}/src/styles.css`);
    const colour = (name: string): string => css.match(new RegExp(`--${name}:\\s*(#[0-9a-f]{6})`, 'i'))![1]!;
    for (const fg of ['fg', 'fg-dim', 'fg-mute']) {
      for (const bg of ['bg', 'bg-2']) expect(contrast(colour(fg), colour(bg)), `${fg} on ${bg}`).toBeGreaterThanOrEqual(4.5);
    }
    // A colour written into a rule, on that rule's own ground or the page's.
    for (const [, selector, rule] of css.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
      const ink = /(?:^|[;\s])color:\s*(#[0-9a-f]{6})\b/i.exec(rule!)?.[1];
      const ground = /(?:^|[;\s])background(?:-color)?:\s*(#[0-9a-f]{6}\b|[^;]+)/i.exec(rule!)?.[1] ?? colour('bg');
      if (ink && ground.startsWith('#')) expect(contrast(ink, ground), `${selector!.trim()}: ${ink} on ${ground}`).toBeGreaterThanOrEqual(4.5);
    }
    expect(css).toMatch(/:focus-visible\s*\{\s*outline: 2px solid var\(--accent\)/);
    expect(css, 'an outline taken away').not.toMatch(/outline:\s*(none|0)\b/);
  });
});
