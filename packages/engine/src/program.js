// Scene programs: Nick writes a whole scene as a small web program (HTML, CSS, SVG, canvas, JavaScript) instead of
// filling a template. The program is untrusted, so it never runs in the player's own page. It runs in a sandboxed
// iframe (no same-origin, no network, no timers) and is driven by ONE clock: the player posts the scene time,
// the program draws that moment, and says when it has. That keeps every render frame-exact, like every other scene.
//
// What a program author writes (the harness below supplies the rest):
//   <style>…</style> <svg|div|canvas>…</svg> <script> window.seek = function (t, dur) { /* draw time t seconds */ } </script>
//   - window.seek(t, dur) is called for every frame with the scene-local time. It must be a pure function of t:
//     no setTimeout, setInterval, requestAnimationFrame, Date or random that is not seeded (they are disabled / frozen).
//   - CSS animations and Element.animate() animations need no code at all: the harness seeks them to t for you.
//   - window.TC gives: W, H, dur, CC (frame centre y), safe {top,bottom,left,right} (clear of the HUD and captions),
//     words [{w,s,e}] (when each word is spoken, scene-local seconds), assets {name: dataUrl}, ease.*, lerp, clamp, rng(seed), mix(t,a,b).
//   - Colours and fonts come from CSS variables (--a accent, --cr ink, --mu muted, --bg, --card, --ln, --fd display font, --fb body font).
import { FONTS } from './styles.js';

export const PROGRAM_MAX = 80000;

/** Where a program may put important things: clear of the HUD above and the (up to two-line) captions below. The ONE definition: the player gives it to a
 *  program as TC.safe, and the authoring step measures a drawing against the same numbers. H is the frame height the scene is laid out in (1350 or 1920). */
export function programSafe(W, H) { const tall = H > 1500; return { top: tall ? 320 : 140, bottom: H - (tall ? 570 : 290), left: 60, right: W - 60 }; }

