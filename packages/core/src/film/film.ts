// The film: Claude makes the whole video the way it would if you simply asked it to, not by filling a storyboard.
//
// It reads the sources (and follows links for the real numbers and stories), decides ONE idea, writes the script as
// spoken lines, records the voice FIRST so the real word timings drive every beat, writes the whole film as one
// composition (one design, continuous motion, transitions that carry the eye), looks at its own rendered frames,
// fixes what is wrong, and only then says it is done. TrueCut supplies the tools and the guard rails: the sandbox,
// the voice, the music, the renderer, and a check that every number on screen comes from a source.
import fs from 'node:fs';
import Anthropic from '@anthropic-ai/sdk';
import { config, currentContext } from '@truecut/config';
import { getProject, updateProject, recordUsage } from '@truecut/db';
import { projectPath } from '@truecut/storage';
import { costOf } from '@truecut/shared/models';
import { numbersIn } from '@truecut/shared/facts';
import type { Project } from '@truecut/shared/types';
import { programText } from '@truecut/engine/program.js';
import { FONTS } from '@truecut/engine/styles.js';
import { assertBudget, explainClaudeError } from '../system/claude';
import { MissingKey, UserFacingError } from '../system/errors';
import { elevenFetch } from '../system/eleven';
import { synthLine, listVoices, spokenText, realWords } from '../audio/voice';
import { ffmpeg } from '../render/media';
import { launchBrowser } from '../render/browser';
import { staticServer } from '../render/render';
import { toComposition } from '@truecut/shared/compose';
import { corpus } from '../sources/corpus';
import { briefBlock } from '../director/brief';
import { brandBlock } from '../brand/language';
import { slog } from '../system/log';
import { filmAudio } from './audio';

type Log = (msg: string, pct?: number) => void;
const DIMS: Record<string, [number, number]> = { '4x5': [1080, 1350], '9x16': [1080, 1920], '1x1': [1080, 1080] };
export const filmEnabled = () => !!config.anthropicKey && process.env.TRUECUT_FILM !== '0';

// ───────────────────────── what Claude is told ─────────────────────────
const METHOD = `You are making a short marketing film for a company, the way a top motion designer, copywriter and editor would make it together: one idea, real proof, designed in the brand's own look, animated so every beat lands on the spoken word. You do the whole thing yourself with the tools, and you look at your own frames and fix them before you say it is done.

HOW YOU WORK (in this order)
1. Understand the company. Read the sources you are given. If the home page only hints at the proof (a report, a customer story, a product page), use read_page on those links to get the real numbers, names and quotes. A consultancy is not a product; a feature is not the company. Know what they are proud of and what makes them different.
2. Decide ONE idea: the single thing the viewer should feel and remember, and the proof that earns it. Write it down for yourself in one sentence before writing anything else.
3. Write the script as spoken lines, written for the ear: short, natural, one thought per line, usually 4-12 words. Total words about 1.9 x the target seconds. Numbers are written as digits in "text" and spelled out the way a person says them in "say" ("21%" → "twenty-one percent"). Then call record_voice. The voice timings it returns are the truth: everything is cut to them.
4. Design and write the film with write_film: ONE composition for the whole film (see THE COMPOSITION). Every scene is one picture that makes its line obvious with the sound off, drawn from this company's own world, not generic boxes and arrows. Scenes flow into each other (wipes, colour floods, elements that carry over), the brand's colours and type feel, the real logo.
5. Look. Call look with times that matter: the first frame, the moment each key word lands, the middle of every scene, EVERY transition (just before, during, just after), and the held last frame. Judge it like a strict creative director: is the idea obvious? Is anything clipped, overlapping, too small, off-centre, empty, or left over from the previous scene during a wipe? Does the motion land on the word? Fix with edit_film (small changes) or write_film (big ones), and look again at what you changed. Most first drafts need two or three rounds.
6. When it is genuinely good, call finish.

THE COMPOSITION (write_film)
- A document body: <style>, markup and <script>. It must define window.seek = function (t) { ... } that draws the WHOLE film at second t. It is a pure function of t: the same t always draws the same frame (you may keep caches, but nothing may depend on the order frames are drawn). setTimeout, setInterval, requestAnimationFrame and Date are disabled; Math.random is seeded. CSS animations are fine only if you also drive them from t; prefer computing every style from t in seek.
- window.TC gives you: W, H (the frame size: design for W x H, it may be 1080x1350, 1080x1920 or 1080x1080, so lay out from W and H), dur (the film length), lines [{text, start, end, words:[{w,s,e}]}] (each spoken line and every word's start/end in film seconds), words (all words), at("word") (the second a spoken word starts), assets {name: dataUrl}, ease.out/inOut/back/expo/elastic, lerp(a,b,x), clamp(x,a,b), mix(t,a,b) (0→1 progress of t across [a,b]), rng(seed).
- Pictures: only the project's own assets, by name: <img data-asset="logo"> or TC.assets.logo (draw into canvas with an Image whose src is the data URL). No other URL loads (there is no network). Never redraw, recolour or imitate the logo; if it is white, put it on a dark or brand-colour surface, if it is dark, on a light one.
- Fonts: only the families you list in "fonts" (from the list given), by name in CSS font-family. Use real weights (light display type looks premium; do not fake bold).
- Draw your own captions for the spoken lines (people watch muted): words appear as they are said, in the lower part of the frame, never covering the picture's key content, legible (about 40px at 1080 wide, high contrast with whatever is behind them). Leave them out where a big headline already says the same words.
- Keep everything inside the frame with at least 60px margins; text at least 30px; nothing important where the caption sits.
- Canvas, SVG and DOM are all fine. Keep it under about 60 KB. Hide a scene's elements completely when it is not on screen (display:none), and clear the previous scene's text BEFORE the next scene's wipe passes over it.
- Declare every word and number that appears on screen in "text" (that is how the fact check reads your film).

HONESTY (non-negotiable)
- Every number, name, quote and claim, on screen or spoken, comes from the sources or the pages you read. Never invent a figure, never derive one (100 - 21 = 79 is not a finding), never round up. If you have no strong number, use words.
- The film is about THIS company. A client's result is proof of the company's work ("Slalom helped Siemens…"), never the hook by itself and never said as the company's own.
- End on the company's own call to action (theirs, from the site or the brief, not a generic "Book a demo") with the real logo, and a small sources line naming where the numbers come from.`;

