// Scene programs, written the way Claude writes an animated artifact: Nick decides ONE visual idea for the whole film
// (art direction), then writes each scene as a small web program (see engine/program.js), then LOOKS at it rendered in
// the real player, scores it, and fixes what a critic would send back. Nothing here picks a template.
//   1. artDirect(): one motion concept for the film: its visual world, motifs, motion personality, a picture per scene.
//   2. authorScene(): the scene's program, drafted with the concept, the brand language, the project's own assets and
//      the exact line being spoken.
//   3. the look-and-fix loop: render the real scene (4:5 over time, plus the 9:16 end frame), score it on a rubric that
//      asks whether it could only be THIS company's, repair what's flagged, keep the better version.
import { wrongProduct, logoTone, toneNote } from './pictures';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { ROOT, config } from '@truecut/config';
import { getProject, updateProject } from '@truecut/db';
import { projectPath } from '@truecut/storage';
import { toComposition, layoutOf } from '@truecut/shared/compose';
import { checkScenes } from '@truecut/shared/facts';
import type { Project, Scene } from '@truecut/shared/types';
import { sanitizeProgram, programText, programSafe } from '@truecut/engine/program.js';
import { launchBrowser } from '../render/browser';
import { callTool, type Effort } from '../system/claude';
import { slog, timed } from '../system/log';
import { brandBlock, brandImages } from '../brand/language';
import { briefBlock } from '../director/brief';
import { DESIGN_CRAFT } from './craft';

type Log = (msg: string, pct?: number) => void;

/** How hard the model thinks for each kind of call here. `medium` (Opus 5.5's own default, set explicitly): measured on the same six scenes, `high` scored +0.3 on average (6.25 to 6.52, within the critic's noise) for 2.6x the time and no visible step in the films; `xhigh` was unusable at the old token budget. TRUECUT_EFFORT overrides all of them; TRUECUT_EFFORT_DRAFT / _REVIEW / _DIRECT override one. */
const EFFORTS: Effort[] = ['low', 'medium', 'high', 'xhigh', 'max'];
export const effortFor = (kind: 'draft' | 'review' | 'direct'): Effort => {
  const v = (process.env[`TRUECUT_EFFORT_${kind.toUpperCase()}`] || process.env.TRUECUT_EFFORT || '') as Effort;
  return EFFORTS.includes(v) ? v : 'medium';
};
/** Thinking counts against max_tokens, so a draft at a higher effort needs far more room than the code alone: at `xhigh` and a 14,000 budget every draft ran out of tokens (190s each, no answer). */
const draftTokens = () => (['high', 'xhigh', 'max'].includes(effortFor('draft')) ? 40000 : 14000);

/** Programs are on whenever there is an AI key, unless TRUECUT_PROGRAMS=0 (the old template-and-freehand path). */
export const programsEnabled = () => !!config.anthropicKey && process.env.TRUECUT_PROGRAMS !== '0';
export const MAX_PROGRAMS = 6;

const exemplar = () => { try { return fs.readFileSync(path.join(ROOT, 'packages', 'core', 'src', 'design', 'exemplar-program.html'), 'utf8'); } catch { return ''; } };

// ───────────────────────── the contract and the craft ─────────────────────────
export const PROGRAM_GUIDE = `
HOW A SCENE PROGRAM WORKS
You write the scene as a web page fragment: <style>, markup (svg, divs, canvas) and a <script> that defines window.seek = function (t, dur) { … }.
The player calls seek(t, dur) for every frame with the scene-local time in seconds (dur is the scene length). seek must draw exactly that moment and nothing else: it is a pure function of t. That is what makes every render identical.
- Time is disabled: setTimeout, setInterval, requestAnimationFrame, Date.now and performance.now do nothing or are frozen. Math.random is seeded, so it is repeatable, but prefer TC.rng(seed).
- CSS @keyframes and element.animate() need no code: they are sought to t for you (give them animation-fill-mode: both). For anything computed (a canvas, path morphs, physics-looking motion, counters, particles, camera moves) draw it inside seek.
- window.TC gives you: W, H (the frame, normally 1080 × 1350, but it can be 1920 tall: lay out from TC.W/TC.H/TC.CC, never hard-code), dur, CC (vertical centre), safe {top,bottom,left,right} (keep important things inside: the HUD sits above and the captions below), words [{w,s,e}] (when each word of the spoken line is said, in scene seconds), at(wordOrIndex) → seconds the word starts (use it to land a beat ON the word), ease.out/in/inOut/expo/back/elastic/linear, clamp(x,a,b), lerp(a,b,x), mix(t,a,b) → 0..1 progress of t between a and b, rng(seed) → seeded random function, img(name) → a decoded <img> of one of YOUR ASSETS (draw it into canvas or set it as src).
- Colour and type come from CSS variables: var(--a) accent, var(--a2), var(--cr) ink, var(--mu) muted, var(--bg), var(--bg2), var(--card), var(--ln) line, var(--fd) display font, var(--fb) body font, var(--fm) mono. In canvas read them with getComputedStyle(document.body).getPropertyValue('--a'). Do not hard-code hex colours unless the BRAND LANGUAGE gives a specific one you need beyond the theme.
- No network, no external files, no libraries: everything is drawn by your code. The sandbox blocks fetch, imports, frames, storage and eval.
- The scene background is transparent and the film's own background shows through; paint your own background only if the idea needs it.
- Captions are burned in at the bottom by the player. Do not draw the spoken line again as a big caption; draw the IDEA of it.

CRAFT FOR PROGRAMS (in addition to the craft guide)
- Draw the PICTURE the art direction gives you, specific to this company, built from its own world, objects and assets. A grey rounded box with a label is not a picture. A diagram of generic boxes and arrows is the failure to avoid.
- One focal point, a clear start state and a held end state: everything lands by about 70% of dur, then holds still and legible (a scene that ends mostly empty or mid-movement is broken). The first frame must not be blank: something is already on screen at t=0.
- Land key beats ON the spoken words with TC.at('word'). Build in the order the line is said.
- Type: display headline 100-140px, supporting text 36px or more, nothing under 30px. Check that text fits: measure it (canvas measureText) or keep lines short; never let text run off the frame or under the safe area.
- Use the project's real assets (logo, screenshots, people, product shots) when they carry the idea: crop them, mask them, frame them, move a camera across them. Never invent a UI, a logo, a person or a number: text and numbers on screen come from the approved facts only, and every word you draw must also be listed in the "text" field you return.
- Motion has a personality (from the art direction), one signature easing for most things, layered motion (primary, secondary, ambient), anticipation and settle on important moves. Never linear for spatial motion. Hold, then release.
- Do not put a wordmark, title or logo inside a dark window, terminal or app-frame box unless the art direction calls for one: it reads as a placeholder. Identity (a name, a logo, a face) is shown by itself, large, in the brand's own type and colours.
- Pictures: show one of YOUR ASSETS with <img data-asset="logo" style="width:200px"> (the name from the assets list), or draw it into a canvas with TC.img('logo'). NEVER an https URL or a file path in src: the sandbox blocks it and the frame shows a broken-image icon.
- NO INVENTED DATA, including in mock UI. Do not write any identifier, ticket or issue ID, order number, username, person or company name, date, price, count or percentage that is not in the approved facts. A mock row or card uses words from the facts or the product's own vocabulary, and bars, dots and lines stand in for everything else. Do not write numbers into a mock UI at all unless a fact gives them. An invented "ABC-1234" costs the film a rewrite.
- Composition is MEASURED from your rendered held frame and a scene that fails is sent back. The player re-centres your group vertically by the measured amount, so do not fuss over exact y positions; what you must get right is SIZE, FILL and weight in all three thirds: build ONE group centred on TC.CC (within about 160px) that fills at least 60% of the safe height and most of the safe width, with content in all three thirds of the safe area. A scene pinned to the top-left or the top half is a failure. Give things real size: cards 600px+ wide and 200px+ tall, hero type 100px+, icons 40px+. Spend the height: stack the idea vertically (a headline, then the picture, then its payoff) instead of one thin row.
- Icons: an inline <svg> in a row needs width and height attributes (the player gives one a default if you forget, but set them) and sits beside its label with gap, never absolute inside a tag. A top-level <svg> (a direct child of the page) fills the frame.
- Performance: seek runs once per frame at 30fps for up to ~7s: keep it light (no per-frame allocation storms; under ~2,000 canvas draw calls per frame).
`;

