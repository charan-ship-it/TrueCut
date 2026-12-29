import { describe, expect, it } from 'vitest';
import { safeUrl, untraced } from '../src/film/film';
import { filmLayout } from '@truecut/engine/film.js';
import { toComposition } from '@truecut/shared/compose';

const project = (film: any, text = 'Only 21% of respondents report enterprise-wide AI. We rolled it out to 30,000 developers.') => ({
  id: 'p1', name: 'Slalom video', kind: 'ad', intake: { request: '', mustSay: '', cta: '', formats: ['4x5'] }, questions: [], visuals: [{ id: 'v1', kind: 'logo', file: 'assets/v1.png', use: true }],
  sources: [{ id: 's1', kind: 'url', ref: 'https://x.com', status: 'ready', text, label: 'x' }], film,
}) as any;

describe('the film', () => {
  it('only reads public pages, never the worker\'s own network', () => {
    expect(safeUrl('https://www.slalom.com/us/en')).toBe(true);
    for (const u of ['http://localhost:3000', 'http://127.0.0.1/', 'http://10.0.0.4/', 'http://192.168.1.1', 'http://169.254.169.254/latest/meta-data', 'http://postgres.railway.internal', 'file:///etc/passwd', 'ftp://x.com']) expect(safeUrl(u)).toBe(false);
  });
  it('flags a number on screen or spoken that no source has, and lets real ones through', () => {
    const f = { html: '<script>window.seek=function(t){}; const a = "79% are stuck between the two";</script>', lines: [{ text: 'Only 21% have AI across the enterprise.' }, { text: '30,000 developers in 14 months.' }], text: ['21%', '30,000'] };
    const read = { research: [{ text: 'Only 21% of respondents report enterprise-wide AI. We rolled it out to 30,000 developers.' }] };
    expect(untraced(project(f), read)).toEqual(['79%']);
    expect(untraced(project({ ...f, html: '<script>window.seek=function(t){ el.style.left = "120px"; }</script>' }), read)).toEqual([]);
  });
  it('plays as one composition with its own named scenes and caption lines', () => {
    const p = project({ html: '<script>window.seek=function(t){}</script>', total: 26.7, format: '4x5', fonts: ['Inter'], assets: { logo: 'v1' }, scenes: [{ name: 'The 21%', start: 0, end: 7.5 }, { name: 'End card', start: 21, end: 26.7 }], lines: [{ text: 'Only 21%.', start: 0.4, end: 2, words: [{ w: 'Only', s: 0.4, e: 0.7 }, { w: '21%.', s: 0.8, e: 2 }] }] });
    const c: any = toComposition(p);
    expect(c.mode).toBe('film'); expect(c.film.assets).toEqual({ logo: 'assets/v1.png' });
    const L = filmLayout(c);
    expect(L.duration).toBe(26.7); expect(L.scenes.map((s: any) => s.type)).toEqual(['The 21%', 'End card']);
    expect(L.captions[0].words.map((w: any) => w.w)).toEqual(['Only', '21%.']);
  });
  it('fits the scene list to the film when a revision changed its length', () => {
    const scenes = [{ name: 'Open', start: 0, end: 3.1 }, { name: 'Middle', start: 3.1, end: 18.39 }, { name: 'End', start: 18.39, end: 24.5 }, { name: 'Gone', start: 24.3, end: 25 }];
    const L = filmLayout({ film: { html: 'x', total: 24.18, scenes } });
    expect(L.scenes.map((s: any) => s.type)).toEqual(['Open', 'Middle', 'End']);
    expect(L.scenes[2].end).toBe(24.18);
    const longer = filmLayout({ film: { html: 'x', total: 26, scenes: scenes.slice(0, 3) } });
    expect(longer.scenes[2].end).toBe(26);
  });
});

import { formatsIn } from '../src/director/agent';
describe('render formats from what the person typed', () => {
  it('reads the formats they name, and nothing when they name none', () => {
    expect(formatsIn('Render it in 9:16 and 4:5')).toEqual(['9x16', '4x5']);
    expect(formatsIn('render a square one')).toEqual(['1x1']);
    expect(formatsIn('render the vertical version')).toEqual(['9x16']);
    expect(formatsIn('Render it')).toEqual([]);
  });
});