const TOOLS: any[] = [
  { name: 'read_page', description: 'Read a public web page (rendered, as text). Use it to follow links from the sources to the real proof: reports, customer stories, product pages. Returns up to ~12,000 characters.', input_schema: { type: 'object', required: ['url'], properties: { url: { type: 'string' } } } },
  { name: 'record_voice', description: 'Record the voice-over for the script, line by line, and return the real timings (start/end of each line and word, in film seconds). Call it again to change the script; the film should be (re)timed to what it returns.', input_schema: { type: 'object', required: ['lines'], properties: {
    lines: { type: 'array', items: { type: 'object', required: ['text'], properties: { text: { type: 'string', description: 'the line as written (captions show this)' }, say: { type: 'string', description: 'the line as it should be spoken, when it differs (numbers spelled out, a respelled name)' } } } },
    voice: { type: 'string', description: 'voice id from the list (defaults to the one cast for this project)' },
    gaps: { type: 'array', items: { type: 'number' }, description: 'seconds of silence BEFORE each line (the first one is the lead-in); default 0.35 each. Give a breath where the film turns.' },
    hold: { type: 'number', description: 'seconds the last frame holds after the last word (default 3)' } } } },
  { name: 'set_music', description: 'Generate the music bed under the voice (an instrumental loop). Describe the mood, instruments and tempo that suit this brand and idea. Optional; without it a neutral bed is used.', input_schema: { type: 'object', required: ['prompt'], properties: { prompt: { type: 'string' } } } },
  { name: 'write_film', description: 'Write (or rewrite) the whole film composition. See THE COMPOSITION.', eager_input_streaming: true, input_schema: { type: 'object', required: ['html', 'fonts', 'scenes', 'text'], properties: {
    html: { type: 'string', description: 'the document body: <style>, markup, <script> defining window.seek(t)' },
    fonts: { type: 'array', items: { type: 'string' }, description: 'font families used, from the list given' },
    scenes: { type: 'array', items: { type: 'object', required: ['name', 'start', 'end'], properties: { name: { type: 'string', description: 'two or three words, e.g. "The 21%"' }, start: { type: 'number' }, end: { type: 'number' } } }, description: 'the film\'s scenes in film seconds (for the editor\'s timeline)' },
    text: { type: 'array', items: { type: 'string' }, description: 'every word and number that appears on screen' } } } },
  { name: 'edit_film', description: 'Change part of the film: replace an exact, unique piece of the current composition with new code. Several edits at once are applied in order.', eager_input_streaming: true, input_schema: { type: 'object', required: ['edits'], properties: {
    edits: { type: 'array', items: { type: 'object', required: ['find', 'replace'], properties: { find: { type: 'string' }, replace: { type: 'string' } } } },
    text: { type: 'array', items: { type: 'string' }, description: 'the full on-screen text list, if it changed' },
    scenes: { type: 'array', items: { type: 'object', properties: { name: { type: 'string' }, start: { type: 'number' }, end: { type: 'number' } } }, description: 'the scene list, if it changed' } } } },
  { name: 'look', description: 'Render frames of the film exactly as the final video will show them, at the times you choose (up to 10), and see them. Also reports script errors.', input_schema: { type: 'object', required: ['times'], properties: { times: { type: 'array', items: { type: 'number' } }, format: { type: 'string', enum: ['4x5', '9x16', '1x1'], description: 'default: the film\'s main format' } } } },
  { name: 'finish', description: 'Say the film is done. It is checked (voice recorded, composition runs, every on-screen number traced to a source) and you are told what to fix if not.', input_schema: { type: 'object', required: ['summary'], properties: { summary: { type: 'string', description: 'for the customer: two or three short sentences (under 60 words), the idea and how the film tells it. No lists, no repeating the script.' } } } },
];