// ───────────────────────── 1. art direction ─────────────────────────
export type MotionConcept = {
  concept: string; world: string; motifs: string[]; motion: { personality: string; easing: string; pace: string };
  type: string; colour: string; avoid: string[]; scenes: { id: string; picture: string; asset?: string; handoff?: string }[];
};

const CONCEPT_TOOL = {
  name: 'record_motion_concept', description: 'The one visual idea for the whole film, and the picture for each scene.',
  input_schema: { type: 'object', required: ['concept', 'world', 'motifs', 'motion', 'type', 'colour', 'avoid', 'scenes'], properties: {
    concept: { type: 'string', description: 'THE visual idea of the whole film in 2 sentences: a metaphor, a world, a recurring device, specific to THIS company. Someone should be able to name the film from it. Not a style label ("clean, modern").' },
    world: { type: 'string', description: 'the visual world drawn from the company itself: its materials, objects, tools, settings, vocabulary, what its customers see and touch. ≤240 chars.' },
    motifs: { type: 'array', items: { type: 'string' }, description: '3-5 recurring shapes or devices that make the film feel designed as one piece (e.g. "a thread that stitches scene to scene", "soft rounded tiles that stack like crates").' },
    motion: { type: 'object', required: ['personality', 'easing', 'pace'], properties: { personality: { type: 'string', description: 'playful | premium | corporate | energetic | calm | mechanical | handmade … with one line on what it means here' }, easing: { type: 'string', description: 'the one signature easing, e.g. "cubic-bezier(.2,.8,.2,1) with a 6% overshoot"' }, pace: { type: 'string' } } },
    type: { type: 'string', description: 'how type behaves in this film: scale, weight, case, how it enters (e.g. "huge sentence-case serif that is set word by word; numerals count up in the accent").' },
    colour: { type: 'string', description: 'how the palette is used: what the accent is reserved for, what is ink, what is ground.' },
    avoid: { type: 'array', items: { type: 'string' }, description: '2-4 things that would make this look generic or off-brand' },
    scenes: { type: 'array', description: 'one entry per scene that is a program, in order', items: { type: 'object', required: ['id', 'picture'], properties: {
      id: { type: 'string', description: 'the scene id' },
      picture: { type: 'string', description: 'what is drawn and how it moves, with the sound off, in 2-3 concrete sentences: objects, layout, the beat on each spoken word, and the end state that holds.' },
      asset: { type: 'string', description: 'the visual id (from the list) this picture should use, if it carries the idea' },
      handoff: { type: 'string', description: 'how this scene visually passes to the next (a shape that continues, a colour that carries over)' } } } },
  } },
};

/** A scene that is drawn by a program: a program scene, or a reveal / end card (they keep their role in the film but are drawn too). */
const drawn = (s: Scene) => s.type === 'program' || s.type === 'reveal' || s.type === 'end';
const needsDrawing = (s: Scene) => drawn(s) && !s.props?.html;

async function artDirect(pid: string, log: Log): Promise<MotionConcept> {
  const p = await getProject(pid);
  const scenes = p.scenes.filter(drawn);
  const lines = p.scenes.map((s, i) => `${i + 1}. [${s.id}] ${s.type === 'program' ? 'PROGRAM' : drawn(s) ? s.type.toUpperCase() + ' (a fixed role in the film, and you direct its drawing)' : s.type} — says: "${s.vo?.text || ''}" — idea: ${s.props?.idea || s.notes || ''}`).join('\n');
  const vis = p.visuals.filter((v) => v.use).map((v) => `${v.id} · ${v.kind} · ${v.description || v.origin}`).join('\n');
  const facts = p.facts.filter((f) => f.approved && f.status !== 'rejected').slice(0, 25).map((f) => `- ${f.statement}`).join('\n');
  log('Art direction: finding the one visual idea for the whole film…', 87);
  const out = await timed('program', 'artdirect', { project: pid }, async () => callTool<MotionConcept>({
    model: config.creativeModel, maxTokens: 5000, operation: 'art_direction', what: 'Art-directing the film', effort: effortFor('direct'),
    system: `You are the art director of a motion-graphics studio. Before any scene is drawn you decide what the whole film LOOKS and FEELS like, so it is one authored piece and could belong to no other company. You look at the company's own site, logo and screenshots (below), its brand language and its story, and you find the visual idea, the world it lives in and the devices that recur. You write for a motion designer who will draw each scene as code.\n${DESIGN_CRAFT}\nBe specific and opinionated. Reject the defaults: dark grid + orange accent, generic dashboards, boxes and arrows, stock gradients. Use the brand language below as the ground truth for palette, type, shapes and mood.${brandBlock(p)}`,
    tool: CONCEPT_TOOL,
    content: [...(await brandImages(p, 4)), { type: 'text', text: `${briefBlock(p).trim() ? briefBlock(p).trim() + '\n\n' : ''}Company: ${p.intake.brandName || p.name} — ${p.intake.productName} — ${p.intake.oneLiner}\nAudience: ${p.intake.audience}\nTone: ${p.intake.tone}\nTarget length: ${p.intake.length}s\n\nSTORYBOARD (scenes marked PROGRAM are the ones you will direct)\n${lines}\n\nAPPROVED FACTS\n${facts}\n\nVISUALS (ids you may assign to a scene)\n${vis || '—'}\n\nWrite the motion concept now. Include an entry in "scenes" for each of these scene ids: ${scenes.map((s) => s.id).join(', ')}.` }],
  }));
  const concept: MotionConcept = { ...out, motifs: out.motifs || [], avoid: out.avoid || [], scenes: out.scenes || [] };
  await updateProject(pid, (pp) => { (pp as any).motionConcept = concept; });
  return concept;
}

