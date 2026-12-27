import { expect, test } from '@playwright/test';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';

/**
 * Limits in kB after compression. `own` is what the app always loads. `all` adds its copy of the
 * shared libraries, which it needs only on a page without this shell. The shell brings React. Raise a limit only on purpose.
 */
const LIMITS: Record<string, { readonly own: number; readonly all: number }> = {
  shell: { own: 75, all: 75 },
  catalogue: { own: 5, all: 80 },
  cart: { own: 5, all: 80 },
};

const dist = fileURLToPath(new URL('../dist/', import.meta.url));
const compressed = (app: string, file: string) =>
  gzipSync(readFileSync(`${dist}${app}/${file}`)).length / 1000;
const sum = (sizes: readonly number[]) => sizes.reduce((total, size) => total + size, 0);

test('every app has a limit', () => {
  const folders = readdirSync(dist, { withFileTypes: true }).filter((entry) => entry.isDirectory());
  expect(folders.map(({ name }) => name).sort()).toEqual(Object.keys(LIMITS).sort());
});

for (const [app, { own, all }] of Object.entries(LIMITS)) {
  test(`${app} stays within its limits`, () => {
    const files = readdirSync(`${dist}${app}`).filter((file) => /\.(js|css)$/.test(file));
    // Webpack gives the shared libraries numbers as names.
    const ownFiles = files.filter((file) => !/^\d+\.js$/.test(file));
    expect(ownFiles).not.toEqual([]);
    expect(sum(ownFiles.map((file) => compressed(app, file)))).toBeLessThan(own);
    expect(sum(files.map((file) => compressed(app, file)))).toBeLessThan(all);
  });
}
