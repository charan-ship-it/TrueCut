import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { ROOT } from '@truecut/config';
import { launchBrowser } from '../src/render/browser';

// The sandbox repairs the mistakes authors kept making, so a frame is never broken by them.
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
const html = `
<div id="tag" style="position:absolute;left:100px;top:300px;display:flex;align-items:center;gap:10px;font-size:40px;font-family:var(--fb)">
  <svg id="icon" viewBox="0 0 24 24"><path d="M5 12l5 5 9-10" stroke="currentColor" fill="none" stroke-width="3"/></svg><span id="label">Approved</span>
</div>
<img id="logo" data-asset="logo" style="position:absolute;left:100px;top:500px;width:120px">
<img id="url" src="https://example.com/x.png" style="position:absolute;left:300px;top:500px;width:120px">
<svg id="frame" viewBox="0 0 100 100"><rect width="100" height="100" fill="none" stroke="red"/></svg>
<script>window.seek=function(t){document.getElementById('label').style.opacity=1}</script>`;

describe('scene program sandbox repairs', () => {
  it('sizes a collapsed icon beside its label, binds data-asset images, strips URL images, and fills the frame with a top-level svg', async () => {
    const root = path.join(ROOT, 'packages', 'engine', 'src'); const assets = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-assets-')); fs.writeFileSync(path.join(assets, 'logo.png'), PNG);
    const srv = http.createServer((req, res) => {
      const u = decodeURIComponent((req.url || '/').split('?')[0]); const [base, rel] = u.startsWith('/assets/') ? [assets, u.slice(8)] : [root, u.replace(/^\/+/, '')];
      const f = path.resolve(base, rel); if (!f.startsWith(base) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.writeHead(404); return res.end(); }
      res.writeHead(200, { 'content-type': f.endsWith('.png') ? 'image/png' : f.endsWith('.html') ? 'text/html' : f.endsWith('.js') ? 'text/javascript' : 'application/octet-stream' }); fs.createReadStream(f).pipe(res);
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
    const comp = { title: 't', brand: { name: 'A', product: 'A', accent: '#F47920' }, assets: { v1: { url: 'logo.png' } }, captions: false, style: { preset: 'editorial' },
      scenes: [{ id: 's1', type: 'program', props: { html, assets: { logo: 'v1' } }, vo: { text: 'hello there', duration: 3, words: [] } }] };
    const browser = await launchBrowser();
    try {
      const page = await browser.newPage({ viewport: { width: 1080, height: 1350 } });
      await page.addInitScript((c) => { (window as any).__COMP__ = c; }, comp);
      await page.goto(`http://127.0.0.1:${(srv.address() as any).port}/player.html?render=1&format=4x5&assetBase=/assets/`);
      await page.waitForFunction(() => (window as any).ready, null, { timeout: 15000 });
      await page.evaluate(() => (window as any).ready);
      await page.evaluate(() => (window as any).render(1));
      const frame = page.frames().find((f) => f !== page.mainFrame())!;
      const m = await frame.evaluate(() => {
        const r = (id: string) => { const b = document.getElementById(id)!.getBoundingClientRect(); return { x: b.x, w: b.width, h: b.height }; };
        const ic = document.getElementById('icon')!;
        return { icon: r('icon'), label: r('label'), iconPos: getComputedStyle(ic).position, logoOk: (document.getElementById('logo') as HTMLImageElement).naturalWidth > 0, urlSrc: document.getElementById('url')!.getAttribute('src'), frame: r('frame') };
      });
      expect(m.icon.w).toBeGreaterThanOrEqual(14);               // the collapsed icon got a size
      expect(m.iconPos).not.toBe('absolute');                    // and flows in the row
      expect(m.icon.x + m.icon.w).toBeLessThanOrEqual(m.label.x); // beside the label, not on top of it
      expect(m.logoOk).toBe(true);                               // data-asset bound to the project's own image
      expect(m.urlSrc).toBeNull();                               // a URL image is stripped, not left broken
      expect(m.frame.w).toBeGreaterThan(1000);                   // a top-level svg fills the frame
    } finally { await browser.close(); srv.close(); fs.rmSync(assets, { recursive: true, force: true }); }
  }, 60000);
});