// ───────────────────────── 2. author one scene ─────────────────────────
const PROGRAM_TOOL = {
  name: 'record_program', description: 'The scene as a web program.',
  input_schema: { type: 'object', required: ['plan', 'html', 'text'], properties: {
    plan: { type: 'string', description: 'FIRST think it through: the picture, the layout on the frame (where the focal point sits relative to TC.safe), the timeline in seconds with the beat on each spoken word, the end state that holds. 6-10 lines.' },
    html: { type: 'string', description: 'the program: <style>, markup, and a <script> defining window.seek(t, dur). No external references.' },
    text: { type: 'array', items: { type: 'string' }, description: 'EVERY word and number a viewer can read in the scene, one string per piece of text, exactly as drawn (for the fact check). [] if there is no text.' },
  } },
};

type Stills = { four: Buffer[]; tall: Buffer | null; errors: string[]; dur: number; note: string; issues: string[]; compo: Record<string, Compo | null> };

/** A tiny server for the real player: the engine at /, the project's own files at /assets/. */
function serve(projectDir: string) {
  const root = path.join(ROOT, 'packages', 'engine', 'src'); const MIME: Record<string, string> = { '.js': 'text/javascript', '.html': 'text/html', '.woff2': 'font/woff2', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.svg': 'image/svg+xml' };
  const srv = http.createServer((req, res) => {
    const u = decodeURIComponent((req.url || '').split('?')[0]);
    const [base, rel] = u.startsWith('/assets/') ? [projectDir, u.slice(8)] : [root, u.replace(/^\/+/, '')];
    const f = path.resolve(base, rel);
    if (!f.startsWith(base) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { 'content-type': MIME[path.extname(f).toLowerCase()] || 'application/octet-stream' }); fs.createReadStream(f).pipe(res);
  });
  return new Promise<{ base: string; close: () => void }>((r) => srv.listen(0, '127.0.0.1', () => r({ base: `http://127.0.0.1:${(srv.address() as any).port}`, close: () => srv.close() })));
}

/** How long the scene will really run, from the engine's own layout rules (the same ones the final film uses), so what the author is told and what is rendered cannot disagree. */
const sceneLen = (p: Project, scene: Scene): number => { try { return layoutOf(toComposition({ ...p, scenes: [{ ...scene, duration: undefined, vo: scene.vo ? { text: scene.vo.text } : undefined }] } as Project) as any).scenes[0].dur; } catch { return 4; } };

/** At most this many browser pages open at once across everything a run draws: six scenes with three candidates each would otherwise open dozens of Chromium pages at the same moment on a worker with a few GB. */
class Slots { private busy = 0; private q: (() => void)[] = []; constructor(private n: number) {}
  async run<T>(fn: () => Promise<T>): Promise<T> { if (this.busy >= this.n) await new Promise<void>((r) => this.q.push(r)); this.busy++; try { return await fn(); } finally { this.busy--; this.q.shift()?.(); } } }
const pageSlots = new Slots(Math.max(1, Number(process.env.TRUECUT_PROGRAM_PAGES) || 6));

/** One engine server and one Chromium shared by every scene in a run (launching a browser per review was seconds each). */
type Rig = { base: string; browser: Awaited<ReturnType<typeof launchBrowser>>; close: () => Promise<void> };
async function openRig(pid: string): Promise<Rig> {
  const srv = await serve(projectPath(pid, '')); const browser = await launchBrowser();
  return { base: srv.base, browser, close: async () => { await browser.close().catch(() => {}); srv.close(); } };
}

// ───────────────────────── measuring the composition ─────────────────────────
/** Where the drawing's own pixels are, measured from a render: the frame with the drawing minus the same frame with an empty program.
 *  Two things are measured. VISIBLE: anything that differs at all (a faint card edge counts). STRONG: content that actually carries the eye
 *  (bright type, solid shapes); the box, the centre and the balance are taken from it, weighted by how strong each pixel is. */
export type Compo = { bbox: [number, number, number, number]; sbox: [number, number, number, number]; fillW: number; fillH: number; offset: number; bands: [number, number, number]; coverage: number; fullBleed: boolean; blank: boolean; mid: number };
// the same numbers the player gives a program as TC.safe: one definition, in the engine
const SAFE = { '4x5': { ...programSafe(1080, 1350), W: 1080, H: 1350 }, '9x16': { ...programSafe(1080, 1920), W: 1080, H: 1920 } } as const;
type Fmt = keyof typeof SAFE;
const EMPTY_PROGRAM = '<div></div><script>window.seek=function(){}</script>';

async function measure(rig: Rig, drawn: Buffer, empty: Buffer, fmt: Fmt): Promise<Compo> {
  const safe = SAFE[fmt]; const page = await pageSlots.run(() => rig.browser.newPage());
  try {
    await page.goto('about:blank');
    // the worker runs this file through tsx/esbuild, which wraps named functions in a __name helper that does not exist inside the page they are sent to
    await page.evaluate('window.__name = (f) => f');
    const r = await page.evaluate(async ({ a, b, W, H, safe, vis, strong }) => {
      const K = 4, w = Math.round(W / K), h = Math.round(H / K);
      const px = async (u: string) => { const bm = await createImageBitmap(await (await fetch(u)).blob()); const c = new OffscreenCanvas(w, h); const g = c.getContext('2d', { willReadFrequently: true })!; g.drawImage(bm, 0, 0, w, h); return g.getImageData(0, 0, w, h).data; };
      const A = await px(a), B = await px(b);
      const rv = new Uint16Array(h), cv = new Uint16Array(w), rs = new Uint16Array(h), cs = new Uint16Array(w), rw = new Float64Array(h);
      let nv = 0, ns = 0, sw = 0, swy = 0;
      for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
        const i = (y * w + x) * 4; const d = Math.abs(A[i] - B[i]) + Math.abs(A[i + 1] - B[i + 1]) + Math.abs(A[i + 2] - B[i + 2]);
        if (d > vis) { rv[y]++; cv[x]++; nv++; }
        if (d > strong) { rs[y]++; cs[x]++; ns++; const wt = Math.min(d, 450) / 450; rw[y] += wt; sw += wt; swy += wt * y; }
      }
      const box = (rows: Uint16Array, cols: Uint16Array) => { let x0 = w, x1 = -1, y0 = h, y1 = -1; for (let y = 0; y < h; y++) if (rows[y] > 2) { y0 = Math.min(y0, y); y1 = Math.max(y1, y); } for (let x = 0; x < w; x++) if (cols[x] > 2) { x0 = Math.min(x0, x); x1 = Math.max(x1, x); } return [x0, x1, y0, y1]; };
      const s0 = Math.round(safe.top / K), s1 = Math.round(safe.bottom / K), third = (s1 - s0) / 3; const bands = [0, 0, 0]; let inSafe = 0;
      for (let y = s0; y < s1; y++) { bands[Math.min(2, Math.floor((y - s0) / third))] += rw[y]; inSafe += rw[y]; }
      return { K, w, h, nv, ns, vb: box(rv, cv), sb: box(rs, cs), bands, inSafe, cy: sw ? (swy / sw) * K : 0 };
    }, { a: 'data:image/png;base64,' + drawn.toString('base64'), b: 'data:image/png;base64,' + empty.toString('base64'), W: safe.W, H: safe.H, safe, vis: 40, strong: 150 });
    const scale = (b: number[]): [number, number, number, number] => (b[1] < 0 || b[3] < 0 ? [0, 0, 0, 0] : [b[0] * r.K, b[2] * r.K, (b[1] + 1) * r.K, (b[3] + 1) * r.K]);
    const bbox = scale(r.vb), sbox = scale(r.sb); const blank = r.vb[1] < 0 && r.sb[1] < 0;
    const sh = safe.bottom - safe.top, sw = safe.right - safe.left, mid = (safe.top + safe.bottom) / 2; const tot = Math.max(1e-6, r.inSafe);
    const hasStrong = r.sb[1] >= 0; const strongCoverage = r.ns / (r.w * r.h);
    return { bbox, sbox, fillW: hasStrong ? (sbox[2] - sbox[0]) / sw : 0, fillH: hasStrong ? (sbox[3] - sbox[1]) / sh : 0, offset: hasStrong ? r.cy - mid : 0,
      bands: [r.bands[0] / tot, r.bands[1] / tot, r.bands[2] / tot], coverage: r.nv / (r.w * r.h), fullBleed: strongCoverage > 0.5, blank, mid };
  } finally { await page.close().catch(() => {}); }
}

