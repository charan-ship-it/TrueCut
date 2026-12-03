// Copies the renderer (packages/engine/src) into apps/web/public/engine so the browser can load the
// live preview player. The copy is generated — edit packages/engine, never apps/web/public/engine.
//
// Every module import in the copy carries a hash of the engine's sources (`./film.js?v=…`). The player is not
// content-hashed by Next, and a CDN gives script files a 4-hour browser cache, so after a deploy people kept
// running the old player. Same sources → same tag (still cached); any change → new URLs nobody has cached.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const src = path.join(root, 'packages/engine/src');
const dst = path.join(root, 'apps/web/public/engine');
fs.rmSync(dst, { recursive: true, force: true });
fs.cpSync(src, dst, { recursive: true, filter: (f) => !f.endsWith('.d.ts') });

const files = fs.readdirSync(dst).filter((f) => /\.(js|html)$/.test(f));
const hash = crypto.createHash('sha1');
for (const f of [...files].sort()) hash.update(f).update(fs.readFileSync(path.join(dst, f)));
const v = hash.digest('hex').slice(0, 10);
for (const f of files) {
  const p = path.join(dst, f); const s = fs.readFileSync(p, 'utf8');
  const out = s.replace(/(from\s+|import\s*\(\s*)(['"])(\.\/[\w.-]+\.js)\2/g, (_m, pre, q, mod) => `${pre}${q}${mod}?v=${v}${q}`);
  if (out !== s) fs.writeFileSync(p, out);
}
console.log(`engine → apps/web/public/engine (v=${v})`);
