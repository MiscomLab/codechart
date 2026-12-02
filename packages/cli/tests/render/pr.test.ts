import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { MapCheck } from '@codechart/core';
import { PAGE_PLACEHOLDER, prBlock, renderSvg, withPageLink } from '../../src/render/pr.js';
import { viewport } from '../../src/render/web/html.js';
import { layoutSpec } from '@codechart/core';
import { validateSpec, type Spec } from '@codechart/core';

const shop = (): Spec => {
  const result = validateSpec(JSON.parse(readFileSync(new URL('../../../../tests/fixtures/shop.spec.json', import.meta.url), 'utf8')));
  if (!result.ok || result.spec.diagram === 'flow') throw new Error('bad fixture');
  return result.spec as Spec;
};

const node = (label: string, extra: Partial<Spec['nodes'][number]> = {}): Spec['nodes'][number] => ({
  id: 'a',
  label,
  kind: 'service',
  status: 'new',
  layer: 'backend',
  ...extra,
});

const check = (over: Partial<MapCheck> = {}): MapCheck => ({ checked: 2, unit: 'node', mismatches: [], found: new Map(), matches: new Map(), ...over }) as MapCheck;

describe('renderSvg', () => {
  it('a standalone SVG with the page stylesheet, scripts left out', async () => {
    const spec = shop();
    const svg = renderSvg(spec, await layoutSpec(spec), undefined);
    expect(svg.startsWith('<svg xmlns="http://www.w3.org/2000/svg" data-theme="auto" viewBox="-10 -10 ')).toBe(true);
    expect(svg).toContain('<style>');
    expect(svg).toContain('prefers-color-scheme: dark');
    expect(svg).toContain('class="node status-new');
    expect(svg).not.toContain('<script');
  });

  it('leaves out what only works on the interactive page: the review tick boxes', async () => {
    const spec = shop();
    const layout = await layoutSpec(spec);
    const svg = renderSvg(spec, layout, undefined);
    expect(svg).toContain('class="node status-new shape-table');
    for (const cls of ['class="tick"', 'class="tick-hit"', 'class="tick-box"', 'class="tick-mark"']) expect(svg).not.toContain(cls);
    const page = viewport(spec, layout, undefined);
    for (const cls of ['class="tick"', 'class="tick-hit"', 'class="tick-box"', 'class="tick-mark"']) expect(page).toContain(cls);
  });

  it('keeps the table box decoration and the edge label backgrounds', async () => {
    const spec = shop();
    const svg = renderSvg(spec, await layoutSpec(spec), undefined);
    expect(svg).toContain('class="deco"');
    expect(svg).toMatch(/<rect x="[\d.]+" y="[\d.]+" width="[\d.]+" height="12" rx="2"\/><text/);
  });

  it('escapes labels', async () => {
    const spec: Spec = { title: '<t>', kind: 'summary', nodes: [node('<img src=x onerror=alert(1)>')], edges: [] };
    const svg = renderSvg(spec, await layoutSpec(spec), undefined);
    expect(svg).not.toContain('<img');
    expect(svg).toContain('&lt;img src=x');
  });
});