const pc = (x: number) => `${Math.round(x * 100)}%`;
const compoNote = (m: Compo | null, fmt: Fmt) => !m ? '' : m.blank ? `${fmt}: the drawing adds nothing visible to the frame.` : m.fullBleed ? `${fmt}: the drawing covers the whole frame (full-bleed).`
  : `${fmt}: the strong content (type, solid shapes) spans x ${m.sbox[0]}-${m.sbox[2]}, y ${m.sbox[1]}-${m.sbox[3]} (${m.sbox[2] - m.sbox[0]}×${m.sbox[3] - m.sbox[1]}px): ${pc(m.fillW)} of the safe width and ${pc(m.fillH)} of the safe height. Its visual weight centres ${Math.abs(Math.round(m.offset))}px ${m.offset < 0 ? 'above' : 'below'} the middle of the safe area (y=${m.mid}). Share of the visual weight in the top / middle / bottom third: ${pc(m.bands[0])} / ${pc(m.bands[1])} / ${pc(m.bands[2])}. Everything visible, faint parts included, spans y ${m.bbox[1]}-${m.bbox[3]}.`;

/** What a person would call "too small", "off-centre" or "lopsided", as thresholds on the weighted measurement (the primary 4:5 frame only). */
const compoIssues = (m: Compo | null, fmt: Fmt): string[] => {
  if (!m || m.blank || m.fullBleed) return [];
  const sh = SAFE[fmt].bottom - SAFE[fmt].top; const out: string[] = []; const off = Math.round(m.offset);
  if (m.fillH < 0.42 && m.fillW < 0.7) out.push(`COMPOSITION: the strong content is only ${m.sbox[2] - m.sbox[0]}×${m.sbox[3] - m.sbox[1]}px, ${pc(m.fillH)} of the safe height. Scale the whole group up (cards 600px+ wide, type 100px+, icons and shapes bigger) so it fills at least 60% of the safe height, and centre it on y=${m.mid}.`);
  if (Math.abs(off) > 0.12 * sh) out.push(`COMPOSITION: the visual weight centres ${Math.abs(off)}px ${off < 0 ? 'above' : 'below'} the middle of the safe area (y=${m.mid}); the ${off < 0 ? 'lower' : 'upper'} part carries little (top / middle / bottom third: ${pc(m.bands[0])} / ${pc(m.bands[1])} / ${pc(m.bands[2])}). Move the group so it centres on TC.CC and give the ${off < 0 ? 'lower' : 'upper'} third real content (the payoff, a second element, a larger picture), not faint decoration.`);
  else if (!out.length && Math.min(m.bands[0], m.bands[2]) < 0.07 && m.fillH < 0.8) out.push(`COMPOSITION: the ${m.bands[0] < m.bands[2] ? 'top' : 'bottom'} third of the safe area carries only ${pc(Math.min(m.bands[0], m.bands[2]))} of the visual weight. Spread or scale the composition so it uses the whole frame.`);
  return out;
};

