import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { ROOT } from '@truecut/config';
import { launchBrowser } from '../src/render/browser';
import { openRig, stillsOf, framed } from '../src/design/program';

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

describe('composition measurement', () => {
  const proj: any = { id: 'compotest', name: 'x', kind: 'ad', intake: { brandName: 'A', productName: 'A', accent: '#F47920' }, visuals: [], facts: [], brief: {}, style: { preset: 'editorial' }, scenes: [] };
  const scene: any = { id: 's1', type: 'program', props: {}, vo: { text: 'hello there world' }, facts: [] };
  const box = (css: string) => `<div style="position:absolute;${css};background:#d02;border-radius:12px"></div><script>window.seek=function(){}</script>`;

  it('flags a small group pinned to a corner, with the numbers, and passes a large centred one', async () => {
    const rig = await openRig(proj.id);
    try {
      const small = await stillsOf(rig, proj, scene, box('left:100px;top:200px;width:300px;height:120px'));
      expect(small.note).toMatch(/4x5: the strong content .* spans x (9\d|10\d)-4\d\d, y (19\d|2\d\d)-3\d\d/); // within the 4px measuring grid
      expect(small.issues.join(' ')).toMatch(/COMPOSITION/);
      expect(small.issues.join(' ')).toMatch(/only 3\d\d×1\d\dpx/);
      const big = await stillsOf(rig, proj, scene, box('left:120px;top:250px;width:840px;height:700px'));
      expect(big.note).toMatch(/of the safe height/);
      expect(big.issues).toEqual([]);
    } finally { await rig.close(); }
  }, 90000);

  it('counts what carries the eye, not faint decoration: a big faint card with the strong content in the top third is flagged', async () => {
    const rig = await openRig(proj.id);
    try {
      const faintCard = '<div style="position:absolute;left:80px;top:260px;width:920px;height:760px;background:rgba(0,0,0,.14);border-radius:24px"></div>';
      const strongTop = '<div style="position:absolute;left:80px;top:200px;width:900px;height:200px;background:#d02;border-radius:24px"></div>';
      const lopsided = await stillsOf(rig, proj, scene, `${faintCard}${strongTop}<script>window.seek=function(){}</script>`);
      expect(lopsided.note).toMatch(/Everything visible, faint parts included, spans y (19\d|2\d\d)-10\d\d/); // the faint card makes the visible box tall...
      expect(lopsided.issues.join(' ')).toMatch(/COMPOSITION/);                                       // ...but the weight is all at the top, so it is flagged
      const balanced = await stillsOf(rig, proj, scene, `${faintCard}<div style="position:absolute;left:120px;top:300px;width:840px;height:640px;background:#d02;border-radius:24px"></div><script>window.seek=function(){}</script>`);
      expect(balanced.issues).toEqual([]);
    } finally { await rig.close(); }
  }, 90000);

  it('re-centres a group that sits off the middle by the measured amount, in the player, and keeps it inside the safe area', async () => {
    const rig = await openRig(proj.id);
    try {
      const html = box('left:120px;top:200px;width:840px;height:200px'); // strong content pinned near the top
      const before = await stillsOf(rig, proj, scene, html);
      expect(before.note).toMatch(/centres 3\d\dpx above/);
      const after = await framed(rig, proj, scene, html);
      expect(after.shift['4x5']).toBeGreaterThan(300);                     // moved down by roughly the measured offset
      const off = Number(/centres (\d+)px/.exec(after.note)![1]);
      expect(off).toBeLessThan(30);                                          // and now measures as centred
    } finally { await rig.close(); }
  }, 120000);

  it('works in the live preview too: the player in an iframe, driven by messages like the app does, draws the sandboxed scene at the time it is told', async () => {
    const root = path.join(ROOT, 'packages', 'engine', 'src');
    const comp = { title: 't', brand: { name: 'A', product: 'A', accent: '#F47920' }, assets: {}, captions: false, style: { preset: 'editorial' },
      scenes: [{ id: 's1', type: 'program', props: { html: '<div id="m" style="position:absolute;left:100px;top:300px;font-size:60px">x</div><script>window.seek=function(t){document.getElementById("m").textContent="t="+t.toFixed(2)}</script>' }, vo: { text: 'hello there', duration: 3, words: [] } }] };
    const srv = http.createServer((req, res) => {
      const u = (req.url || '/').split('?')[0];
      if (u === '/') { res.writeHead(200, { 'content-type': 'text/html' }); return res.end('<iframe id=f src="/player.html?format=4x5" style="width:540px;height:675px"></iframe><script>window.msgs=[];addEventListener("message",e=>msgs.push(e.data))</script>'); }
      const f = path.join(root, u); if (!f.startsWith(root) || !fs.existsSync(f)) { res.writeHead(404); return res.end(); }
      res.writeHead(200, { 'content-type': f.endsWith('.html') ? 'text/html' : f.endsWith('.js') ? 'text/javascript' : 'application/octet-stream' }); fs.createReadStream(f).pipe(res);
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
    const browser = await launchBrowser();
    try {
      const page = await browser.newPage();
      await page.goto(`http://127.0.0.1:${(srv.address() as any).port}/`);
      const send = (m: any) => page.evaluate((m) => (document.getElementById('f') as HTMLIFrameElement).contentWindow!.postMessage(m, '*'), m);
      await page.waitForFunction(() => (window as any).msgs.some((m: any) => m.type === 'nm:want'), null, { timeout: 15000 });
      await send({ type: 'nm:comp', comp });
      await page.waitForFunction(() => (window as any).msgs.some((m: any) => m.type === 'nm:ready'), null, { timeout: 20000 });
      await send({ type: 'nm:seek', t: 1.25 });
      // the scene's iframe is two levels down (app page > player > sandboxed scene); poll until it has drawn the time it was told
      await page.waitForFunction(() => { const pf = (window as any).frames[0]; return pf && pf.document.querySelector('iframe[sandbox]'); }, null, { timeout: 10000 });
      const handle = await page.evaluateHandle(() => (window as any).frames[0].document.querySelector('iframe[sandbox]'));
      const sandbox = await (await handle.asElement()!.contentFrame())!;
      await sandbox.waitForFunction(() => document.getElementById('m')!.textContent === 't=1.25', null, { timeout: 10000 });
      await send({ type: 'nm:seek', t: 2.5 });
      await sandbox.waitForFunction(() => document.getElementById('m')!.textContent === 't=2.50', null, { timeout: 10000 });
      expect(await handle.asElement()!.getAttribute('sandbox')).toBe('allow-scripts'); // and it is still the locked-down sandbox, never same-origin
    } finally { await browser.close(); srv.close(); }
  }, 90000);

  it('never renders a blank scene: a program that was never drawn falls back to its line as a headline', async () => {
    const rig = await openRig(proj.id);
    try {
      const st = await stillsOf(rig, proj, { ...scene, vo: { text: 'Every cup starts with a lump of clay' } }, '');
      expect(st.four.every((b) => b.length > 8000)).toBe(true);   // not an empty frame
    } finally { await rig.close(); }
  }, 90000);
});