// ───────────────────────── the loop ─────────────────────────
type Run = { pid: string; log: Log; browser?: any; srv?: { base: string; close: () => void }; looks: number; finishTries: number; research: { url: string; text: string }[]; journal: { at: string; kind: string; text: string }[] };

const g = globalThis as any;
const clients: Map<string, Anthropic> = g.__tcFilmClaude || (g.__tcFilmClaude = new Map());
const client = (key: string) => { let c = clients.get(key); if (!c) { c = new Anthropic({ apiKey: key, maxRetries: 4, timeout: 15 * 60_000 }); clients.set(key, c); } return c; };

/** Make the film from scratch (instruction empty) or revise the current one with what the person asked. */
export async function makeFilm(pid: string, log: Log, opts: { instruction?: string } = {}) {
  const key = config.anthropicKey; if (!key) throw new MissingKey('anthropic', 'Making the film');
  const ctx = currentContext();
  const p0 = await getProject(pid);
  const run: Run = { pid, log, looks: 0, finishTries: 0, research: p0.film?.research || [], journal: [] };
  const voices = await listVoices().catch(() => []);
  const first = await intro(p0, voices, opts.instruction);
  const messages: any[] = [{ role: 'user', content: first }];
  const model = config.creativeModel;
  const t0 = Date.now(); let summary = '';
  try {
    for (let turn = 0; turn < 40; turn++) {
      if (Date.now() - t0 > 35 * 60_000) throw new UserFacingError('Making the film took too long. Say “try again” and I will pick it up.', 'film_timeout', true);
      await assertBudget(ctx?.workspaceId, config.anthropicKeySource);
      const t1 = Date.now();
      let msg: any;
      // a long streamed answer can drop (network, overload): try the same turn again before giving up
      for (let attempt = 0; ; attempt++) {
        try {
          msg = await client(key).messages.stream({
            model, max_tokens: 64000,
            system: [{ type: 'text', text: METHOD, cache_control: { type: 'ephemeral' } }],
            tools: TOOLS, output_config: { effort: (process.env.TRUECUT_FILM_EFFORT as any) || 'high' },
            messages,
          } as any).finalMessage();
          break;
        } catch (e: any) {
          const err = explainClaudeError(e);
          if (attempt < 3 && (err.retryable || /connection|network|overloaded|timed? ?out/i.test(String(e?.message || '')))) { slog('film', 'retry', { project: pid, attempt, error: String(e?.message || e).slice(0, 120) }); await new Promise((r) => setTimeout(r, 4000 * (attempt + 1))); continue; }
          throw err;
        }
      }
      const u: any = msg.usage || {}; const usage = { input: u.input_tokens || 0, output: u.output_tokens || 0, cacheWrite: u.cache_creation_input_tokens || 0, cacheRead: u.cache_read_input_tokens || 0 };
      void recordUsage({ workspaceId: ctx?.workspaceId, userId: ctx?.userId, projectId: ctx?.projectId, jobId: ctx?.jobId, provider: 'anthropic', model, operation: 'film', inputTokens: usage.input, outputTokens: usage.output, cacheWriteTokens: usage.cacheWrite, cacheReadTokens: usage.cacheRead, costUsd: costOf(model, usage), keySource: config.anthropicKeySource, ok: msg.stop_reason !== 'max_tokens', error: msg.stop_reason === 'max_tokens' ? 'truncated' : null, durationMs: Date.now() - t1 });
      messages.push({ role: 'assistant', content: msg.content });
      for (const b of msg.content) if (b.type === 'text' && b.text.trim()) { note(run, 'thought', b.text.trim()); log(firstSentence(b.text)); }
      const calls = msg.content.filter((b: any) => b.type === 'tool_use');
      if (!calls.length) {
        if (msg.stop_reason === 'max_tokens') { messages.push({ role: 'user', content: [{ type: 'text', text: 'You ran out of room in that answer. Continue, and keep each tool call smaller (edit_film for changes).' }] }); continue; }
        messages.push({ role: 'user', content: [{ type: 'text', text: 'Carry on with the tools; call finish when the film is done.' }] }); continue;
      }
      const results: any[] = []; let done = false;
      for (const c of calls) {
        let out: { content: any[]; isError?: boolean; finished?: string };
        try { out = await runTool(run, c.name, c.input || {}); }
        catch (e: any) { if (e instanceof MissingKey || e?.code === 'budget_exceeded') throw e; out = { content: [{ type: 'text', text: `Error: ${e?.message || e}` }], isError: true }; }
        results.push({ type: 'tool_result', tool_use_id: c.id, content: out.content, ...(out.isError ? { is_error: true } : {}) });
        if (out.finished != null) { done = true; summary = out.finished; }
      }
      messages.push({ role: 'user', content: results });
      pruneImages(messages);
      if (done) break;
    }
  } catch (e: any) {
    // the work so far is not thrown away: a film that was written, voiced and looked at is kept, and the person can ask for more
    const p = await getProject(pid);
    if (!(p.film?.html && p.film?.lines?.length && run.looks > 0) || e instanceof MissingKey || e?.code === 'budget_exceeded') throw e;
    slog('film', 'kept-after-error', { project: pid, error: String(e?.message || e).slice(0, 160) });
    summary = summary || p.film.summary || '';
  } finally {
    await run.browser?.close().catch(() => {}); run.srv?.close();
    await updateProject(pid, (pp) => { if (pp.film) { pp.film.research = run.research.slice(-12); pp.film.journal = [...(pp.film.journal || []), ...run.journal].slice(-80); } });
  }
  const p = await getProject(pid);
  if (!p.film?.html || !p.film?.lines?.length) throw new UserFacingError("I couldn't finish the film this time. Say “try again” and I'll have another go.", 'film_incomplete', true);
  log('Mixing the voice and the music');
  await filmAudio(pid);
  slog('film', 'done', { project: pid, ms: Date.now() - t0, looks: run.looks });
  return { summary: summary || p.film.summary || '' };
}

