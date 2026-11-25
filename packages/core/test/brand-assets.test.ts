import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { ROOT } from '@truecut/config';

// The TrueCut logo kit (apps/web/public/brand) is served from the app's own origin, so an SVG with a script or an external reference would be a hole.
// It also has to stay complete and the generated PNGs the right size (tools/dev/rasterize-brand.mjs rebuilds them from the SVGs).
const brand = path.join(ROOT, 'apps/web/public/brand');
const svgs = () => [...fs.readdirSync(brand).filter((f) => f.endsWith('.svg')).map((f) => path.join(brand, f)), path.join(ROOT, 'apps/web/app/icon.svg')];
const png = (f: string) => { const b = fs.readFileSync(f); return { w: b.readUInt32BE(16), h: b.readUInt32BE(20) }; };

describe('TrueCut logo kit', () => {
  it('has every file of the kit', () => {
    for (const n of ['lockup-on-dark', 'lockup-on-light', 'lockup-stacked-on-dark', 'lockup-stacked-on-light', 'mark-black', 'mark-white', 'mark-on-dark', 'mark-on-light', 'mark-small', 'app-icon', 'app-icon-rounded']) expect(fs.existsSync(path.join(brand, `truecut-${n}.svg`)), n).toBe(true);
  });
  it('is plain drawing: no script, handler, embedded page, image or external reference in any SVG', () => {
    for (const f of svgs()) {
      const s = fs.readFileSync(f, 'utf8');
      expect(s, f).toMatch(/^<svg\b/);
      expect(s, f).not.toMatch(/<script|<foreignObject|<image|<iframe|<use\b|\son[a-z]+\s*=|javascript:|@import|(?:href|src)\s*=\s*["'](?!#)|url\(\s*["']?(?!#)/i);
    }
  });
  it('shows ONE mark everywhere: the app icon, identical in light and dark (the bare mark flips its right half with the theme)', () => {
    const tile = (th: string) => fs.readFileSync(path.join(brand, `truecut-lockup-tile-on-${th}.svg`), 'utf8');
    for (const th of ['dark', 'light']) {
      expect(tile(th), th).toContain('rx="230"');                 // the rounded square
      expect(tile(th), th).not.toContain('viewBox="11.5 8 47 50"');                       // not the kit's bare mark
    }
    const markOf = (s: string) => s.match(/<svg x="0" y="0" width="50"[\s\S]*?<\/svg><\/svg>/)![0];
    expect(markOf(tile('dark'))).toBe(markOf(tile('light')));                               // the same mark in both themes
    const shell = fs.readFileSync(path.join(ROOT, 'apps/web/components/Shell.tsx'), 'utf8');
    expect(shell).toContain('truecut-lockup-tile-on-dark.svg');
    expect(shell).toContain('truecut-lockup-tile-on-light.svg');
    expect(shell).not.toMatch(/truecut-lockup-on-(dark|light)\.svg/);                     // never the bare-mark lockup in the app
  });
  it('uses the kit app icon as the favicon', () => {
    expect(fs.readFileSync(path.join(ROOT, 'apps/web/app/icon.svg'), 'utf8')).toBe(fs.readFileSync(path.join(brand, 'truecut-app-icon-rounded.svg'), 'utf8'));
  });
  it('has the generated PNGs at the right size', () => {
    expect(png(path.join(ROOT, 'apps/web/app/apple-icon.png'))).toEqual({ w: 180, h: 180 });
    expect(png(path.join(brand, 'truecut-mark-512.png'))).toEqual({ w: 512, h: 512 });
    expect(png(path.join(brand, 'truecut-mark-1024.png'))).toEqual({ w: 1024, h: 1024 });
    expect(png(path.join(brand, 'truecut-social.png'))).toEqual({ w: 1200, h: 630 });
    for (const s of [16, 32, 48, 128]) expect(png(path.join(ROOT, `apps/extension/icons/icon-${s}.png`)), `extension ${s}`).toEqual({ w: s, h: s });
  });
  it('is only referenced by files that exist', () => {
    for (const f of ['apps/web/components/Shell.tsx', 'apps/web/app/layout.tsx']) {
      for (const m of fs.readFileSync(path.join(ROOT, f), 'utf8').matchAll(/\/brand\/([\w.-]+)/g)) expect(fs.existsSync(path.join(brand, m[1])), `${f} → ${m[1]}`).toBe(true);
    }
  });
});