/** Render the scene alone, in the real player: four moments in 4:5 and the held end frame in 9:16 (for the critic), plus the measured composition of the held frame. */
async function stillsOf(rig: Rig, p: Project, scene: Scene, html: string): Promise<Stills> {
  const errors: string[] = [];
  const role = scene.type === 'reveal' || scene.type === 'end' ? scene.type : 'program';
  const mk = (h: string): any => toComposition({ ...p, scenes: [{ ...scene, type: role, props: { ...scene.props, html: h }, vo: { text: scene.vo?.text || '' } as any, duration: undefined }] } as Project);
  const drawn = mk(html), empty = mk(EMPTY_PROGRAM);
  const shoot = (comp: any, format: Fmt, times: number[], png: number | null) => pageSlots.run(async () => {
    const page = await rig.browser.newPage({ viewport: { width: SAFE[format].W, height: SAFE[format].H } });
    page.on('pageerror', (e) => errors.push(String(e.message)));
    page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text().slice(0, 200)); });
    try {
      await page.addInitScript((c) => { (window as any).__COMP__ = c; }, comp);
      await page.goto(`${rig.base}/player.html?render=1&format=${format}&assetBase=/assets/`);
      await page.waitForFunction(() => (window as any).ready, null, { timeout: 15000 });
      await page.evaluate(() => (window as any).ready);
      const total = await page.evaluate(() => (window as any).DUR as number);
      const at = (f: number) => Math.min(total - 0.05, f * total);
      const out: Buffer[] = [];
      for (const f of times) { await page.evaluate((t) => (window as any).render(t), at(f)); out.push(await page.screenshot({ type: 'jpeg', quality: 82 })); }
      let held: Buffer | null = null;
      if (png != null) { await page.evaluate((t) => (window as any).render(t), at(png)); held = await page.screenshot({ type: 'png' }); }
      errors.push(...(await page.evaluate(() => (window as any).__programErrors || [])));
      return { out, held, total };
    } finally { await page.close().catch(() => {}); }
  });
  const HELD = 0.9; // the held end state, before any exit
  const [a, e45, b, e916] = await Promise.all([
    shoot(drawn, '4x5', [0.04, 0.32, 0.62, 0.97], HELD), shoot(empty, '4x5', [], HELD),
    shoot(drawn, '9x16', [0.97], HELD).catch(() => null), shoot(empty, '9x16', [], HELD).catch(() => null),
  ]);
  const failed = (fmt: string) => (e: any) => { slog('program', 'measure.failed', { id: scene.id, fmt, error: e?.message || String(e) }); return null; };
  if (!a.held || !e45.held) slog('program', 'measure.skipped', { id: scene.id, drawn: !!a.held, empty: !!e45.held });
  const c45 = a.held && e45.held ? await measure(rig, a.held, e45.held, '4x5').catch(failed('4x5')) : null;
  const c916 = b?.held && e916?.held ? await measure(rig, b.held, e916.held, '9x16').catch(failed('9x16')) : null;
  return { four: a.out, tall: b?.out[0] || null, errors: [...new Set(errors)].slice(0, 5), dur: a.total,
    note: [compoNote(c45, '4x5'), compoNote(c916, '9x16')].filter(Boolean).join('\n'), issues: compoIssues(c45, '4x5'), compo: { '4x5': c45, '9x16': c916 } };
}

/** Stills of a scene, re-centred: the first render is measured, and if the drawing's visual weight sits off the middle of the safe area the scene is moved
 *  by exactly that much (a model cannot place pixels from "148px above", so this is done by the player, not asked of the author) and rendered again,
 *  so the critic and the measurement see the corrected frame. The move never takes anything visible out of the safe area (the caption zone below it). */
async function framed(rig: Rig, p: Project, scene: Scene, html: string): Promise<Stills & { shift: Record<string, number> }> {
  const first = await stillsOf(rig, p, scene, html);
  const shift: Record<string, number> = {};
  for (const fmt of ['4x5', '9x16'] as Fmt[]) {
    const m = first.compo[fmt]; if (!m || m.blank || m.fullBleed) continue;
    const want = -Math.round(m.offset); if (Math.abs(want) < 40) continue;
    const lo = SAFE[fmt].top - m.bbox[1], hi = SAFE[fmt].bottom - m.bbox[3]; // everything visible stays clear of the HUD and the captions, faint parts included
    const v = Math.max(Math.min(lo, hi), Math.min(Math.max(lo, hi), want));
    if (Math.abs(v) >= 24) shift[fmt] = v;
  }
  if (!Object.keys(shift).length) return { ...first, shift };
  const second = await stillsOf(rig, p, { ...scene, props: { ...scene.props, shift } }, html);
  return { ...second, shift };
}


/** What the fact guard would say about this drawing, before a person or the critic sees it: invented ids, names and numbers cost a rewrite pass later, so they are repaired together with the design problems. */
const guardIssues = (p: Project, scene: Scene, html: string, text: string[]): string[] => {
  try { return checkScenes({ ...p, scenes: [{ ...scene, props: { ...scene.props, html, text } }] } as Project).filter((i) => i.level === 'error').map((i) => i.message); } catch { return []; }
};

const RUBRIC = ['focus', 'legibility', 'motion', 'story', 'brand', 'craft'] as const;
const REVIEW_TOOL = {
  name: 'record_program_review', description: 'Score the scene from its rendered frames, list problems, and give the repaired program.',
  input_schema: { type: 'object', required: ['scores', 'problems'], properties: {
    scores: { type: 'object', required: [...RUBRIC], properties: Object.fromEntries(RUBRIC.map((k) => [k, { type: 'number', description: {
      focus: 'one clear focal point and hierarchy at every frame, composed as one group centred on the frame and filling it; 5 or less if the content is pinned to a corner or a third or more of the frame is empty', legibility: 'type size and contrast; nothing clipped, overlapping, off-frame or under the caption/HUD zones; the final frame is readable',
      motion: 'builds in the order spoken, beats land on the words, lands by ~70% and then holds; not empty at the start or end', story: 'the final frame shows the idea of the spoken line with the sound off',
      brand: 'could ONLY be this company: its own world, assets, palette and type, following the art direction; 5 or less if the same frames would work for any other company or look like generic boxes/arrows/dashboards',
      craft: 'polish: spacing, alignment, easing, layering, shadows, detail; looks hand-authored, not auto-generated' }[k] as string }])) },
    problems: { type: 'array', items: { type: 'string' }, description: 'concrete problems seen in the frames (and in the runtime errors), each with the fix' },
    plan: { type: 'string', description: 'when repairing: what you will change and why, 3-6 lines' },
    html: { type: 'string', description: 'when asked to repair: the complete repaired program (same rules as the original)' },
    text: { type: 'array', items: { type: 'string' }, description: 'when repairing: every word and number the repaired scene draws' },
  } },
};
const total = (sc: any) => RUBRIC.reduce((a, k) => a + Math.max(1, Math.min(10, Number(sc?.[k]) || 1)), 0) / RUBRIC.length;
const SHIP = 8; // what the critic means by "I would ship it"
const STOP = 7;  // a scene at or above this stops being reworked (every extra round is minutes)

type Ctx = { p: Project; scene: Scene; concept: MotionConcept; entry?: MotionConcept['scenes'][number]; prev?: Scene; next?: Scene; assets: { name: string; id: string; desc: string; file: string }[]; extra?: string };