import { familyOf, latinFaces } from '../src/film/fonts';
describe("the brand's own fonts", () => {
  it('reads the real family out of a CSS font stack, skipping system and generic fonts', () => {
    expect(familyOf('"Plus Jakarta Sans", ui-sans-serif, system-ui, sans-serif')).toBe('Plus Jakarta Sans');
    expect(familyOf('Figtree, sans-serif')).toBe('Figtree');
    expect(familyOf('__Inter_d65c78, __Inter_Fallback_d65c78')).toBe('Inter');
    expect(familyOf('__Plus_Jakarta_Sans_3a1b2c, __Plus_Jakarta_Sans_Fallback_3a1b2c')).toBe('Plus Jakarta Sans');
    expect(familyOf('-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif')).toBe('');
  });
  it('takes only the Latin files from Google Fonts CSS', () => {
    const css = `/* latin-ext */\n@font-face {\n  font-family: 'Figtree';\n  font-style: normal;\n  font-weight: 700;\n  src: url(https://fonts.gstatic.com/s/figtree/v1/ext.woff2) format('woff2');\n}\n/* latin */\n@font-face {\n  font-family: 'Figtree';\n  font-style: normal;\n  font-weight: 700;\n  src: url(https://fonts.gstatic.com/s/figtree/v1/latin.woff2) format('woff2');\n}`;
    expect(latinFaces(css)).toEqual([[700, 'normal', 'https://fonts.gstatic.com/s/figtree/v1/latin.woff2']]);
  });
});

import { sceneCuts, isDip } from '../src/film/film';
describe('reviewing scene changes', () => {
  it('finds the cuts from the scene list (or the lines), not too close together', () => {
    expect(sceneCuts({ scenes: [{ start: 0 }, { start: 3.1 }, { start: 3.3 }, { start: 10 }, { start: 23.9 }] }, 24)).toEqual([3.1, 10]);
    expect(sceneCuts({ lines: [{ start: 0.3 }, { start: 4 }, { start: 8.2 }] }, 12)).toEqual([4, 8.2]);
  });
  it('flags a cut where the picture goes nearly empty between two full scenes, and not a real cut or a fade from black', () => {
    expect(isDip([38, 20, 4, 9, 40])).toBe(true);    // the week fades out before "3-5" arrives
    expect(isDip([38, 35, 30, 36, 40])).toBe(false); // a clean handover
    expect(isDip([16.4, 15, 6.4, 20, 30.9])).toBe(true);  // measured on a real near-black cut
    expect(isDip([18.3, 15.6, 16.8, 30.9, 32.1])).toBe(false); // the same cut, fixed
    expect(isDip([2, 2, 2, 20, 40])).toBe(false);    // coming out of a deliberate black
  });
});

import { beatTimeline } from '../src/film/film';
describe('a film with no voiceover', () => {
  it('times each on-screen beat by its reading time plus its hold, with every word placed', () => {
    const tl = beatTimeline([{ text: "That $10,000 job didn't disappear." }, { text: 'It just called someone who picked up.', hold: 1.2 }, { text: 'Meet Pepper.' }]);
    const [a, b, c] = tl.lines;
    expect(a.start).toBe(0.4); expect(a.words.map((w) => w.w)).toEqual(['That', '$10,000', 'job', "didn't", 'disappear.']);
    expect(b.start).toBeCloseTo(a.end + 0.2, 3);
    expect(b.end - b.start).toBeCloseTo(7 / 3.3 + 1.2, 2);              // 7 words read at 3.3/s, then held 1.2s
    expect(c.end - c.start).toBeCloseTo(1.2 + 0.4, 2);                  // short beats still get 1.2s to read
    expect(tl.total).toBeCloseTo(c.end + 2.5, 2);
    for (const l of tl.lines) for (const w of l.words) { expect(w.s).toBeGreaterThanOrEqual(l.start); expect(w.e).toBeLessThanOrEqual(l.end); }
  });
});