describe('prBlock', () => {
  it('a collapsed section: counts, the image, node details, the spec in a hidden comment', () => {
    const out = prBlock(shop(), undefined, 'https://example.com/map (1).svg');
    expect(out.startsWith('<!-- codechart:start -->\n<details><summary>Map: Invoices for paid orders</summary>\n\n12 nodes · 4 new · 5 changed\n')).toBe(true);
    expect(out).toContain('[![Invoices for paid orders](https://example.com/map%20%281%29.svg)](https://example.com/map%20%281%29.svg)');
    expect(out).toContain('<details><summary>Node details (12)</summary>');
    expect(out).toContain('- **+ invoices** · new table · `shop/models/invoice.py`\n  - One invoice per paid order\n  - Fields: id: uuid (PK) · + order_id');
    expect(out).toMatch(/<\/details>\n\n<!-- codechart spec\n\{.*\}\n-->\n<!-- codechart:end -->\n$/);
  });

  it('the page placeholder is a line of its own under the image, and the key line only has the key', () => {
    const out = prBlock(shop(), undefined, 'https://example.com/map.svg');
    expect(PAGE_PLACEHOLDER).toBe('Interactive map with code previews: run `codechart` locally.');
    expect(out).toContain(
      '[![Invoices for paid orders](https://example.com/map.svg)](https://example.com/map.svg)\n\n' + `${PAGE_PLACEHOLDER}\n\n`,
    );
    expect(out).toContain('\nKey: + new · ~ changed · - removed · ◆ config · context.\n');
  });

  it('the check line says how many boxes could not be checked', () => {
    const out = prBlock(shop(), check({ checked: 10, notCheckable: 2 }), 'x');
    expect(out).toContain('\n12 nodes · 4 new · 5 changed · ✓ 10 nodes checked against the code · 2 not checkable\n');
  });

  it('new nodes come first in the details, context last', () => {
    const out = prBlock(shop(), undefined, 'x');
    expect(out.indexOf('**+ invoices**')).toBeLessThan(out.indexOf('**\\~ orders**'));
    expect(out.indexOf('**\\~ orders**')).toBeLessThan(out.indexOf('**customers**'));
  });

  it('groups mismatches by reason with what each means, and caps long file lists', () => {
    const c = check({
      mismatches: [
        { id: 'tbl.orders', label: '~orders', short: 'file missing', detail: 'shop/models/order.py does not exist' },
        { id: 'tbl.invoices', label: '+invoices', short: 'file missing', detail: 'shop/models/invoice.py does not exist' },
        { id: 'py.Invoice', label: '+Invoice', short: 'not in diff', detail: 'not changed in the diff' },
      ],
      uncovered: Array.from({ length: 10 }, (_, i) => `src/f${i}.ts`),
    });
    const out = prBlock(shop(), c, 'x');
    expect(out).toContain("- **✗ file missing** (2): \\~ orders, + invoices. The agent pointed this box at a file that isn't in the repo");
    expect(out).toContain('- **✗ not in diff** (1): + Invoice. The agent says this changed');
    expect(out).toContain('`src/f7.ts`, +2 more. The diff changes these files');
    expect(out).toContain('  - ✗ shop/models/order.py does not exist');
  });

  it('says when the diff was not checked', () => {
    expect(prBlock(shop(), check({ diffUnchecked: true }), 'x')).toContain('- **Diff not checked.** Rendered without --git');
  });

  it('agent text cannot add HTML or break a code span', () => {
    const spec: Spec = { title: '<b>t</b>', kind: 'summary', nodes: [node('a `b` <i>c</i>', { path: 'src/`x`.ts' })], edges: [], omitted: ['<script>x</script>'] };
    const out = prBlock(spec, undefined, 'x');
    expect(out).toContain('<summary>Map: &lt;b&gt;t&lt;/b&gt;</summary>');
    expect(out).toContain("**+ a 'b' &lt;i&gt;c&lt;/i&gt;**");
    expect(out).toContain('`src/x.ts`');
    expect(out).toContain('&lt;script&gt;x&lt;/script&gt;');
  });

  it('a blank line or control byte in a path or file name cannot end the code span or inject Markdown', () => {
    const spec: Spec = { title: 't', kind: 'summary', nodes: [node('a', { path: 'src/a.ts\n\n## injected\u001b[2J' })], edges: [] };
    const out = prBlock(spec, check({ uncovered: ['a\n\n## x\u001b]0;t\u0007'] }), 'x');
    expect(out.replace(/\n/g, '')).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/);
    expect(out).not.toMatch(/^## (x|injected)/m);
    expect(out).toContain('`src/a.ts ## injected [2J`');
    expect(out).toContain('`a ## x ]0;t `');
  });

  it('brackets in the title cannot end the image text', () => {
    const spec: Spec = { title: 'Orders] and [x', kind: 'summary', nodes: [node('a')], edges: [] };
    expect(prBlock(spec, undefined, 'u.svg')).toContain('[![Orders\\] and \\[x](u.svg)](u.svg)');
  });

  it('a backslash in agent text cannot undo the ~ escape', () => {
    const spec: Spec = { title: 't', kind: 'summary', nodes: [node('a \\~~struck~~')], edges: [] };
    expect(prBlock(spec, undefined, 'x')).toContain('**+ a \\\\\\~\\~struck\\~\\~**');
  });

  it('the hidden spec cannot end its comment early, and reads back as the same spec', () => {
    const spec: Spec = { title: 't', kind: 'summary', nodes: [node('a --> b --!> c <!--')], edges: [] };
    const out = prBlock(spec, undefined, 'x');
    const comment = out.slice(out.indexOf('<!-- codechart spec'), out.indexOf('<!-- codechart:end -->'));
    expect(comment.indexOf('-->')).toBe(comment.length - 4);
    expect(JSON.parse(comment.split('\n')[1]!)).toEqual(spec);
  });
});

