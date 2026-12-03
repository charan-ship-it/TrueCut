// The brand's own type. The crawler measures which families a site sets its headings and body in; films could only use
// the fonts TrueCut ships, so a site in Plus Jakarta Sans and Figtree came out in Manrope and Inter. When a family is
// on Google Fonts (open licences: OFL / Apache), its Latin files are fetched into the project and offered to the
// director as the brand's fonts; the player loads them with the film like any other asset.
import fs from 'node:fs';
import { getProject, updateProject } from '@truecut/db';
import { projectPath } from '@truecut/storage';
import { FONTS } from '@truecut/engine/styles.js';

const GENERIC = /^(serif|sans-serif|monospace|cursive|fantasy|system-ui|ui-\w+|-apple-system|blinkmacsystemfont|segoe ui|roboto|helvetica( neue)?|arial|georgia|times( new roman)?|courier( new)?|apple color emoji|segoe ui emoji|noto color emoji|inherit|initial)$/i;
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';
const WEIGHTS = [400, 500, 600, 700, 800];

/** The first real family in a CSS font stack ("\"Plus Jakarta Sans\", ui-sans-serif, …" → "Plus Jakarta Sans"). */
export function familyOf(stack: string) {
  for (const raw of String(stack || '').split(',')) {
    let f = raw.trim().replace(/^["']|["']$/g, '').trim();
    if (/fallback/i.test(f)) continue;
    const next = f.match(/^__(.+?)_[0-9a-f]{5,8}$/i); // Next.js font names: __Plus_Jakarta_Sans_3a1b2c
    if (next) f = next[1].replace(/_/g, ' ');
    if (f && !GENERIC.test(f) && !f.startsWith('__')) return f;
  }
  return '';
}

/** Google Fonts' CSS for one family → its Latin faces: [weight, style, url]. */
export function latinFaces(css: string) {
  const out: [number, string, string][] = [];
  for (const m of css.matchAll(/\/\*\s*latin\s*\*\/\s*@font-face\s*{([^}]*)}/g)) {
    const b = m[1]; const w = +(b.match(/font-weight:\s*(\d+)/)?.[1] || 400); const st = b.match(/font-style:\s*(\w+)/)?.[1] || 'normal';
    const url = b.match(/url\((https:[^)]+\.woff2)\)/)?.[1]; if (url) out.push([w, st, url]);
  }
  return out;
}

async function css(family: string, spec: string) {
  const r = await fetch(`https://fonts.googleapis.com/css2?family=${encodeURIComponent(family).replace(/%20/g, '+')}${spec}&display=swap`, { headers: { 'user-agent': UA }, signal: AbortSignal.timeout(15000) });
  return r.ok ? r.text() : '';
}

/** Fetch the site's heading and body families into the project. Returns what was added and what could not be found. */
export async function loadBrandFonts(pid: string) {
  const p = await getProject(pid);
  const have: Record<string, [number, string, number, string?][]> = p.film?.brandFonts || {};
  const wanted = [...new Set(p.sources.flatMap((s: any) => [s.meta?.look?.headFont, s.meta?.look?.bodyFont]).map(familyOf).filter(Boolean))]
    .filter((f) => !(FONTS as any)[f] && !have[f]).slice(0, 3);
  const added: string[] = []; const missing: string[] = [];
  for (const fam of wanted) {
    try {
      // one request for the usual weights; a family without some of them answers 400, so then ask weight by weight
      let faces = latinFaces(await css(fam, `:wght@${WEIGHTS.join(';')}`));
      if (!faces.length) for (const w of WEIGHTS) faces.push(...latinFaces(await css(fam, `:wght@${w}`)));
      if (!faces.length) { missing.push(fam); continue; }
      const slug = fam.toLowerCase().replace(/[^a-z0-9]+/g, '-');
      fs.mkdirSync(projectPath(pid, 'fonts'), { recursive: true });
      const files: [number, string, number, string?][] = [];
      for (const [w, st, url] of faces) {
        const rel = `fonts/${slug}-${w}${st === 'italic' ? 'i' : ''}.woff2`;
        if (!fs.existsSync(projectPath(pid, rel))) {
          const r = await fetch(url, { signal: AbortSignal.timeout(15000) }); if (!r.ok) continue;
          const buf = Buffer.from(await r.arrayBuffer()); if (buf.length > 600_000) continue;
          fs.writeFileSync(projectPath(pid, rel), buf);
        }
        files.push([w, rel, 0, st === 'italic' ? 'italic' : undefined]);
      }
      if (files.length) { have[fam] = files; added.push(fam); } else missing.push(fam);
    } catch { missing.push(fam); }
  }
  await updateProject(pid, (pp) => { pp.film = { ...(pp.film || {}), brandFonts: { ...(pp.film?.brandFonts || {}), ...have }, ...(missing.length ? { fontsMissing: [...new Set([...(pp.film?.fontsMissing || []), ...missing])] } : {}) }; });
  return { added, missing };
}