/** Reduce a program's markup to what the sandbox needs. The CSP is the real wall; this removes what it would only block anyway. */
export function sanitizeProgram(html, max = PROGRAM_MAX) {
  let h = String(html ?? '').slice(0, max);
  h = h.replace(/<!--[\s\S]*?-->/g, '')
    // tags that load things, navigate, or could restate the policy: whole blocks when they close, then any stray open, close or void tag
    .replace(/<\s*(iframe|object|form|button|textarea|select|audio|video|frameset)\b[^>]*>[\s\S]*?<\/\s*\1\s*>/gi, '')
    .replace(/<\s*\/?\s*(iframe|object|embed|link|meta|base|form|input|button|textarea|select|audio|video|frame|frameset)\b[^>]*>/gi, '')
    // external scripts (inline scripts are the point)
    .replace(/<\s*script\b[^>]*\bsrc\s*=[^>]*>[\s\S]*?<\/\s*script\s*>/gi, '')
    .replace(/@import[^;]*;?/gi, '').replace(/javascript:/gi, '')
    // anything that is not an in-page reference or an inline image
    .replace(/\s(href|xlink:href|src|action|formaction)\s*=\s*("\s*(?!#|data:image\/(png|jpe?g|webp|svg\+xml)[;,])[^"]*"|'\s*(?!#|data:image\/(png|jpe?g|webp|svg\+xml)[;,])[^']*')/gi, '')
    .replace(/url\(\s*(['"]?)\s*(?!#|data:(image|font)\/)[^)]*\)/gi, 'none');
  return h;
}

/** The words a viewer can read in a program's static markup (scripts and styles excluded). Programs also declare what they draw with props.text. */
export function programText(html) {
  return String(html ?? '').replace(/<script[\s\S]*?<\/script>/gi, ' ').replace(/<style[\s\S]*?<\/style>/gi, ' ').replace(/<[^>]*>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim();
}

const CSP = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; connect-src 'none'; frame-src 'none'; form-action 'none'; base-uri 'none'";

// Trusted code that runs before the author's. Kept as a function so it is real JavaScript (checked, not a string), then serialised.
function harness(P) {
  const mulberry = (a) => () => { a |= 0; a = (a + 0x6D2B79F5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  const clamp = (x, a = 0, b = 1) => Math.max(a, Math.min(b, x));
  const ease = {
    out: (x) => 1 - Math.pow(1 - clamp(x), 3), in: (x) => Math.pow(clamp(x), 3),
    inOut: (x) => { x = clamp(x); return x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2; },
    expo: (x) => (x >= 1 ? 1 : 1 - Math.pow(2, -10 * clamp(x))),
    back: (x) => { x = clamp(x); const c = 1.70158; return 1 + (c + 1) * Math.pow(x - 1, 3) + c * Math.pow(x - 1, 2); },
    elastic: (x) => { x = clamp(x); return x === 0 || x === 1 ? x : Math.pow(2, -10 * x) * Math.sin((x * 10 - 0.75) * ((2 * Math.PI) / 3)) + 1; },
    linear: (x) => clamp(x),
  };
  let frozen = 0; const pendingImgs = [];
  Math.random = mulberry(P.seed || 1);
  const noop = () => 0;
  window.setTimeout = noop; window.setInterval = noop; window.requestAnimationFrame = noop; window.requestIdleCallback = noop;
  Date.now = () => frozen; performance.now = () => frozen;
  const errors = [];
  const say = (m) => { try { parent.postMessage(Object.assign({ tc: 1 }, m), '*'); } catch (e) { /* no parent */ } };
  window.addEventListener('error', (e) => { errors.push(String(e.message || e)); say({ k: 'err', msg: String(e.message || e) }); });
  window.TC = {
    W: P.W, H: P.H, CC: P.CC, dur: P.dur, safe: P.safe, words: P.words, lines: P.lines || [], scenes: P.scenes || [], assets: P.assets, ease, clamp,
    lerp: (a, b, x) => a + (b - a) * x, mix: (t, a, b) => clamp((t - a) / Math.max(1e-6, b - a)),
    rng: mulberry, t: 0,
    /** a decoded <img> for a named asset (the project's own screenshots, logo, people). Ask for it at load, draw it from seek(). */
    img: (name) => { const im = new Image(); im.src = P.assets[name] || ''; pendingImgs.push(im.decode ? im.decode().catch(() => {}) : Promise.resolve()); return im; },
    /** scene-local second a spoken word starts (by index, or by the first word that starts with the text); null if unknown */
    at: (w) => { const f = typeof w === 'number' ? P.words[w] : P.words.find((x) => String(x.w).toLowerCase().replace(/[^a-z0-9]/g, '').startsWith(String(w).toLowerCase())); return f ? f.s : null; },
  };
  // Two things authors keep getting wrong, repaired here so a frame is never broken by them:
  //  - an inline <svg> with no width/height inside a flex row collapses to nothing (icons landed on top of the text): size it from its viewBox
  //  - an <img> given a URL is blocked by the sandbox: <img data-asset="logo"> binds to the project's own asset by name (or by visual id)
  const bindAssets = () => document.querySelectorAll('img[data-asset]').forEach((im) => {
    const k = im.getAttribute('data-asset'); const u = P.assets[k] || (P.ids && P.assets[P.ids[k]]);
    if (u && im.getAttribute('src') !== u) im.setAttribute('src', u);
  });
  const healSvgs = () => document.querySelectorAll('svg').forEach((sv) => {
    if (sv.__tcSeen || !sv.getClientRects().length) return;
    const cs = getComputedStyle(sv); const r = sv.getBoundingClientRect();
    if (cs.position === 'absolute' || cs.position === 'fixed' || (r.width >= 2 && r.height >= 2)) { sv.__tcSeen = 1; return; }
    const vb = sv.viewBox && sv.viewBox.baseVal; const w = vb && vb.width ? Math.min(Math.max(vb.width, 14), 56) : 20; const h = vb && vb.width ? w * (vb.height / vb.width) : w;
    sv.setAttribute('width', String(w)); sv.setAttribute('height', String(h)); sv.style.flex = 'none'; sv.__tcSeen = 1;
  });
  const drive = (t, d) => {
    frozen = t * 1000; window.TC.t = t;
    const setAnims = () => document.getAnimations().forEach((a) => { try { a.pause(); a.currentTime = t * 1000; } catch (e) { /* finished or detached */ } });
    setAnims();
    if (typeof window.seek === 'function') window.seek(t, d);
    setAnims(); // animations the program created inside seek
    bindAssets(); healSvgs();
  };
  window.addEventListener('message', (ev) => {
    const m = ev.data; if (ev.source !== parent || !m || m.tc !== 'seek') return;
    try { drive(m.t, m.d); } catch (e) { errors.push(String(e && e.message || e)); say({ k: 'err', msg: String(e && e.message || e) }); }
    say({ k: 'ack', seq: m.seq });
  });
  window.__tcErrors = errors;
  const fontsReady = Promise.all((P.fonts || []).map((f) => document.fonts.load(f).catch(() => {}))).then(() => document.fonts.ready);
  const go = () => fontsReady.then(() => { bindAssets(); return Promise.all([...pendingImgs, ...[...document.images].map((i) => (i.decode ? i.decode().catch(() => {}) : null))]); }).then(() => { try { drive(0, P.dur); } catch (e) { /* first frame is drawn on the first seek */ } say({ k: 'ready', hasSeek: typeof window.seek === 'function' }); });
  if (document.readyState === 'complete') go(); else window.addEventListener('load', go);
}

const fontFaces = (fontData) => Object.entries(fontData || {}).map(([fam, faces]) => faces.map((f) => `@font-face{font-family:'${fam}';src:url(${f.data}) format('woff2');font-weight:${f.weight};font-style:${f.style || 'normal'};font-display:block}`).join('')).join('\n');

/** The full document for one program scene. `P` is the numbers the harness exposes; `fontData` is {family: [{data, weight, style}]} already inlined. */
/** `libs`: library code the composition asked for (e.g. three.js), inlined so the sandbox stays offline. */
export function programDoc(html, P, theme, fontData, max, libs = '') {
  const v = (k, x) => `--${k}:${x};`;
  const vars = v('a', theme.accent) + v('a2', theme.accent2) + v('cr', theme.ink) + v('ink', theme.ink) + v('mu', theme.muted) + v('bg', theme.bg) + v('bg2', theme.bg2) + v('card', theme.card) + v('ln', theme.line) + v('ai', theme.accentInk) +
    v('fb', `'${theme.fonts.body}',sans-serif`) + v('fd', `'${theme.fonts.display}',serif`) + v('fm', `'${theme.fonts.mono}',monospace`);
  const body = sanitizeProgram(html, max);
  const data = JSON.stringify(P).replace(/</g, '\\u003c');
  return `<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="${CSP}"><meta charset="utf-8">
<style>${fontFaces(fontData)}
html,body{margin:0;padding:0;width:${P.W}px;height:${P.H}px;overflow:hidden;background:transparent}
body{${vars}color:var(--cr);font-family:var(--fb);-webkit-font-smoothing:antialiased}
/* a drawing that is a direct child of the page fills the frame; an icon inside a tag or row flows with its text (it used to be absolutely positioned too, which put every icon on top of its label) */
body>svg{position:absolute;left:0;top:0}
body>svg:not([width]){width:100%}body>svg:not([height]){height:100%}
svg{flex:none}</style>
${libs ? `<script>${libs}</script>` : ''}<script>(${harness.toString()})(${data})</script></head><body>${body}</body></html>`;
}

/** Font families (and the weights Nick may use) a program can draw with: the project's display, body and mono fonts. */
export function programFonts(S) {
  const fams = [...new Set([S.fonts.display, S.fonts.body, S.fonts.mono].filter(Boolean))];
  return fams.filter((f) => FONTS[f]).map((fam) => ({ fam, files: FONTS[fam].files }));
}
