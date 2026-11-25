// Rebuilds every PNG of the TrueCut logo from the brand kit's SVGs (apps/web/public/brand), so the PNGs can never drift from the source:
//   node tools/dev/rasterize-brand.mjs
//   apple-icon.png (180)            ← truecut-app-icon.svg (full-bleed square; iOS rounds it)
//   brand/truecut-mark-512|1024.png ← truecut-app-icon-rounded.svg
//   extension/icons/icon-16|32|48|128.png ← truecut-app-icon-rounded.svg
//   brand/truecut-social.png (1200×630): the link-preview card, the tile lockup (run build-lockups.mjs first) with the headline and tagline.
import { chromium } from 'playwright';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', '..');
const brand = path.join(root, 'apps/web/public/brand'); const fonts = path.join(root, 'packages/engine/src/fonts');
const svg = (n) => fs.readFileSync(path.join(brand, n), 'utf8');
const dataUrl = (s) => 'data:image/svg+xml;base64,' + Buffer.from(s).toString('base64');
const b = await chromium.launch({ executablePath: process.env.TRUECUT_CHROMIUM || undefined });
async function shot(file, w, h, html, transparent = true) {
  const p = await b.newPage({ viewport: { width: w, height: h }, deviceScaleFactor: 1 });
  const tmp = path.join(brand, `.raster-${process.pid}.html`); fs.writeFileSync(tmp, html);
  await p.goto(pathToFileURL(tmp).href); await p.evaluate(() => document.fonts.ready); await p.waitForTimeout(150);
  await p.screenshot({ path: file, omitBackground: transparent, clip: { x: 0, y: 0, width: w, height: h } });
  await p.close(); fs.rmSync(tmp);
}
const icon = (name, size) => `<!doctype html><body style="margin:0;background:transparent"><img src="${dataUrl(svg(name))}" width="${size}" height="${size}" style="display:block">`;
await shot(path.join(root, 'apps/web/app/apple-icon.png'), 180, 180, icon('truecut-app-icon.svg', 180), false);
for (const s of [512, 1024]) await shot(path.join(brand, `truecut-mark-${s}.png`), s, s, icon('truecut-app-icon-rounded.svg', s));
for (const s of [16, 32, 48, 128]) await shot(path.join(root, `apps/extension/icons/icon-${s}.png`), s, s, icon('truecut-app-icon-rounded.svg', s));
const ff = (fam, file, w = 400, st = 'normal') => `@font-face{font-family:'${fam}';src:url(${pathToFileURL(path.join(fonts, file)).href}) format('woff2');font-weight:${w};font-style:${st}}`;
await shot(path.join(brand, 'truecut-social.png'), 1200, 630, `<!doctype html><style>
${ff('IS', 'instrument-serif-latin-400-normal.woff2')}${ff('IS', 'instrument-serif-latin-400-italic.woff2', 400, 'italic')}${ff('DM', 'dm-sans-latin-500-normal.woff2', 500)}
html,body{margin:0;width:1200px;height:630px;background:#0b0b0b;overflow:hidden}
.glow{position:absolute;inset:0;background:radial-gradient(ellipse 620px 250px at 83% 108%,rgba(244,121,32,.26),transparent 70%)}
.logo{position:absolute;left:92px;top:121px;height:72px}
h1{position:absolute;left:92px;top:243px;margin:0;font:400 104px/0.96 IS,serif;letter-spacing:-.02em;color:#f1ede4}
h1 i{color:#f47920}
p{position:absolute;left:92px;top:474px;margin:0;font:500 25px DM,sans-serif;color:#a39e95}
</style><div class="glow"></div><img class="logo" src="${dataUrl(svg('truecut-lockup-tile-on-dark.svg'))}"><h1>Drop a link.<br><i>Get a film.</i></h1><p>Fact-checked motion videos, directed in a conversation.</p>`, false);
await b.close();
console.log('rebuilt: apple-icon, mark-512/1024, extension icons 16/32/48/128, social card');
