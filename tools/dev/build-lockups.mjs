// The logo used in the app is ONE mark, the app icon (orange rounded square, white and black halves), because it looks exactly the same on a light page
// and a dark one; the bare mark flips its right half between white and black. The kit's lockups carry the bare mark, so these two are the kit's own lockups
// with only that mark swapped for the app icon: the wordmark paths and colours are untouched.
//   node tools/dev/build-lockups.mjs   → apps/web/public/brand/truecut-lockup-tile-on-dark.svg, truecut-lockup-tile-on-light.svg
import fs from 'node:fs';
import path from 'node:path';
const brand = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', '..', 'apps/web/public/brand');
const TILE = '<svg x="0" y="0" width="50" height="50" viewBox="0 0 1024 1024"><rect width="1024" height="1024" rx="230" fill="#f47920"/><svg x="192" y="192" width="640" height="640" viewBox="9 7 52 52"><g transform="translate(-4 1)" stroke-width="4" stroke-linejoin="round"><path d="M18 10L33.2 19.8L28.3 47.4L18 54Z" fill="#ffffff" stroke="#ffffff"/><path d="M33.2 19.8L52 32L28.3 47.4Z" transform="translate(8 -2)" fill="#0b0b0f" stroke="#0b0b0f"/></g></svg></svg>';
for (const theme of ['dark', 'light']) {
  const src = fs.readFileSync(path.join(brand, `truecut-lockup-on-${theme}.svg`), 'utf8');
  const m = src.match(/<svg x="0" y="0" width="47" height="50" viewBox="11\.5 8 47 50">[\s\S]*?<\/svg>/);
  if (!m) throw new Error(`the kit's ${theme} lockup no longer has the bare mark where this expects it`);
  fs.writeFileSync(path.join(brand, `truecut-lockup-tile-on-${theme}.svg`), src.replace(m[0], TILE));
}
console.log('built truecut-lockup-tile-on-dark.svg and truecut-lockup-tile-on-light.svg');