const isRole = (s: Scene) => s.type === 'reveal' || s.type === 'end';
/** The exact strings a reveal or end card must show (they are the brand's own words, not for rewriting). */
const requiredText = (s: Scene) => (s.type === 'reveal' ? [s.props?.title, s.props?.subtitle] : s.type === 'end' ? [s.props?.wordmark, s.props?.tagline, s.props?.cta, s.props?.url, s.props?.byline] : []).map((x) => String(x || '').trim()).filter(Boolean);
const roleBrief = (s: Scene) => s.type === 'reveal'
  ? `ROLE: THE REVEAL. This is the moment the product is introduced; the music drops at the very start of this scene and the film has been building to it. Open on the hit (something lands in the first 0.3s), then resolve into a confident hold. Show the product's identity with its real logo or a real image from YOUR ASSETS (you may crop and mask a region of a screenshot, for example a person's face from a hero shot, using its focus box if given) in a shape that fits the art direction; never a placeholder letter in a circle. Words you must draw exactly: ${requiredText(s).map((t) => `"${t}"`).join(' · ') || '—'}.${(s.props?.orbit || []).length ? ` Short phrases about what it does, which you may use as a secondary layer: ${(s.props.orbit as string[]).join(' · ')}.` : ''}`
  : s.type === 'end' ? `ROLE: THE END CARD. The last scene: a closing sting plays as it starts and the logo sound lands about 1.5s in. It must feel like the film's signature, hold perfectly still and legible for its last second, and carry the call to action. Use the real logo from YOUR ASSETS if there is one. Words you must draw exactly: ${requiredText(s).map((t) => `"${t}"`).join(' · ') || '—'} (the button text and the url are not to be reworded).`
  : '';
const sceneBrief = (c: Ctx) => {
  const e = c.entry;
  return `THE FILM (art direction, follow it)\nConcept: ${c.concept.concept}\nWorld: ${c.concept.world}\nMotifs: ${c.concept.motifs.join('; ')}\nMotion: ${c.concept.motion.personality} · easing ${c.concept.motion.easing} · ${c.concept.motion.pace}\nType: ${c.concept.type}\nColour: ${c.concept.colour}\nAvoid: ${c.concept.avoid.join('; ')}\n\nTHIS SCENE (${c.scene.id})\n${isRole(c.scene) ? roleBrief(c.scene) + '\n' : ''}Spoken line: "${c.scene.vo?.text || ''}"\nThe picture to draw: ${e?.picture || c.scene.props?.idea || c.scene.notes || '(find it)'}\n${e?.handoff ? `Hands off to the next scene: ${e.handoff}\n` : ''}Before it: ${c.prev ? `"${c.prev.vo?.text || ''}"` : '— (this opens the film)'} · After it: ${c.next ? `"${c.next.vo?.text || ''}"` : '— (this closes the film)'}\nScene length: about ${sceneLen(c.p, c.scene).toFixed(1)}s (use TC.dur).\nAPPROVED FACTS you may show (numbers and claims only from here):\n${c.p.facts.filter((f) => f.approved && f.status !== 'rejected').slice(0, 20).map((f) => `- ${f.statement}`).join('\n') || '—'}\nYOUR ASSETS (TC.img('name') / TC.assets.name):\n${c.assets.length ? c.assets.map((a) => `- ${a.name}: ${a.desc}`).join('\n') : '— none: draw everything'}${c.extra ? `\n\n${c.extra}` : ''}`;
};

async function draft(c: Ctx): Promise<{ html: string; text: string[] }> {
  const out = await callTool<any>({
    model: config.creativeModel, maxTokens: draftTokens(), operation: 'program_author', what: 'Drawing a scene', effort: effortFor('draft'),
    system: `You are a senior motion designer who writes scenes as code. Your work is specific, hand-authored and unmistakably this company's, never a template.\n${DESIGN_CRAFT}\n${PROGRAM_GUIDE}${brandBlock(c.p)}\n\nA WORKED PROGRAM (study the craft: canvas drawing from time, timing on a spoken word, easing, held end state. Do NOT copy its subject or look)\n${exemplar()}`,
    tool: PROGRAM_TOOL, content: [{ type: 'text', text: sceneBrief(c) + '\n\nWrite the program now via record_program.' }],
  });
  return { html: sanitizeProgram(String(out.html || '')), text: Array.isArray(out.text) ? out.text.map(String) : [] };
}