describe('withPageLink', () => {
  const section = () => prBlock(shop(), undefined, 'old.svg');
  const url = 'https://example.com/actions/runs/1/artifacts/2';

  it('replaces the placeholder line in the section with the link', () => {
    const out = withPageLink(`Intro.\n\n${section()}\nOutro.`, url)!;
    expect(out).toContain(`[Open the interactive map](${url}) with code previews`);
    expect(out).not.toContain(PAGE_PLACEHOLDER);
    expect(out.startsWith(`Intro.\n\n${'<!-- codechart:start -->'}`)).toBe(true);
    expect(out.endsWith('\nOutro.')).toBe(true);
  });

  it('leaves a line that looks like the placeholder outside the section alone', () => {
    const out = withPageLink(`${PAGE_PLACEHOLDER}\n\n${section()}\n${PAGE_PLACEHOLDER}\n`, url)!;
    expect(out.startsWith(`${PAGE_PLACEHOLDER}\n\n`)).toBe(true);
    expect(out.endsWith(`${PAGE_PLACEHOLDER}\n`)).toBe(true);
    expect(out.match(/\[Open the interactive map\]/g)).toHaveLength(1);
  });

  it('is undefined without a section, or when the section already links the page', () => {
    expect(withPageLink(`Text.\n${PAGE_PLACEHOLDER}\n`, url)).toBeUndefined();
    const linked = withPageLink(section(), url)!;
    expect(withPageLink(linked, 'https://x/other')).toBeUndefined();
  });

  it('encodes a URL that would end the Markdown link', () => {
    expect(withPageLink(section(), 'https://x/a b(c)')!).toContain('[Open the interactive map](https://x/a%20b%28c%29) with code previews');
  });

  it('keeps replace() markers in the URL as written', () => {
    expect(withPageLink(section(), 'https://x/$&$1')!).toContain('[Open the interactive map](https://x/$&$1) with code previews');
  });

  it('is undefined when the placeholder is only after the section', () => {
    const linked = withPageLink(section(), url)!;
    expect(withPageLink(`${linked}\n${PAGE_PLACEHOLDER}\n`, 'https://x/other')).toBeUndefined();
  });

  it('is undefined when the placeholder is only before the section', () => {
    const linked = withPageLink(section(), url)!;
    expect(withPageLink(`${PAGE_PLACEHOLDER}\n\n${linked}`, 'https://x/other')).toBeUndefined();
  });

  it('links the placeholder line in a CRLF section, keeping its line endings', () => {
    const crlf = section().replace(/\n/g, '\r\n');
    const out = withPageLink(`Intro.\r\n\r\n${crlf}\r\nOutro.`, url);
    expect(out).toContain(`\r\n[Open the interactive map](${url}) with code previews\r\n`);
    expect(out).not.toContain(PAGE_PLACEHOLDER);
  });
});
