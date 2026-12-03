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
