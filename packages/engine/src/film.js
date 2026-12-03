// Film: the whole video is ONE composition that Claude writes and revises, the way a motion designer builds a film in one
// project rather than as separate slides. It is untrusted code, so it runs in the same sandbox as a scene program (no
// network, no same-origin, frozen clock; see program.js) and this player is its only clock: every frame the player posts
// the time, the film draws that moment and answers, so the preview and the render are the same frame for frame.
//
// What the film's author writes: a full document body (style, markup, script) that defines window.seek(t) — a pure
// function of t that draws the whole film at second t. It gets window.TC: W, H, dur, lines [{text, start, end, words}],
// words [{w, s, e}] (every spoken word, film seconds), scenes, assets {name: dataUrl}, ease.*, lerp, clamp, mix, rng, at(word).
import { programDoc } from './program.js';
import { FONTS } from './styles.js';

export const FILM_MAX = 200000;
/** Libraries a film can ask for by name: three.js r149 (MIT, see lib/three-LICENSE.txt) exposes window.THREE. */
export const LIBS = { three: 'three-r149.min.js' };
const DIMS = { '4x5': [1080, 1350], '9x16': [1080, 1920], '1x1': [1080, 1080] };

/** The timeline the app shows under the preview: the film's own named scenes. */
export function filmLayout(comp) {
  const f = comp.film || {}; const duration = Number(f.total) || 0;
  // The scene list is the director's; the length is the voice's. A revision that re-records the voice changes the length
  // without always restating the scenes (24.5s of scenes on a 24.18s film), so scenes are fitted to the film: nothing
  // past the end, and the last scene runs to the end.
  const listed = (f.scenes || []).filter((s) => (+s.start || 0) < duration - 0.05);
  const scenes = (listed.length ? listed : [{ name: 'Film', start: 0, end: duration }]).map((s, index, all) => {
    const start = Math.min(+s.start || 0, duration); const end = index === all.length - 1 ? duration : Math.min(+s.end || duration, duration);
    return { id: 'fs' + index, index, type: s.name || `Scene ${index + 1}`, start, end, dur: Math.max(0.1, end - start),
      vo: { text: (f.lines || []).filter((l) => l.start < end && l.end > start).map((l) => l.text).join(' ') } };
  });
  const captions = (f.lines || []).map((l) => ({ start: l.start, end: l.end, words: (l.words || []).map((w) => ({ w: w.w })) }));
  return { duration, scenes, captions, beat: 0.5, revealAt: null };
}

export function mount(wrap, comp, opts) {
  const f = comp.film || {};
  const [W, H] = DIMS[opts.format] || DIMS[f.format] || DIMS['4x5'];
  wrap.innerHTML = ''; wrap.style.width = W + 'px'; wrap.style.height = H + 'px';
  const fr = document.createElement('iframe');
  fr.setAttribute('sandbox', 'allow-scripts'); fr.setAttribute('scrolling', 'no'); fr.setAttribute('title', 'film');
  Object.assign(fr.style, { position: 'absolute', left: 0, top: 0, width: W + 'px', height: H + 'px', border: '0', background: '#000' });
  wrap.appendChild(fr);
  const waitFor = new Map(); let seq = 0; let isReady = false;
  const onMsg = (ev) => {
    const m = ev.data; if (ev.source !== fr.contentWindow || !m || m.tc !== 1) return;
    if (m.k === 'ack') { const r = waitFor.get(m.seq); if (r) { waitFor.delete(m.seq); r(); } }
    else if (m.k === 'ready') { isReady = true; if (gate.res) gate.res(); }
    else if (m.k === 'err') (window.__programErrors = window.__programErrors || []).push(m.msg);
  };
  window.addEventListener('message', onMsg);
  const gate = {}; gate.p = new Promise((res) => { gate.res = res; setTimeout(res, 15000); });
  const toData = async (url) => { const r = await fetch(url + (url.includes('?') ? '&' : '?') + 'proxy=1'); /* through the app, never a cross-origin redirect (CORS) */ if (!r.ok) throw new Error(String(r.status)); const b = await r.blob(); if (b.size > 12e6) throw new Error('too large'); return new Promise((res, rej) => { const x = new FileReader(); x.onload = () => res(x.result); x.onerror = rej; x.readAsDataURL(b); }); };
  const assetUrl = (file) => (opts.assetBase || '') + file;
  const words = (f.lines || []).flatMap((l) => l.words || []);
  const ready = (async () => {
    const fontData = {};
    for (const fam of f.fonts || []) {
      // the brand's own fonts (fetched from the site's type into the project) load like assets; the rest are bundled
      const own = f.brandFonts && f.brandFonts[fam]; const def = own ? { files: own } : FONTS[fam]; if (!def) continue; fontData[fam] = [];
      for (const [w, file, wmax, style] of def.files) { try { fontData[fam].push({ data: await toData(own ? assetUrl(file) : `${opts.fontBase || './fonts/'}${file}.woff2`), weight: wmax ? `${w} ${wmax}` : w, style }); } catch { /* a missing face falls back */ } }
    }
    const assets = {};
    for (const [name, file] of Object.entries(f.assets || {})) { try { assets[name] = await toData(assetUrl(file)); } catch { /* an unreadable asset is simply absent */ } }
    const P = { W, H, CC: H / 2, dur: Number(f.total) || 0, seed: 7, words, lines: f.lines || [], scenes: f.scenes || [], assets, ids: {}, safe: { top: 60, bottom: H - 60, left: 60, right: W - 60 },
      fonts: Object.entries(fontData).flatMap(([fam, faces]) => faces.map((x) => `${String(x.weight).split(' ')[0]} 20px "${fam}"`)) };
    const theme = { accent: '#0C62FB', accent2: '#0C62FB', ink: '#111', muted: '#666', bg: '#fff', bg2: '#f4f4f4', card: '#fff', line: '#ddd', accentInk: '#fff', fonts: { body: (f.fonts || [])[0] || 'Inter', display: (f.fonts || [])[0] || 'Inter', mono: 'JetBrains Mono' } };
    // libraries a film asked for (pinned, shipped with the player, inlined: the sandbox never loads anything itself)
    let libs = '';
    for (const name of f.libs || []) { const file = LIBS[name]; if (!file) continue; try { const r = await fetch(new URL(`./lib/${file}`, import.meta.url)); if (r.ok) libs += (await r.text()) + '\n'; } catch { /* without it the film reports its own error */ } }
    fr.srcdoc = programDoc(f.html || '', P, theme, fontData, FILM_MAX, libs);
    await gate.p;
  })();
  return {
    width: W, height: H, duration: Number(f.total) || 0, media: null, ready,
    layout: filmLayout(comp),
    render(t) {
      if (!isReady || !fr.contentWindow) return undefined;
      const id = ++seq;
      const done = new Promise((res) => { waitFor.set(id, res); setTimeout(() => { if (waitFor.delete(id)) res(); }, 5000); });
      fr.contentWindow.postMessage({ tc: 'seek', t, d: Number(f.total) || 0, seq: id }, '*');
      return done;
    },
  };
}
