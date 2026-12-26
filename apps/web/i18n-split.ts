import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseSync, type Plugin } from 'vite';

/**
 * Splits the French catalogue (src/i18n-fr.ts) so that each page brings its own texts instead of all of them being read
 * at sign-in. Every module gets the entries whose English text appears in it as a string, whether it is translated right
 * there or passed on as a label. What no module holds (texts sent by the API) stays with the application itself.
 */
const STORE = '/src/i18n-store.ts';
const COMMON = 'virtual:fr/common';
const PART = 'virtual:fr/of/';

export function i18nSplit(): Plugin {
  const src = join(import.meta.dirname, 'src');
  const file = join(src, 'i18n-fr.ts');
  let fr: Record<string, string> = {};
  const parts = new Map<string, string[]>();
  const isSource = (id: string) => id.startsWith(src) && /\.tsx?$/.test(id) && !/[\\/]i18n[^\\/]*\.ts$/.test(id) && !id.endsWith('.d.ts');

  /** Catalogue entries held as strings by a source file. */
  const textsOf = (id: string, code: string): string[] => {
    const found = new Set<string>();
    const walk = (n: unknown): void => {
      if (Array.isArray(n)) { for (const x of n) walk(x); return; }
      if (!n || typeof n !== 'object') return;
      const node = n as Record<string, any>;
      const text = node.type === 'Literal' ? node.value : node.type === 'TemplateElement' ? node.value?.cooked : undefined;
      if (typeof text === 'string' && Object.hasOwn(fr, text)) found.add(text);
      for (const k in node) if (typeof node[k] === 'object') walk(node[k]);
    };
    const r = parseSync(id, code);
    if (r.errors.length) throw new Error(`${id}: ${r.errors[0].message}`);
    walk(r.program);
    return [...found].sort();
  };
  const moduleFor = (texts: string[]) => `import { fr } from '${STORE}';\nObject.assign(fr, ${JSON.stringify(Object.fromEntries(texts.map((k) => [k, fr[k]])))});\n`;

  return {
    name: 'navirack-i18n-split',
    enforce: 'pre',
    async buildStart() {
      fr = (await import(`${pathToFileURL(file).href}?t=${Date.now()}`)).fr;
      this.addWatchFile(file);
      const used = new Set<string>();
      for (const f of readdirSync(src, { recursive: true, encoding: 'utf8' })) {
        const id = join(src, f);
        if (isSource(id)) for (const k of textsOf(id, readFileSync(id, 'utf8'))) used.add(k);
      }
      parts.set('common', Object.keys(fr).filter((k) => !used.has(k)));
    },
    resolveId: (id) => (id === COMMON || id.startsWith(PART) ? `\0${id}` : undefined),
    load(id) {
      if (id === `\0${COMMON}`) return { code: moduleFor(parts.get('common') ?? []), moduleSideEffects: true };
      if (id.startsWith(`\0${PART}`)) return { code: moduleFor(parts.get(id.slice(PART.length + 1)) ?? []), moduleSideEffects: true };
      return undefined;
    },
    transform(code, id) {
      const path = id.split('?')[0];
      if (!isSource(path)) return undefined;
      const texts = textsOf(path, code);
      if (!texts.length) return undefined;
      const name = path.slice(src.length + 1);
      parts.set(name, texts);
      // On the first line, so that the source map stays right.
      return { code: `import '${PART}${name}';${code}`, map: null };
    },
  };
}
