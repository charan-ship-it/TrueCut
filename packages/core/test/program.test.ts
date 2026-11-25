import { describe, it, expect } from 'vitest';
import { sanitizeProgram, programDoc, programText } from '@truecut/engine/program.js';
import { checkScenes } from '@truecut/shared/facts';
import { normalizeScene } from '../src/ads/ai';
import { better, isKeyScene, LENSES, CANDIDATES } from '../src/design/program';

const theme = { accent: '#B4532A', accent2: '#2B1D14', ink: '#2B1D14', muted: '#7A6652', bg: '#F1E6D6', bg2: '#E6D5BD', card: '#FBF4E8', line: '#D9C7AC', accentInk: '#fff', fonts: { display: 'Fraunces', body: 'DM Sans', mono: 'IBM Plex Mono' } };
const P = { W: 1080, H: 1350, CC: 612, dur: 4, seed: 1, words: [], assets: {}, safe: { top: 140, bottom: 1090, left: 60, right: 1020 }, fonts: [] };

describe('scene programs', () => {
  it('keeps scripts and styles but removes loaders, frames, forms and external references', () => {
    const h = sanitizeProgram(`<meta http-equiv="refresh" content="0;url=//x"><link rel=stylesheet href="https://x/a.css"><iframe src="https://x"></iframe><script src="https://x/a.js"></script><style>@import url(https://x/y.css);.a{background:url(https://x/i.png)}</style><img src="https://x/i.png"><img src="data:image/png;base64,AAAA"><script>window.seek=function(t){}</script><svg><text>Hi</text></svg>`);
    expect(h).toContain('window.seek');
    expect(h).toContain('data:image/png');
    expect(h).toContain('<svg>');
    expect(h).not.toMatch(/<(meta|link|iframe)/i);
    expect(h).not.toContain('https://x');
    expect(h).not.toMatch(/@import/);
  });
  it('wraps the program in a locked-down document with the CSP first and the harness before the author code', () => {
    const doc = programDoc('<script>window.seek=function(){}</script>', P, theme, {});
    expect(doc.indexOf('Content-Security-Policy')).toBeLessThan(doc.indexOf('<style>'));
    expect(doc).toContain("default-src 'none'");
    expect(doc).toContain("connect-src 'none'");
    expect(doc.indexOf('window.TC')).toBeLessThan(doc.indexOf('window.seek=function(){}'));
    expect(doc).toContain('--a:#B4532A');
  });
  it('cannot be broken out of through the data block', () => {
    const doc = programDoc('', { ...P, words: [{ w: '</script><script>alert(1)</script>', s: 0, e: 1 }] }, theme, {});
    expect(doc).not.toContain('</script><script>alert(1)');
  });
  it('reads static text only, never script or style', () => {
    expect(programText('<style>.a{}</style><script>var x="Saves 99%"</script><svg><text>Real words</text></svg>')).toBe('Real words');
  });
  it('turns a program with no motion or no markup into a headline', () => {
    const p: any = { visuals: [], facts: [] };
    expect(normalizeScene(p, { type: 'program', vo: 'Hello there', props: { html: '' } }).type).toBe('headline');
    expect(normalizeScene(p, { type: 'program', vo: 'Hello there', props: { html: '<div>a still picture with nothing moving in it at all, just words</div>' } }).type).toBe('headline');
    expect(normalizeScene(p, { type: 'program', vo: 'Hello', props: { html: '<div id=a>x</div><script>window.seek=function(t){}</script>' } }).type).toBe('program');
  });
  it('lets the fact guard read what a program declares it shows', () => {
    const base: any = { id: 'p1', name: 'x', kind: 'ad', stage: 'storyboard', facts: [], visuals: [], sources: [], questions: [], intake: {}, product: {}, scenes: [] };
    const bad = { ...base, scenes: [{ id: 's', type: 'program', props: { html: '<script>window.seek=function(){}</script>', text: ['Saves 73% of time'] }, facts: [] }] };
    expect(checkScenes(bad).some((i: any) => i.level === 'error')).toBe(true);
  });
  it('ignores layout metadata (the measured shift, the asset map) but still catches a number the scene draws', () => {
    const base: any = { id: 'p1', name: 'x', kind: 'ad', stage: 'storyboard', facts: [], visuals: [], sources: [], questions: [], intake: {}, product: {}, scenes: [] };
    const html = '<svg><text>Hello</text></svg><script>window.seek=function(){}</script>';
    const ok = { ...base, scenes: [{ id: 's', type: 'program', props: { html, text: ['Hello'], shift: { '4x5': 188, '9x16': 129 }, assets: { logo: 'v123' } }, facts: [] }] };
    expect(checkScenes(ok).filter((i: any) => i.level === 'error')).toEqual([]);
    const bad = { ...base, scenes: [{ id: 's', type: 'end', props: { html, text: ['Saves 73%'], shift: { '4x5': 188 } }, facts: [] }] };
    expect(checkScenes(bad).some((i: any) => i.level === 'error' && /73/.test(i.message))).toBe(true);
  });

  it('picks between candidates: a version the fact guard accepts beats a higher-scoring one it rejects, then the higher score', () => {
    expect(better({ score: 5, clean: true }, { score: 8, clean: false })).toBe(true);
    expect(better({ score: 8, clean: false }, { score: 5, clean: true })).toBe(false);
    expect(better({ score: 7, clean: true }, { score: 6, clean: true })).toBe(true);
    expect(better({ score: 6, clean: true }, { score: 7, clean: true })).toBe(false);
    expect(better({ score: 1, clean: false }, null)).toBe(true);
  });
  it('gives candidates to the hook, the reveal and the end card only, each under a different direction', () => {
    const p: any = { scenes: [{ id: 'a', type: 'program' }, { id: 'b', type: 'reveal' }, { id: 'c', type: 'program' }, { id: 'd', type: 'stat' }, { id: 'e', type: 'end' }] };
    expect(p.scenes.map((s: any) => isKeyScene(p, s))).toEqual([true, true, false, false, true]);
    expect(new Set(LENSES).size).toBe(LENSES.length);
    expect(LENSES.length).toBeGreaterThanOrEqual(CANDIDATES);
  });
});
