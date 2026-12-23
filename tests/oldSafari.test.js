import { it, expect } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';

// Safari before 16.4 can't read a regex with (?<=…) or (?<!…): the whole script fails and the app stays
// blank. One of the teachers' Macs is on 15.5, and esbuild only warns.
it('程式裡沒有舊 Safari 讀不懂的正規式', () => {
  const files = readdirSync('src', { recursive: true }).filter(file => file.endsWith('.js'));
  expect(files.length).toBeGreaterThan(50);
  expect(files.filter(file => /\(\?<[=!]/.test(readFileSync(`src/${file}`, 'utf8')))).toEqual([]);
});
