import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const root = join(import.meta.dirname, '..', '..');
const repoRoot = join(root, '..', '..');

describe('CI templates pin their actions by commit', () => {
  it('no uses: line in templates/*.yml runs anything but a 40-character sha', () => {
    const uses = readdirSync(join(root, 'templates'))
      .filter((f) => f.endsWith('.yml'))
      .flatMap((f) => readFileSync(join(root, 'templates', f), 'utf8').split('\n').map((l) => ({ f, l })))
      .filter(({ l }) => /^\s*(?:-\s*)?uses:/.test(l));
    expect(uses.length).toBeGreaterThan(0);
    for (const { f, l } of uses) expect(l, `${f}: ${l.trim()}`).toMatch(/@[0-9a-f]{40}(?:\s|$)/);
  });

  it('the GitHub template pins the same commits as this repo’s own CI', () => {
    const ci = readFileSync(join(repoRoot, '.github', 'workflows', 'ci.yml'), 'utf8');
    const template = readFileSync(join(root, 'templates', 'github-workflow.yml'), 'utf8');
    const pins = [...template.matchAll(/uses: (\S+) # (v[\d.]+)/g)].map((m) => `${m[1]} # ${m[2]}`);
    expect(pins.length).toBe(3);
    for (const pin of pins.filter((p) => !p.startsWith('actions/upload-artifact@'))) expect(ci).toContain(pin);
    // Not used in this repo's own CI; checked against the tag's commit.
    expect(pins.find((p) => p.startsWith('actions/upload-artifact@'))).toBe('actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9 # v7.0.2');
  });
});
