// The React layer is its own entry (bsv-kit/bsv/react): the main entry imports no React, so an app without React uses bsv alone.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const src = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'src');
const reactLayer = new Set([join(src, 'react.ts'), join(src, 'licence', 'react')]);

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    if (reactLayer.has(full)) return [];
    return statSync(full).isDirectory() ? files(full) : /\.(ts|tsx)$/.test(name) ? [full] : [];
  });
}

/** Every module specifier a source text imports or re-exports (the forms src uses). */
const specifiersOf = (source: string): string[] =>
  [...source.matchAll(/\b(?:import|export)\s[^'"`;]*?\bfrom\s*['"]([^'"]+)['"]|\bimport\s*['"]([^'"]+)['"]/g)].map((m) => m[1] ?? m[2]);

describe('packages/bsv/src outside the React layer', () => {
  it('imports no react', () => {
    const all = files(src);
    expect(all.length).toBeGreaterThan(0);
    const offenders = all.flatMap((f) =>
      specifiersOf(readFileSync(f, 'utf-8'))
        .filter((s) => s === 'react' || s.startsWith('react/') || s.startsWith('react-dom') || s.includes('/react/') || s.endsWith('/react.js'))
        .map((s) => `${relative(src, f)} imports ${s}`),
    );
    expect(offenders).toEqual([]);
  });
});