async function review(c: Ctx, html: string, st: Stills, repair: boolean, must: string[] = []) {
  const blank = st.four.length < 4 || st.four.every((b) => b.length < 2500);
  if (blank) return { score: 0, problems: ['the scene did not render anything' + (st.errors.length ? `: ${st.errors.join(' | ')}` : '')], html: undefined as string | undefined, text: [] as string[], scores: {} as any };
  const content: any[] = [{ type: 'text', text: `${sceneBrief(c)}\n\nFRAMES of the scene rendered in the real player, at 4%, 32%, 62% and 97% of its length in 4:5 (the last is the held end frame)${st.tall ? ', then the held end frame in 9:16 (taller; the layout must still work)' : ''}:` }];
  for (const b of [...st.four, ...(st.tall ? [st.tall] : [])]) content.push({ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: b.toString('base64') } });
  content.push({ type: 'text', text: `${st.errors.length ? `RUNTIME ERRORS: ${st.errors.join(' | ')}\n\n` : ''}${st.note ? `MEASURED from the rendered held frame (pixels of the drawing itself; the safe area is where nothing is hidden by the HUD or captions):\n${st.note}\n\n` : ''}${must.length ? `MUST FIX (a scene with these is sent back, and a fact-guard failure rejects the film; draw no invented ids, names, numbers or dates, list every drawn word in "text"): ${must.join(' | ')}\n\n` : ''}Its program:\n${html}\n\n${repair ? `Score it strictly, then repair EVERY problem and return the complete repaired program (and its "text") in html. You may redraw it entirely if the picture is weak, but keep the spoken line's meaning and the art direction. A repaired version must beat ${SHIP}.` : 'Score it strictly. Do not return html.'}` });
  const out = await callTool<any>({
    model: config.creativeModel, maxTokens: repair ? draftTokens() : 3000, operation: 'program_review', what: 'Reviewing a scene', effort: effortFor('review'),
    system: `You are a strict senior motion-design critic looking at frames of a scene that was written as code. Judge only what you see. ${SHIP} means you would ship it; most first drafts are 5-7. Penalise generic work hard: grey boxes and arrows, a dashboard that any company could have, text that is small, clipped, overlapping or under the caption area, an empty first or last frame, motion that is not tied to the spoken words.\n${DESIGN_CRAFT}\n${PROGRAM_GUIDE}${brandBlock(c.p)}`,
    tool: REVIEW_TOOL, content,
  });
  return { score: total(out?.scores), problems: (out?.problems || []) as string[], html: typeof out?.html === 'string' && out.html.length > 40 ? sanitizeProgram(out.html) : undefined, text: Array.isArray(out?.text) ? out.text.map(String) : [], scores: out?.scores || {} };
}

// ───────────────────────── candidates ─────────────────────────
/** How many independent drafts the scenes that matter most get (the hook, the reveal and the end card). 1 turns candidates off. */
export const CANDIDATES = Math.max(1, Math.min(4, Number(process.env.TRUECUT_CANDIDATES ?? 3) || 1));
/** Each candidate is written under a different creative direction, so the choice is between genuinely different ideas, not three rewrites of one. */
export const LENSES = [
  'DIRECTION FOR THIS DRAFT, metaphor-led: express the idea as ONE concrete visual metaphor from this company\'s own world (an object, a place, a transformation), not a UI and not a diagram. It must be obvious within two seconds with the sound off.',
  'DIRECTION FOR THIS DRAFT, product-led: build it from the real product (its real screens, logo, people and vocabulary from YOUR ASSETS) shown large and cinematic: crop, zoom, mask and move a camera across it. The real thing is the hero.',
  'DIRECTION FOR THIS DRAFT, type-led: the words are the hero. One bold typographic device (type set on the spoken words, a phrase or number that transforms) plus a single graphic element, at maximum scale with minimum clutter.',
  'DIRECTION FOR THIS DRAFT, motion-led: one continuous camera move or transformation carries the whole scene (a zoom through, a morph, a build-up that resolves), with the fewest possible elements.',
];

type Cand = { html: string; text: string[]; score: number; clean: boolean; shift: Record<string, number> };
/** Which of two versions is better: one the fact guard accepts beats one it rejects, whatever the critic thinks of the pictures; then the higher score. */
export const better = (a: Pick<Cand, 'score' | 'clean'>, b: Pick<Cand, 'score' | 'clean'> | null) => !b || (a.clean && !b.clean) || (a.clean === b.clean && a.score > b.score);

/** The scenes that get candidates: the hook (the first drawn program scene), the reveal and the end card. */
export const isKeyScene = (p: Project, s: Scene) => s.type === 'reveal' || s.type === 'end' || p.scenes.find((x) => x.type === 'program')?.id === s.id;

/** Draft a scene, look at it rendered, repair it once, check the repair, keep the best. With n > 1 it first writes n drafts under different directions,
 *  scores them all (score only: cheap), and continues with the best one. Returns null when nothing usable could be made.
 *  Cost per scene: n drafts + n score-only reviews, then review+repair of the winner and a score-only check of the repair. */
async function authorScene(c: Ctx, rig: Rig, log: Log, n = 1): Promise<{ html: string; text: string[]; score: number; shift: Record<string, number> } | null> {
  const t0 = Date.now();
  let best: Cand | null = null;
  const consider = (cand: Cand) => { if (better(cand, best)) best = cand; };
  const look = async (d: { html: string; text: string[] }, round: string) => {
    const facts = guardIssues(c.p, c.scene, d.html, d.text).map((m) => `FACT GUARD: ${m}`);
    const st = await timed('program', 'stills', { id: c.scene.id, round }, () => framed(rig, c.p, c.scene, d.html));
    return { facts, st, must: [...facts, ...st.issues] };
  };
  // a badly composed scene counts a point less when versions are compared
  const candOf = (d: { html: string; text: string[] }, l: { facts: string[]; st: Stills & { shift: Record<string, number> } }, score: number): Cand => ({ html: d.html, text: d.text, score: score - (l.st.issues.length ? 1 : 0), clean: l.facts.length === 0, shift: l.st.shift });

  let cur: { html: string; text: string[] } | null = null; let first: Awaited<ReturnType<typeof look>> | null = null;
  if (n > 1) {
    const drafts = (await Promise.all(LENSES.slice(0, n).map((lens, i) => timed('program', 'draft', { id: c.scene.id, lens: i }, () => draft({ ...c, extra: [c.extra, lens].filter(Boolean).join('\n\n') })).catch((e: any) => { slog('program', 'draft.failed', { id: c.scene.id, lens: i, error: e?.message || String(e) }); return null; })))).filter((d): d is { html: string; text: string[] } => !!d && !!d.html);
    if (!drafts.length) return null;
    const scored = (await Promise.all(drafts.map(async (d, i) => {
      try { const l = await look(d, `cand${i}`); const rv = await timed('program', 'review', { id: c.scene.id, round: `cand${i}` }, () => review(c, d.html, l.st, false, l.must)); return { d, l, rv, cand: candOf(d, l, rv.score) }; } catch (e: any) { slog('program', 'candidate.failed', { id: c.scene.id, error: e?.message || String(e) }); return null; }
    }))).filter((x): x is NonNullable<typeof x> => !!x);
    if (!scored.length) return null;
    scored.sort((a, b) => (better(a.cand, b.cand) ? -1 : 1));
    slog('program', 'candidates', { id: c.scene.id, scores: scored.map((x) => +x.rv.score.toFixed(1)), picked: LENSES.findIndex((_, i) => drafts[i] === scored[0].d), ms: Date.now() - t0 });
    log(`Chose the best of ${scored.length} drafts (${scored.map((x) => x.rv.score.toFixed(1)).join(' / ')})`);
    cur = scored[0].d; first = scored[0].l; consider(scored[0].cand);
    if (scored[0].rv.score >= STOP && first.must.length === 0) return { html: cur.html, text: cur.text, score: scored[0].cand.score, shift: scored[0].cand.shift };
  } else {
    cur = await timed('program', 'draft', { id: c.scene.id }, () => draft(c));
    if (!cur.html) return null;
  }

  // review the version we are continuing with (and ask for a repair), then check the repair with a score-only review
  const l = first || await look(cur!, 'first');
  const rv = await timed('program', 'review', { id: c.scene.id, round: 'first' }, () => review(c, cur!.html, l.st, true, l.must));
  consider(candOf(cur!, l, rv.score));
  slog('program', 'scored', { id: c.scene.id, round: 'first', score: +rv.score.toFixed(1), guard: l.facts.length, compo: l.st.issues.length, shift: l.st.shift, measured: l.st.note.split('\n')[0], scores: rv.scores, problems: rv.problems.slice(0, 4), ms: Date.now() - t0 });
  if (!((rv.score >= STOP && l.must.length === 0) || !rv.html)) {
    log(`Redrawing a scene after review (${rv.score.toFixed(1)}${l.must.length ? ', measured' : ''}): ${[...l.must, ...rv.problems].slice(0, 2).join('; ')}`);
    const fixed = { html: rv.html!, text: rv.text.length ? rv.text : cur!.text };
    const l2 = await look(fixed, 'repair');
    const rv2 = await timed('program', 'review', { id: c.scene.id, round: 'repair' }, () => review(c, fixed.html, l2.st, false, l2.must));
    consider(candOf(fixed, l2, rv2.score));
    slog('program', 'scored', { id: c.scene.id, round: 'repair', score: +rv2.score.toFixed(1), guard: l2.facts.length, compo: l2.st.issues.length, shift: l2.st.shift, measured: l2.st.note.split('\n')[0], ms: Date.now() - t0 });
  }
  const b = best as Cand | null;
  return b && b.score > -1 ? { html: b.html, text: b.text, score: b.score, shift: b.shift } : null;
}

/** Give every program scene its drawing: art-direct the film once, then author the scenes (a few at a time). */
/** A program scene with no drawing would render blank. Whatever went wrong while drawing (no browser, an API error, a crash), it carries its line as a headline instead. */
export async function settlePrograms(pid: string) {
  await updateProject(pid, (pp) => { for (const s of pp.scenes) if (s.type === 'program' && !s.props?.html) { s.type = 'headline'; s.props = { lines: lineBreak(s.vo?.text || '') }; } });
}

export async function authorPrograms(pid: string, log: Log, only?: string[], instruction = '') {
  try { await authorProgramsInner(pid, log, only, instruction); } finally { await settlePrograms(pid).catch(() => {}); }
}

async function authorProgramsInner(pid: string, log: Log, only?: string[], instruction = '') {
  let p = await getProject(pid);
  let todo = p.scenes.filter((s) => (only ? only.includes(s.id) && drawn(s) : needsDrawing(s)));
  if (!todo.length) return;
  const progs = todo.filter((s) => s.type === 'program');
  if (progs.length > MAX_PROGRAMS) { // beyond the cap, a template scene carries the line (the cap keeps a film's time bounded)
    const drop = new Set(progs.slice(MAX_PROGRAMS).map((s) => s.id)); todo = todo.filter((s) => !drop.has(s.id));
    await updateProject(pid, (pp) => { for (const s of pp.scenes) if (drop.has(s.id)) { s.type = 'headline'; s.props = { lines: lineBreak(s.vo?.text || '') }; } });
    p = await getProject(pid);
  }
  let concept = (p as any).motionConcept as MotionConcept | undefined;
  if (!concept || !only) { try { concept = await artDirect(pid, log); } catch (e: any) { log('Art direction failed, drawing scenes without it: ' + e.message); concept = concept || { concept: p.brief?.concept || '', world: '', motifs: [], motion: { personality: 'premium', easing: 'cubic-bezier(.2,.8,.2,1)', pace: 'measured' }, type: '', colour: '', avoid: [], scenes: [] }; } }
  p = await getProject(pid);
  const tones = new Map<string, string>(); for (const v of p.visuals.filter((x) => x.kind === 'logo' && x.use)) tones.set(v.id, toneNote(await logoTone(projectPath(pid, v.file))));
  const assetsFor = (s: Scene, entry?: MotionConcept['scenes'][number]) => {
    // a reveal or end card also gets the best real pictures to work from: the logo, a person, and the leading screenshots (a hero shot often holds the product's face or mark, to crop)
    const pics = isRole(s) ? p.visuals.filter((v) => v.use && !wrongProduct(v.description) && (v.kind === 'screenshot' || v.kind === 'image')).slice(0, 2).map((v) => v.id) : [];
    const ids = [...new Set([entry?.asset, ...Object.values((s.props?.assets as Record<string, string>) || {}), p.intake.logoVisual, p.intake.avatarVisual, ...pics].filter(Boolean) as string[])];
    return ids.map((id) => p.visuals.find((v) => v.id === id)).filter((v) => v && !wrongProduct(v.description)).slice(0, 4).map((v: any) => ({ name: v.kind === 'logo' ? 'logo' : v.kind === 'avatar' ? 'person' : `shot_${v.id}`, id: v.id, desc: `${v.kind}, ${v.w}×${v.h}${v.description ? ', ' + v.description : ''}${tones.get(v.id) || ''}`, file: v.file }));
  };
  const queue = [...todo]; let done = 0;
  const rig = await openRig(pid);
  const worker = async () => {
    for (let s = queue.shift(); s; s = queue.shift()) {
      const i = p.scenes.findIndex((x) => x.id === s.id);
      const entry = concept!.scenes.find((x) => x.id === s.id);
      const assets = assetsFor(s, entry);
      log(`Drawing scene ${i + 1}: “${(s.vo?.text || '').slice(0, 48)}”`, 88 + (8 * done) / todo.length);
      let got: Awaited<ReturnType<typeof authorScene>> = null;
      try { got = await authorScene({ p, scene: s, concept: concept!, entry, prev: p.scenes[i - 1], next: p.scenes[i + 1], assets, extra: instruction ? `THE PERSON ASKS: ${instruction}\nTheir current program (change what they ask, keep what works, and keep it a complete program):\n${String(s.props?.html || '').slice(0, 30000)}` : '' }, rig, log, !instruction && isKeyScene(p, s) ? CANDIDATES : 1 /* a requested change is one targeted redraw, not a contest */); } catch (e: any) { slog('program', 'author.failed', { id: s.id, error: e?.message || String(e) }); log('A scene could not be drawn: ' + (e?.message || e)); }
      done++;
      await updateProject(pid, (pp) => {
        const sc = pp.scenes.find((x) => x.id === s.id); if (!sc) return;
        if (got) { sc.props = { ...sc.props, html: got.html, text: got.text, shift: got.shift, assets: Object.fromEntries(assets.map((a) => [a.name, a.id])) }; sc.notes = `${sc.notes ? sc.notes + ' · ' : ''}critic ${got.score.toFixed(1)}/10`; } // the score is not a prop: the fact guard reads every number in props
        else if (!sc.props?.html && sc.type === 'program') { sc.type = 'headline'; sc.props = { lines: lineBreak(sc.vo?.text || '') }; } // a reveal or end card that could not be drawn keeps its template drawing
      });
    }
  };
  try { await Promise.all(Array.from({ length: Math.min(MAX_PROGRAMS, queue.length) }, worker)); } finally { await rig.close(); }
}

const lineBreak = (t: string) => { const w = t.trim().split(/\s+/).filter(Boolean); const out: string[] = []; let cur = ''; for (const x of w) { if ((cur + ' ' + x).trim().length > 20 && cur) { out.push(cur); cur = x; } else cur = (cur + ' ' + x).trim(); } if (cur) out.push(cur); return out.slice(0, 3); };

/** Re-measure the drawings already on a project and set their vertical shift (no model call): after a change to the measurement, or to re-fit a scene that was edited. */
export async function recenterPrograms(pid: string, log: Log = () => {}) {
  const p = await getProject(pid); const targets = p.scenes.filter((s) => s.props?.html && drawn(s));
  if (!targets.length) return;
  const rig = await openRig(pid);
  try {
    for (const s of targets) {
      const r = await framed(rig, p, { ...s, props: { ...s.props, shift: undefined } }, String(s.props.html));
      await updateProject(pid, (pp) => { const sc = pp.scenes.find((x) => x.id === s.id); if (sc) sc.props = { ...sc.props, shift: r.shift }; });
      log(`Re-centred “${(s.vo?.text || '').slice(0, 40)}”: ${JSON.stringify(r.shift)}`);
    }
  } finally { await rig.close(); }
}

export { programText, openRig, stillsOf, framed };