import { cleanSvg, canUpload } from '../src/sources/ingest';
describe('an SVG the person uploads', () => {
  it('is accepted, and cleaned of anything that could run or load, with the drawing kept', () => {
    expect(canUpload('phone-icon.svg')).toBe(true);
    const dirty = '<?xml version="1.0"?><svg viewBox="0 0 24 24" onload="alert(1)"><script>fetch("x")</script><image href="https://evil.test/a.png"/><use href="#p"/><path id="p" d="M2 2h20" stroke="#E0218A" onclick="x()"/><foreignObject><div>x</div></foreignObject></svg>';
    const c = cleanSvg(dirty);
    expect(c).not.toMatch(/script|onload|onclick|foreignObject|evil\.test|<\?xml/);
    expect(c).toContain('<path id="p" d="M2 2h20" stroke="#E0218A"');
    expect(c).toContain('href="#p"'); // an internal reference is kept
  });
});

import { frameFill } from '../src/film/film';
import { chromium as pw } from 'playwright';
describe('how much of the frame a picture uses', () => {
  it('tells a small headline over a bare frame from a picture that carries it', async () => {
    const b = await pw.launch();
    try {
      const pg = await b.newPage({ viewport: { width: 540, height: 675 } });
      const shot = async (body: string) => { await pg.setContent(`<html><body style="margin:0;width:540px;height:675px;background:#15110d;font-family:sans-serif;color:#f4f2ec">${body}</body></html>`); return pg.screenshot({ type: 'jpeg', quality: 80 }); };
      // like the first Pepper film: a small headline at the top, a small drawing, the rest bare
      const sparse = await shot(`<div style="position:absolute;left:30px;top:24px;font-size:22px;font-weight:700">One missed call is a number.</div><div style="position:absolute;left:220px;top:250px;width:80px;height:60px;border:3px solid #f47920;border-radius:8px"></div>`);
      // kinetic text: a headline that carries the frame, a figure under it
      const full = await shot(`<div style="position:absolute;left:24px;top:30px;right:24px;font-size:64px;line-height:1.05;font-weight:800">One missed call is a <span style="color:#f47920">number.</span></div><div style="position:absolute;left:60px;top:300px;width:420px;height:200px;background:#2a1f16;border:4px solid #f47920;border-radius:16px"></div>`);
      const s = await frameFill(sparse, 540, 675); const f = await frameFill(full, 540, 675);
      expect(s).toBeLessThan(0.25); expect(f).toBeGreaterThan(0.4);
    } finally { await b.close(); }
  }, 60000);
});

import { pruneImages } from '../src/film/film';
describe('the conversation sent to Claude', () => {
  const pic = (n = 10) => ({ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: 'x'.repeat(n) } });
  const look = (id: string, n: number, bytes?: number) => ({ role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: [{ type: 'text', text: 'frames' }, ...Array.from({ length: n }, () => pic(bytes))] }] });
  const count = (m: any) => m.content.flatMap((b: any) => (b.type === 'image' ? [b] : b.content || [])).filter((x: any) => x.type === 'image').length;
  it('only grows in a normal session, so what was already sent stays cached', () => {
    const messages: any[] = [{ role: 'user', content: [{ type: 'text', text: 'brief' }, pic()] }]; let before = JSON.stringify(messages);
    for (let i = 0; i < 6; i++) { messages.push({ role: 'assistant', content: [] }, look('t' + i, 10)); pruneImages(messages); const now = JSON.stringify(messages); expect(now.startsWith(before.slice(0, -1))).toBe(true); before = now; }
  });
  it('drops old frames once, near the limits, and keeps the brief\'s pictures and the last two looks', () => {
    for (const [n, bytes, max] of [[30, 10, { images: 80, bytes: 1e9 }], [2, 100, { images: 999, bytes: 700 }]] as const) {
      const messages: any[] = [{ role: 'user', content: [pic()] }, look('a', n, bytes), look('b', n, bytes), look('c', n, bytes), look('d', n, bytes)];
      pruneImages(messages, max);
      expect(messages.map(count)).toEqual([1, 0, 0, n, n]);
    }
  });
});