const firstSentence = (s: string) => { const x = s.replace(/\s+/g, ' ').trim(); const m = x.match(/^(.{20,160}?[.!?])(\s|$)/); return (m ? m[1] : x.slice(0, 140)).trim(); };
const note = (run: Run, kind: string, text: string) => run.journal.push({ at: new Date().toISOString(), kind, text: text.slice(0, 2000) });

/** Keep the last two looks' pictures; older ones are replaced by a line saying they were seen (they cost tokens on every turn). */
function pruneImages(messages: any[]) {
  const withImgs = messages.map((m, i) => ({ m, i })).filter(({ m }) => m.role === 'user' && Array.isArray(m.content) && m.content.some((b: any) => b.type === 'tool_result' && Array.isArray(b.content) && b.content.some((x: any) => x.type === 'image')));
  for (const { m } of withImgs.slice(0, -2)) for (const b of m.content) if (b.type === 'tool_result' && Array.isArray(b.content)) b.content = b.content.map((x: any) => (x.type === 'image' ? { type: 'text', text: '[a frame you already looked at]' } : x));
}

async function intro(p: Project, voices: any[], instruction?: string) {
  const i = p.intake; const ang = p.angles.find((a) => a.id === p.angleId);
  const [W, H] = DIMS[filmFormat(p)];
  const vis = p.visuals.filter((v) => v.use).map((v) => `- ${v.kind === 'logo' ? 'logo' : v.id}: ${v.kind}, ${v.w}x${v.h}${v.description ? ` · ${v.description}` : ''}`).join('\n');
  const cast = p.cast.members[0]?.voiceId || i.voiceId || config.defaultVoice;
  const say = Object.entries(i.pronounce || {}).map(([w, s]) => `${w} → ${s}`).join(', ');
  const parts: string[] = [];
  if (instruction && p.film?.html) {
    parts.push(`REVISION. The customer watched the film and asked: “${instruction}”.\nChange what they asked for and anything it touches; keep what works. If the script changes, record_voice again and retime. Look at what you changed (and the transitions around it) before you finish.`);
    parts.push(`THE CURRENT FILM (${W}x${H}, ${p.film.total}s)\nScript and timings:\n${(p.film.lines || []).map((l: any) => `${l.start.toFixed(2)}-${l.end.toFixed(2)} ${l.text}${l.say && l.say !== l.text ? ` (say: ${l.say})` : ''}`).join('\n')}\nScenes: ${(p.film.scenes || []).map((s: any) => `${s.name} ${s.start}-${s.end}`).join(' · ')}\nFonts: ${(p.film.fonts || []).join(', ')}\n\nComposition:\n${p.film.html}`);
  } else {
    parts.push(`Make the film.${ang ? `\n\nTHE ANGLE THE CUSTOMER CHOSE (build the idea on it): ${ang.title} — ${ang.hook}${ang.why ? ` (${ang.why})` : ''}` : ''}`);
  }
  parts.push(`${briefBlock(p).trim() ? briefBlock(p).trim() + '\n\n' : ''}THE BRIEF
Company: ${i.brandName || i.productName || p.name} · Product: ${i.productName || '—'}
What it is: ${i.oneLiner || '—'}
Audience: ${i.audience || '—'} · Goal: ${i.goal || '—'} · Call to action: ${i.cta && i.cta !== 'Book a demo' ? i.cta : '(use the company\'s own)'}${i.ctaUrl ? ' · ' + i.ctaUrl : ''}
Tone: ${i.tone || '—'} · Target length: about ${i.length}s · Frame: ${W}x${H} (${filmFormat(p)})
Must say: ${i.mustSay || '—'} · Must avoid: ${i.mustAvoid || '—'}${i.voiceNote ? `\nThe voice they asked for: ${i.voiceNote}` : ''}${say ? `\nPronounce: ${say} (use these respellings in "say")` : ''}
${p.questions.filter((q) => q.answer || q.suggested).map((q) => `Q: ${q.question}\nA: ${q.answer || q.suggested}`).join('\n')}`);
  parts.push(`THE BRAND'S OWN LOOK\n${brandBlock(p).trim() || '(read it from the sources: colours, type, mood)'}\nSite colours seen: ${[...new Set(p.sources.map((s: any) => s.meta?.brandColor).filter(Boolean))].join(', ') || '—'} · Site look: ${JSON.stringify(p.sources.find((s: any) => s.meta?.look)?.meta?.look || {})}`);
  parts.push(`ASSETS (use by name)\n${vis || '(none: set the company name in type, never draw a logo)'}`);
  parts.push(`FONTS AVAILABLE: ${Object.entries(FONTS).map(([f, d]: any) => `${f} (${d.files.map((x: any) => (x[2] ? `${x[0]}-${x[2]}` : x[0]) + (x[3] ? ' italic' : '')).join('/')})`).join(', ')}`);
  parts.push(`VOICES: ${voices.slice(0, 30).map((v: any) => `${v.id} ${v.name} (${Object.values(v.labels || {}).join(', ')})`).join('; ') || '(default)'}\nCast for this project: ${cast}`);
  if (!(instruction && p.film?.html)) parts.push(`SOURCES (already read)\n${corpus(p).slice(0, 60000)}`);
  const content: any[] = [{ type: 'text', text: parts.join('\n\n') }];
  // the logo and a couple of screens, so the look is read from the real thing
  for (const v of p.visuals.filter((x) => x.use && (x.kind === 'logo' || x.kind === 'screenshot')).slice(0, 3)) {
    try { const b = await ffmpeg(['-i', projectPath(p.id, v.file), '-vf', "scale='min(1000,iw)':-2", '-frames:v', '1', '-f', 'image2', '-c:v', 'mjpeg', '-q:v', '4', '-']); content.push({ type: 'text', text: `asset ${v.kind === 'logo' ? 'logo' : v.id}:` }, { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: b.toString('base64') } }); } catch { /* an unreadable picture is left out */ }
  }
  return content;
}

export const filmFormat = (p: Project) => (p.film?.format || (p.intake.formats || [])[0] || '4x5') as '4x5' | '9x16' | '1x1';

// ───────────────────────── the tools ─────────────────────────
async function runTool(run: Run, name: string, a: any): Promise<{ content: any[]; isError?: boolean; finished?: string }> {
  const text = (s: string, isError = false) => ({ content: [{ type: 'text', text: s }], isError });
  const pid = run.pid;
  if (name === 'read_page') {
    const url = String(a.url || '');
    if (!safeUrl(url)) return text('Only public http(s) pages can be read.', true);
    run.log(`Reading ${url.replace(/^https?:\/\/(www\.)?/, '').slice(0, 70)}`); note(run, 'read', url);
    const t = await readPage(run, url);
    run.research.push({ url, text: t.slice(0, 20000) });
    return text(t.slice(0, 12000) || '(the page had no readable text)');
  }
  if (name === 'record_voice') return recordVoice(run, a);
  if (name === 'set_music') {
    const prompt = String(a.prompt || '').slice(0, 400); run.log('Making the music bed'); note(run, 'music', prompt);
    const r = await elevenFetch('/sound-generation', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: prompt, duration_seconds: 22, prompt_influence: 0.5 }), operation: 'music', what: 'Making the music', units: 22, unitKind: 'seconds' });
    fs.mkdirSync(projectPath(pid, 'film'), { recursive: true });
    fs.writeFileSync(projectPath(pid, 'film/music.mp3'), Buffer.from(await r.arrayBuffer()));
    await updateProject(pid, (pp) => { pp.film = { ...(pp.film || {}), music: 'film/music.mp3', musicPrompt: prompt }; });
    return text('Music bed ready (it loops under the voice at a low level).');
  }
  if (name === 'write_film' || name === 'edit_film') {
    const p = await getProject(pid);
    let html = name === 'write_film' ? String(a.html || '') : String(p.film?.html || '');
    if (name === 'edit_film') {
      if (!html) return text('There is no film yet: use write_film.', true);
      for (const [k, e] of (a.edits || []).entries()) {
        const n = html.split(e.find).length - 1;
        if (n !== 1) return text(`Edit ${k + 1}: the text to find ${n ? `appears ${n} times` : 'is not in the film'}; nothing was changed. Use a longer, exact piece.`, true);
        html = html.replace(e.find, () => e.replace);
      }
    }
    if (!/window\.seek\s*=|function\s+seek\s*\(/.test(html)) return text('The composition must define window.seek = function (t) {…}.', true);
    if (html.length > 180000) return text(`The composition is ${Math.round(html.length / 1000)} KB; keep it under about 60 KB.`, true);
    const fonts = (a.fonts || p.film?.fonts || []).filter((f: string) => FONTS[f]);
    const logo = p.visuals.find((v) => v.use && v.kind === 'logo' && v.id === p.intake.logoVisual) || p.visuals.find((v) => v.use && v.kind === 'logo');
    const assets: Record<string, string> = Object.fromEntries(p.visuals.filter((v) => v.use).map((v) => [v.id, v.id]));
    if (logo) assets.logo = logo.id;
    await updateProject(pid, (pp) => { pp.film = { ...(pp.film || {}), html, fonts, assets, format: filmFormat(pp), scenes: a.scenes || pp.film?.scenes || [], text: a.text || pp.film?.text || [], version: (pp.film?.version || 0) + 1 }; pp.audioHash = undefined; });
    run.log(name === 'write_film' ? 'Writing the film' : 'Revising the film'); note(run, name, `${Math.round(html.length / 1000)} KB${a.scenes ? ` · ${a.scenes.map((s: any) => s.name).join(' / ')}` : ''}`);
    return text(`Saved (${Math.round(html.length / 1000)} KB). Now look at it.`);
  }
  if (name === 'look') return look(run, (a.times || []).map(Number).filter((x: number) => Number.isFinite(x) && x >= 0).slice(0, 10), a.format);
  if (name === 'finish') {
    const p = await getProject(pid); const probs: string[] = [];
    if (!p.film?.lines?.length) probs.push('No voice recorded: call record_voice.');
    if (!p.film?.html) probs.push('No film written: call write_film.');
    if (!run.looks) probs.push('You have not looked at the film yet: call look (first frame, every transition, the last frame).');
    const bad = p.film?.html ? untraced(p, run) : [];
    // the whole film, every half second: a frame with nothing on it but the caption is a hole between scenes
    if (p.film?.html && run.finishTries < 3) { const holes = await emptyMoments(run).catch(() => []); if (holes.length) probs.push(`These moments are empty (nothing but the background${'/'}caption on screen): ${holes.map((x) => x.toFixed(1) + 's').join(', ')}. Bring the next scene in earlier or hold the previous one, then look at those moments.`); }
    if (bad.length) probs.push(`These numbers are on screen or spoken but are not in any source you were given or read: ${bad.join(', ')}. Use a real figure from the sources (read_page the page that has it) or say it in words.`);
    if (probs.length && run.finishTries++ < 3) return text(`Not done yet:\n- ${probs.join('\n- ')}`, true);
    await updateProject(pid, (pp) => { if (pp.film) pp.film.summary = String(a.summary || ''); });
    note(run, 'finish', String(a.summary || ''));
    return { ...text('Done. The customer sees the film now.'), finished: String(a.summary || '') };
  }
  return text(`Unknown tool ${name}.`, true);
}

/** Public http(s) only: a page in the film's research must never reach the worker's own network. */
export function safeUrl(u: string) {
  try {
    const x = new URL(u); if (!/^https?:$/.test(x.protocol)) return false;
    const h = x.hostname.toLowerCase();
    if (h === 'localhost' || h.endsWith('.local') || h.endsWith('.internal') || h.endsWith('.railway.internal') || /^\[?(::1|fc|fd|fe80)/.test(h)) return false;
    if (/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.test(h)) { const [a, b] = h.split('.').map(Number); if (a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127)) return false; }
    return true;
  } catch { return false; }
}

async function browser(run: Run) { if (!run.browser) run.browser = await launchBrowser(); return run.browser; }

async function readPage(run: Run, url: string) {
  const b = await browser(run); const ctx = await b.newContext({ viewport: { width: 1280, height: 900 }, userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128 Safari/537.36 TrueCut/1.0' });
  const page = await ctx.newPage();
  // the page may only load from the public web
  await page.route('**/*', (r: any) => (safeUrl(r.request().url()) || r.request().url().startsWith('data:') ? r.continue() : r.abort()));
  try {
    try { await page.goto(url, { waitUntil: 'networkidle', timeout: 30000 }); } catch { await page.goto(url, { waitUntil: 'load', timeout: 30000 }); }
    await page.waitForTimeout(800);
    return await page.evaluate(() => {
      const main = document.querySelector('main, article') || document.body;
      const links = [...document.querySelectorAll('a[href]')].map((a: any) => ({ t: (a.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 60), h: a.href })).filter((l) => l.t && /^https?:/.test(l.h) && l.h.startsWith(location.origin)).slice(0, 60);
      return `TITLE: ${document.title}\n\n${((main as HTMLElement).innerText || '').replace(/\n{3,}/g, '\n\n').slice(0, 14000)}\n\nLINKS ON THIS PAGE:\n${[...new Map(links.map((l) => [l.h, l])).values()].map((l) => `${l.t} → ${l.h}`).join('\n')}`;
    });
  } finally { await ctx.close().catch(() => {}); }
}

/** Record the film's script again with the same cut (after a pronunciation fix). The film reads its timings from TC, so it follows the new voice. */
export async function revoiceFilm(pid: string, log: Log) {
  const p = await getProject(pid); const f = p.film || {};
  if (!f.lines?.length) return;
  await recordVoice({ pid, log, looks: 0, finishTries: 0, research: [], journal: [] }, { lines: f.lines.map((l: any) => ({ text: l.text, say: l.say })), voice: f.voice, gaps: f.gaps, hold: f.hold });
  await filmAudio(pid);
}

async function recordVoice(run: Run, a: any) {
  const pid = run.pid; const p = await getProject(pid);
  const lines = (a.lines || []).map((l: any) => ({ text: String(l.text || '').trim(), say: l.say ? String(l.say).trim() : undefined })).filter((l: any) => l.text);
  if (!lines.length) return { content: [{ type: 'text', text: 'No lines.' }], isError: true };
  const voice = String(a.voice || '') || p.cast.members[0]?.voiceId || p.intake.voiceId || config.defaultVoice;
  const pron = p.intake.pronounce; const spoken = (l: any) => spokenText(l.say || l.text, pron);
  run.log(`Recording the voice (${lines.length} lines)`); note(run, 'voice', lines.map((l: any) => l.text).join(' / '));
  const out: any[] = []; let t = 0;
  for (const [k, l] of lines.entries()) {
    const r = await synthLine(pid, spoken(l), voice, { energy: 'balanced', prev: lines[k - 1] ? spoken(lines[k - 1]) : undefined, next: lines[k + 1] ? spoken(lines[k + 1]) : undefined });
    t += Number(a.gaps?.[k] ?? (k === 0 ? 0.4 : 0.35));
    const ws = realWords(r.words, pron);
    const shown = l.text.split(/\s+/); const words = ws.length === shown.length ? ws.map((w: any, j: number) => ({ ...w, w: shown[j] })) : ws;
    const end = words.length ? words[words.length - 1].e : r.duration;
    out.push({ text: l.text, say: l.say, start: +t.toFixed(3), end: +(t + end).toFixed(3), file: r.file, words: words.map((w: any) => ({ w: w.w, s: +(t + w.s).toFixed(3), e: +(t + w.e).toFixed(3) })) });
    t += end;
  }
  const total = +(t + Number(a.hold ?? 3)).toFixed(2);
  await updateProject(pid, (pp) => { pp.film = { ...(pp.film || {}), lines: out, total, voice, gaps: lines.map((_: any, k: number) => Number(a.gaps?.[k] ?? (k === 0 ? 0.4 : 0.35))), hold: Number(a.hold ?? 3), format: filmFormat(pp) }; pp.audioHash = undefined; });
  const words = out.reduce((n, l) => n + l.text.split(/\s+/).length, 0);
  return { content: [{ type: 'text', text: `Recorded. Film length ${total}s (${words} words; target ${p.intake.length}s).\n${out.map((l, k) => `${k + 1}. ${l.start.toFixed(2)}–${l.end.toFixed(2)}  ${l.text}\n   ${l.words.map((w: any) => `${w.w}@${w.s.toFixed(2)}`).join(' ')}`).join('\n')}` }] };
}

/** Frames of the film, rendered by the real player in the real sandbox, at the times asked for. */
async function look(run: Run, times: number[], fmt?: string) {
  const pid = run.pid; const p = await getProject(pid);
  if (!p.film?.html) return { content: [{ type: 'text', text: 'There is no film yet: write_film first.' }], isError: true };
  if (!times.length) times = [0.2, p.film.total / 2, p.film.total - 0.2];
  const format = (fmt && DIMS[fmt] ? fmt : filmFormat(p)) as keyof typeof DIMS; const [W, H] = DIMS[format];
  run.looks++; run.log(`Looking at ${times.length} frames`); note(run, 'look', times.map((x) => x.toFixed(1)).join(', '));
  if (!run.srv) run.srv = await staticServer(pid);
  const b = await browser(run);
  const page = await b.newPage({ viewport: { width: W, height: H } });
  const errors: string[] = [];
  page.on('pageerror', (e: any) => errors.push(String(e.message || e)));
  try {
    await page.addInitScript((c: any) => { (window as any).__COMP__ = c; }, toComposition(p));
    await page.goto(`${run.srv.base}/engine/player.html?render=1&format=${format}&assetBase=/p/`);
    await page.waitForFunction(() => (window as any).ready, null, { timeout: 60000 });
    await page.evaluate(() => (window as any).ready);
    const content: any[] = [];
    for (const x of times) {
      await page.evaluate((t: number) => (window as any).render(t), Math.min(x, p.film.total));
      const raw = await page.screenshot({ type: 'jpeg', quality: 85 });
      const small = await ffmpeg(['-i', '-', '-vf', 'scale=540:-2', '-f', 'image2', '-c:v', 'mjpeg', '-q:v', '4', '-'], raw);
      const line = (p.film.lines || []).find((l: any) => x >= l.start - 0.05 && x <= l.end + 0.3);
      content.push({ type: 'text', text: `t=${x.toFixed(2)}s${line ? ` · voice: “${line.text}”` : ''}` }, { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: small.toString('base64') } });
    }
    const progErr = await page.evaluate(() => (window as any).__programErrors || []).catch(() => []);
    const all = [...new Set([...errors, ...progErr])];
    content.push({ type: 'text', text: `${format} ${W}x${H}, shown at half size.${all.length ? `\nSCRIPT ERRORS: ${all.slice(0, 6).join(' | ')}` : ' No script errors.'}` });
    return { content };
  } finally { await page.close().catch(() => {}); }
}

/** Times (every 0.5s) where the frame above the caption band is one flat colour: a hole between scenes. */
async function emptyMoments(run: Run) {
  const p = await getProject(run.pid); const total = Number(p.film?.total) || 0; if (!total) return [];
  const format = filmFormat(p); const [W, H] = DIMS[format];
  if (!run.srv) run.srv = await staticServer(run.pid);
  const b = await browser(run); const page = await b.newPage({ viewport: { width: W, height: H } });
  try {
    await page.addInitScript((c: any) => { (window as any).__COMP__ = c; }, toComposition(p));
    await page.goto(`${run.srv.base}/engine/player.html?render=1&format=${format}&assetBase=/p/`);
    await page.waitForFunction(() => (window as any).ready, null, { timeout: 60000 }); await page.evaluate(() => (window as any).ready);
    const holes: number[] = [];
    for (let t = 0.5; t < total - 0.25; t += 0.5) {
      await page.evaluate((x: number) => (window as any).render(x), t);
      const shot = await page.screenshot({ type: 'jpeg', quality: 70, clip: { x: 0, y: 0, width: W, height: Math.round(H * 0.78) } });
      const px = await ffmpeg(['-i', '-', '-vf', 'scale=48:48,format=gray', '-f', 'rawvideo', '-'], shot);
      let m = 0; for (const v of px) m += v; m /= px.length; let sd = 0; for (const v of px) sd += (v - m) ** 2; sd = Math.sqrt(sd / px.length);
      if (sd < 3) holes.push(t);
    }
    return holes;
  } finally { await page.close().catch(() => {}); }
}

/** Numbers in the film (spoken, declared on screen, or written in its prose strings) that are in no source, the brief or a page Claude read. */
export function untraced(p: Project, run?: { research: { text: string }[] }) {
  const f = p.film || {};
  const pool = [corpus(p), ...(run?.research || f.research || []).map((r: any) => r.text), p.intake.request || '', p.intake.mustSay || '', p.intake.cta || '', ...p.questions.map((q) => q.answer || '')].join('\n');
  const ok = new Set<string>(); for (const n of numbersIn(pool)) { ok.add(n); ok.add(n.replace(/[%kmbx]$/, '')); }
  // prose strings in the script: quoted text with letters and a space ("30,000 developers"), not CSS or coordinates
  const prose = [...String(f.html || '').matchAll(/(['"`])((?:(?!\1).){3,160}?)\1/g)].map((m) => m[2]).filter((s) => /[a-z]{3,}\s/i.test(s) && !/px|rgba?\(|#[0-9a-f]{3,6}\b|deg|cubic|ms\b|translate|scale\(/i.test(s));
  const said = [...(f.lines || []).map((l: any) => l.text), ...(f.text || []), programText(f.html || ''), ...prose];
  const bad = new Set<string>();
  for (const s of said) for (const n of numbersIn(s)) { const bare = n.replace(/[%kmbx]$/, ''); if (ok.has(n) || ok.has(bare) || /^(0?\d|1\d|20\d\d)$/.test(bare)) continue; bad.add(n); }
  return [...bad];
}
