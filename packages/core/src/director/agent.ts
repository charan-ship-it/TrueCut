// Nick — the conversational director. Every user turn (typed text, dropped sources, or a click on a
// card) runs as one background job that advances the project and posts messages + rich cards to the
// project's chat. Claude interprets free-form messages; a rule-based interpreter keeps it usable without a key.
import '../system/context';
import { attachToProject, suggestForProject, saveSourceVisuals } from '../library/library';
import { loadBrandFonts } from '../film/fonts';
import { projectMeta } from '@truecut/db';
import fs from 'node:fs';
import path from 'node:path';
import { config, ROOT } from '@truecut/config';
import { getProject, getJob, newId, updateProject } from '@truecut/db';
import { projectPath } from '@truecut/storage';
import { addSource, ingestPath, ingestText, ingestUrl, ingestStoredUpload, pathsAllowed, PATHS_OFF } from '../sources/ingest';
import { analyze, storyboard, reviseScene, callTool } from '../ads/ai';
import { voiceAll } from '../audio/voice';
import { directorTurn, filmEnabled, revoiceFilm } from '../film/film';
import { buildAudio } from '../audio/soundtrack';
import { renderProject } from '../render/render';
import { castVoices } from '../ads/cast';
import { TALK_LAYOUTS, LAYOUT_INFO } from '@truecut/engine/talk.js';
import { TALK_TEMPLATES, templateById, templateFrom } from '../talk/templates';
import { ingestMedia, isMedia, planTalk, buildProxies, buildProxiesFresh, renderTalk, reviseBeat } from '../talk/talk';
import { ffmpeg } from '../render/media';
import { checkScenes } from '@truecut/shared/facts';
import { defineHandler, enqueue, isBusy, type Log } from '@truecut/queue';
import { DIRECTIONS, CAPTIONS, CAPTION_STYLES } from '@truecut/engine/styles.js';
import { deriveBrandLanguage, dropBrandLook, applyBrandLanguage, useSavedBrand, savedBrand } from '../brand/language';
import { UserFacingError, MissingKey } from '../system/errors';
import { runAgent, sdkEnabled, z, type AgentTool } from '../agent/sdk';
import { useBuiltins, chooseSkills, skillBlock, projectSkills, toggleSkill } from '../skills/skills';
import type { Angle, ChatMsg, FormatId, Project } from '@truecut/shared/types';

import { slog } from '../system/log';
import { programsEnabled, authorPrograms } from '../design/program';
import { briefCandidate, readBrief, briefSummary, briefBlock } from './brief';
import { normalizeForm, FORM_SPEC, ASK_GUIDE } from './form';
import { wrongProduct } from '../design/pictures';
import { detectSources, type Attachment } from '@truecut/shared/detect';
export { detectSources, type Attachment };
export type Action =
  | { type: 'message'; text: string; attachments?: Attachment[] }
  | { type: 'answers'; answers: Record<string, string> }
  | { type: 'angle'; id: string }
  | { type: 'direction'; preset: string }
  | { type: 'brand'; instruction?: string }
  | { type: 'storyboard' }
  | { type: 'render'; formats?: FormatId[] }
  | { type: 'reply'; text: string }
  | { type: 'talkbrief'; brief: Record<string, any> };

// ───────────── chat helpers ─────────────
const now = () => new Date().toISOString();
export async function post(pid: string, m: Partial<ChatMsg> & { role: ChatMsg['role'] }): Promise<string> {
  const id = 'm' + newId().slice(0, 8);
  await updateProject(pid, (p) => { p.chat.push({ id, text: '', cards: [], replies: [], attachments: [], at: now(), ...m } as ChatMsg); });
  return id;
}
async function patchMsg(pid: string, id: string, fn: (m: ChatMsg) => void) { await updateProject(pid, (p) => { const m = p.chat.find((x) => x.id === id); if (m) fn(m); }); }

/** A live "working" card: a checklist of steps that fill in as the job runs. Card writes are queued on one
 *  chain so they land in order; step/fail/finish return that chain so callers can wait for it. */
async function progress(pid: string, jobId: string, title: string) {
  const id = await post(pid, { role: 'nick', jobId, cards: [{ kind: 'progress', title, steps: [], done: false }] });
  let last = 0;
  const t0 = Date.now();
  let chain: Promise<void> = Promise.resolve();
  const card = (fn: (c: any) => void) => {
    chain = chain.then(() => patchMsg(pid, id, (m) => { const c = m.cards.find((x: any) => x.kind === 'progress'); if (c) fn(c); })).catch((e) => console.error('[progress]', e?.message));
    return chain;
  };
  return {
    id,
    step(label: string) { return card((c) => { for (const s of c.steps) if (s.state === 'run') s.state = 'ok'; c.steps.push({ label, state: 'run', detail: '' }); }); },
    /** A short update in Claude's own voice ("Found the pricing page, reading it now"). Not throttled; the last few are kept in order. */
    say(text: string) { const t = text.trim().slice(0, 200); if (!t) return Promise.resolve(); return card((c) => { const n = (c.updates ||= []); if (n[n.length - 1] !== t) n.push(t); if (n.length > 6) n.splice(0, n.length - 6); }); },
    detail(d: string) { const t = Date.now(); if (t - last < 500) return; last = t; void card((c) => { const s = c.steps[c.steps.length - 1]; if (s) s.detail = d; }); },
    fail(err: string) { return card((c) => { const s = c.steps[c.steps.length - 1]; if (s) { s.state = 'err'; s.detail = err; } }); },
    finish(title?: string) { return card((c) => { for (const s of c.steps) if (s.state === 'run') s.state = 'ok'; c.done = true; c.took = Math.round((Date.now() - t0) / 1000); if (title) c.title = title; }); },
  };
}
type Prog = Awaited<ReturnType<typeof progress>>;
const sublog = (pr: Prog): Log => (msg) => pr.detail(msg);

export class BusyError extends Error { constructor() { super('Nick is still working on the last request.'); } }

// ───────────── entry point ─────────────
/** Post the user's message, mark Nick busy and queue the turn. The turn itself runs as a "nick" job. */
export async function startTurn(pid: string, action: Action, opts: { createdBy?: string | null } = {}) {
  // Claim the turn and post the user's message in one locked update, so a double submit (or two
  // teammates at once) can't start two turns. A claim older than a minute with no live job is stale.
  const live = await isBusy(pid);
  await updateProject(pid, (pp) => {
    const recent = pp.agentSince && Date.now() - Date.parse(pp.agentSince) < 60_000;
    if (pp.agentBusy && (live || recent)) throw new BusyError();
    const text = action.type === 'message' || action.type === 'reply' ? action.text : userEcho(pp, action);
    pp.chat.push({ id: 'm' + newId().slice(0, 8), role: 'user', text, cards: [], replies: [], attachments: action.type === 'message' ? action.attachments || [] : [], at: now() } as ChatMsg);
    pp.agentBusy = true; pp.agentSince = now();
  });
  try { return await enqueue('nick', pid, { action }, opts); }
  catch (e) { await updateProject(pid, (pp) => { pp.agentBusy = false; }); throw e; }
}

defineHandler<{ action: Action }>('nick', async ({ action }, { job }) => {
  const pid = job.projectId!;
  try { await turn(pid, action, job.id); }
  catch (e: any) {
    // a card this turn left running would spin forever: close it, with the step that failed marked
    await updateProject(pid, (pp) => { for (const m of pp.chat) if (m.jobId === job.id) for (const c of m.cards as any[]) if (c.kind === 'progress' && !c.done) { const s = c.steps[c.steps.length - 1]; if (s && s.state === 'run') { s.state = 'err'; s.detail = String(e?.message || e).slice(0, 160); } c.done = true; } }).catch(() => {});
    if (e instanceof MissingKey) { // stopped for want of a key: say which, and carry on from here once it is added
      await updateProject(pid, (pp) => { pp.blockedAction = pp.blockedAction || action; });
      await post(pid, { role: 'nick', text: `${e.message} I've stopped here rather than fill it in with a template. Tell me to carry on once it's added and I'll pick up where I stopped.`, cards: [{ kind: 'error', message: e.message }], replies: ['I added it, carry on'] });
      return;
    }
    await post(pid, { role: 'nick', text: `Something went wrong: ${e.message}`, cards: [{ kind: 'error', message: e.message }], replies: ['Try again'] }); throw e; }
  finally { await updateProject(pid, (pp) => { pp.agentBusy = false; }); }
});

function userEcho(p: Project, a: Action): string {
  switch (a.type) {
    case 'answers': return 'Here are my answers.';
    case 'angle': return `Let's go with “${p.angles.find((x) => x.id === a.id)?.title || a.id}”.`;
    case 'direction': return `Switch the look to ${DIRECTIONS[a.preset]?.label || a.preset}.`;
    case 'brand': return a.instruction ? `Match our brand: ${a.instruction}` : 'Match our brand.';
    case 'storyboard': return 'Write the storyboard.';
    case 'talkbrief': return `Cut it${a.brief?.length ? ` to about ${a.brief.length}s` : ''}${a.brief?.layout ? `, ${a.brief.layout} layout` : ''}.`;
    case 'render': return `Render it${a.formats?.length ? ` (${a.formats.map((f) => f.replace('x', ':')).join(', ')})` : ''}.`;
    default: return '';
  }
}

async function turn(pid: string, a: Action, jobId: string) {
  // one start line and one timed finish line per turn, so a slow or stuck request can be found in the worker logs
  slog('nick', 'turn.start', { project: pid, type: a.type, job: jobId, text: (a as any).text });
  const t0 = Date.now();
  try { return await turnInner(pid, a, jobId); }
  catch (e: any) { slog('nick', 'turn.failed', { project: pid, type: a.type, job: jobId, ms: Date.now() - t0, error: e?.message || String(e) }); throw e; }
  finally { slog('nick', 'turn.end', { project: pid, type: a.type, job: jobId, ms: Date.now() - t0 }); }
}

/** True for a video that was put together by the old no-key templates: its story was never written by Claude. */
const madeWithoutClaude = (p: Project) => /^Template storyboard/.test(p.brief?.concept || '');

async function turnInner(pid: string, a: Action, jobId: string) {
  const p0 = await getProject(pid);
  // Everything but a render needs Claude. Without a key Nick says so and stops: a template is never passed off as the work.
  if (a.type !== 'render' && !config.anthropicKey) {
    await updateProject(pid, (pp) => { pp.blockedAction = pp.blockedAction || a; });
    await post(pid, { role: 'nick', text: "I can't make this properly without a Claude key, so I've stopped here rather than fill it in with a template. Add an Anthropic key in **Settings → API keys** (or ask whoever runs TrueCut to set one on the server), then tell me to carry on and I'll pick up exactly where I stopped.", cards: [{ kind: 'error', message: 'No Anthropic (Claude) API key for this workspace.' }], replies: ['I added it, carry on'] });
    return;
  }
  // A key is there now: run the step that was stopped (whatever the reply says, unless it brings something new to read)
  if (p0.blockedAction && (a.type === 'message' || a.type === 'reply') && !(a.type === 'message' && (a.attachments?.length || detectSources(a.text).length))) {
    const blocked = p0.blockedAction as Action;
    await updateProject(pid, (pp) => { pp.blockedAction = undefined; });
    await post(pid, { role: 'nick', text: 'Thanks, the Claude key works. Carrying on from where I stopped.' });
    return turnInner(pid, blocked, jobId);
  }
  if (p0.blockedAction) await updateProject(pid, (pp) => { pp.blockedAction = undefined; });
  // A video the old templates made before a key was added: redo it properly from the same sources, instead of only recasting the voice
  if (madeWithoutClaude(p0) && (a.type === 'message' || a.type === 'reply') && p0.sources.some((s) => s.status === 'ready') && !(a.type === 'message' && (a.attachments?.length || detectSources(a.text).length))) {
    await updateProject(pid, (pp) => { pp.brief = undefined as any; pp.scenes = []; pp.angles = []; pp.angleId = undefined as any; pp.audioFile = undefined; pp.audioHash = undefined; });
    await post(pid, { role: 'nick', text: "This video was put together from templates because there was no Claude key at the time, so it isn't really about your company. Now that there's a key, I'm redoing it properly from the same sources: reading them again, then the questions, the angles and the storyboard." });
    return intake(pid, [], '', jobId);
  }
  if (a.type === 'answers') return afterAnswers(pid, a.answers, jobId);
  if (a.type === 'angle') return pickAngle(pid, a.id, jobId);
  if (a.type === 'direction') return setDirection(pid, a.preset, jobId, true);
  if (a.type === 'brand') return matchBrand(pid, a.instruction || '', jobId);
  if (a.type === 'storyboard') return writeStory(pid, jobId);
  if (a.type === 'render') return render(pid, a.formats, jobId);
  if (a.type === 'talkbrief') return cutTalk(pid, a.brief || {}, jobId);
  const text = a.text || '';
  const atts = a.type === 'message' ? a.attachments || [] : [];
  const found = dedupeSources([...atts, ...detectSources(text)]);
  const p = await getProject(pid);
  // New videos are made by Claude in conversation (see core/film): what they gave is read as evidence, then Claude asks, answers, makes or revises.
  if (directorMode(p, found)) {
    if (p.film?.html && /^\s*(render|export|download)\b/i.test(text)) return render(pid, formatsIn(text), jobId);
    return directorChat(pid, text, found, jobId);
  }
  // The first message may be a plain-language brief ("a 30-second vertical video announcing X… end on 'Try X'. Warm female voice"). It is read ONCE into the
  // intake the rest of this flow already runs on, and kept as a source so its claims are fact-checked like any other; then everything below is unchanged.
  if (a.type === 'message' && briefCandidate(p, text, found)) {
    const b = await readBrief(pid, text).catch((e: any) => { slog('nick', 'brief.failed', { project: pid, error: e?.message || String(e) }); return null; });
    if (b) {
      // the project was named after the link ("aiworkforce") before the brief was read; the product the brief is about is a better name. A name the person chose is left alone.
      const named = await getProject(pid); const host = found.filter((f) => f.kind === 'url' || f.kind === 'path').map((f) => f.label.replace(/^www\./, '').split('/')[0]);
      if (named.intake.productName && (/^Untitled video/.test(named.name) || host.includes(named.name))) await updateProject(pid, (pp) => { pp.name = `${named.intake.productName} video`; });
      await post(pid, { role: 'nick', text: briefSummary(await getProject(pid)) }); return intake(pid, [...found, { kind: 'text', label: 'Your brief', ref: text }], '', jobId, true);
    }
  }
  // Pictures dropped into a video already under way ("this is Scribe's logo"), from the questions on, are added to it. They do not restart the reading of sources and the questions.
  if (a.type === 'message' && (p.scenes.length || p.facts.length) && found.length && found.every((f) => f.kind === 'upload' && IMAGE.test(f.label))) return addPictures(pid, found, text, jobId);
  if (found.length) return intake(pid, found, text, jobId);
  if (!p.sources.length) {
    // just notes, no links: treat substantial text as a source
    if (text.trim().length > 140) return intake(pid, [{ kind: 'text', label: 'Your notes', ref: text }], '', jobId);
    await post(pid, { role: 'nick', text: "Drop me something to read first: your website, a repo or folder path, a doc, or paste your notes. I'll pull the real facts and screenshots out of it.", replies: ['https://aixccelerate.com', 'Use the Agent Nick repo'] });
    return;
  }
  return interpret(pid, text, jobId);
}

const IMAGE = /\.(png|jpe?g|webp|gif)$/i;
const SAYS_LOGO = /\b(logo|logomark|wordmark|brand ?mark)\b/i;

/** The scenes that show the brand's mark: the reveal and end card, and any drawn scene that already uses the logo. */
const logoScenes = (p: Project) => p.scenes.filter((s) => s.type === 'reveal' || s.type === 'end' || (s.type === 'program' && /data-asset=["']logo["']/.test(String(s.props?.html || '')))).map((s) => s.id);
const LOGO_RULE = 'Use the REAL logo: the asset named "logo", with <img data-asset="logo">, exactly as it is. Never redraw, recolour, restyle or imitate it, and never draw your own mark for the brand.';

/** Pictures added to a video already under way. A logo goes where the brand shows; any other picture is added to the pool for the next draw. Nothing is re-read and no question is asked again. */
async function addPictures(pid: string, items: Attachment[], text: string, jobId: string) {
  const pr = await progress(pid, jobId, 'Adding your picture');
  const before = new Set((await getProject(pid)).visuals.map((v) => v.id));
  for (const it of items) { await pr.step(`Reading ${it.label}`); try { await ingestStoredUpload(pid, it.ref); } catch (e: any) { await pr.fail(e.message); } }
  const fresh = (await getProject(pid)).visuals.filter((v) => !before.has(v.id));
  if (!fresh.length) { await pr.finish("Couldn't read that"); await post(pid, { role: 'nick', text: "I couldn't read that picture. Try a PNG or JPG." }); return; }
  const isLogo = SAYS_LOGO.test(text) || fresh.some((v) => v.kind === 'logo');
  await updateProject(pid, (pp) => {
    if (isLogo) for (const v of pp.visuals) if (v.kind === 'logo' && !fresh.some((f) => f.id === v.id)) v.use = false; // the logo they gave replaces any we found
    for (const v of pp.visuals.filter((x) => fresh.some((f) => f.id === x.id))) { v.use = true; if (isLogo) { v.kind = 'logo'; v.description = `The brand's own logo, supplied by the customer. Use it exactly as it is.`; } }
    if (isLogo) pp.intake.logoVisual = fresh[0].id;
  });
  if (!isLogo && !(await getProject(pid)).scenes.length) { await pr.finish('Added'); await post(pid, { role: 'nick', text: `Added ${fresh.length > 1 ? `${fresh.length} pictures` : 'the picture'}. I'll use ${fresh.length > 1 ? 'them' : 'it'} when I draw the scenes.` }); return; }
  if (!isLogo) { await pr.finish('Added'); await post(pid, { role: 'nick', text: `Added ${fresh.length > 1 ? `${fresh.length} pictures` : 'the picture'} to this video's library. Tell me which scene should use ${fresh.length > 1 ? 'them' : 'it'} (“put it in scene 3”) and I'll redraw that scene.`, replies: ['Use it in the reveal', 'Use it in the last scene'] }); return; }
  const ids = logoScenes(await getProject(pid));
  if (!ids.length) { await pr.finish('Logo saved'); await post(pid, { role: 'nick', text: "Got your logo. I'll use it exactly as it is wherever the brand shows in the video." }); return; }
  await pr.step(`Putting your logo into ${ids.length} scene${ids.length === 1 ? '' : 's'}`);
  if (programsEnabled() && ids.length) await authorPrograms(pid, sublog(pr), ids, LOGO_RULE).catch((e: any) => pr.fail(e.message));
  await pr.finish('Logo in place');
  await post(pid, { role: 'nick', text: `Using your logo exactly as you gave it, in the ${ids.length} scene${ids.length === 1 ? '' : 's'} where the brand shows. It's in the preview now. Nothing else changed.`, replies: ['Render it', 'Make the logo bigger', 'Try another look'] });
}

/** The same site or path once: the composer attaches a pasted link and the text still contains it. */
const sourceKey = (it: Attachment) => it.kind === 'url'
  ? 'url:' + it.ref.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/[#?].*$/, '').replace(/\/+$/, '')
  : `${it.kind}:${it.ref.trim()}`;
export function dedupeSources(items: Attachment[]) {
  const seen = new Set<string>();
  return items.filter((it) => { if (it.kind === 'upload' || it.kind === 'text') return true; const k = sourceKey(it); if (seen.has(k)) return false; seen.add(k); return true; });
}

// ───────────── 1. intake → analyse → questions ─────────────
async function intake(pid: string, items: Attachment[], text: string, jobId: string, fromBrief = false) {
  const pr = await progress(pid, jobId, fromBrief ? 'Reading your brief and sources' : 'Reading your sources');
  const before = await getProject(pid);
  for (const it of items) {
    if (it.kind === 'upload') { // stored by the uploads route; read it here, in the job
      const src = (await getProject(pid)).sources.find((x) => x.id === it.ref);
      if (src && src.status === 'pending' && !src.meta?.mediaFile) { await pr.step(`Reading ${it.label}`); await ingestStoredUpload(pid, it.ref); }
      continue;
    }
    // a site already read for this video isn't crawled again (Nick says so instead)
    const already = (it.kind === 'url' || it.kind === 'path') && before.sources.find((x) => x.status === 'ready' && x.kind === it.kind && sourceKey({ kind: it.kind, label: '', ref: x.ref } as Attachment) === sourceKey(it));
    if (already) { await pr.step(`Already read ${it.label}`); continue; }
    const s = await addSource(pid, it.kind as any, it.ref, it.kind === 'text' ? it.label : undefined);
    try {
      if (it.kind === 'url') { await pr.step(`Visiting ${it.label}`); let u = it.ref.trim(); if (!/^https?:\/\//i.test(u)) u = 'https://' + u; await ingestUrl(pid, s.id, u, sublog(pr)); }
      else if (it.kind === 'path' && !pathsAllowed()) throw new Error(PATHS_OFF);
      else if (it.kind === 'path') { const abs = path.resolve(ROOT, it.ref.trim().replace(/^~(?=\/)/, process.env.HOME || '~'));
        if (isMedia(abs) && fs.existsSync(abs) && fs.statSync(abs).isFile()) { await pr.step(`Transcribing ${it.label}`); await ingestMedia(pid, s.id, abs, path.basename(abs), sublog(pr)); }
        else { await pr.step(`Reading ${it.label}`); await ingestPath(pid, s.id, abs, sublog(pr)); } }
      else { await pr.step('Reading your notes'); await ingestText(pid, s.id, it.ref); }
    } catch (e: any) {
      await updateProject(pid, (p) => { const x = p.sources.find((y) => y.id === s.id); if (x) { x.status = 'error'; x.error = e.message; } });
      await pr.fail(e.message);
    }
  }
  if (text && items.every((i) => i.kind !== 'text') && text.replace(/\S*\/\S*|\bhttps?:\S+/g, '').trim().length > 60) {
    const s = await addSource(pid, 'text', 'notes', 'Notes from chat'); await ingestText(pid, s.id, text);
  }
  // uploaded recordings → transcribe
  for (const src of (await getProject(pid)).sources.filter((x) => x.meta?.mediaFile && !x.meta?.media && x.status === 'pending')) {
    await pr.step(`Transcribing ${src.meta!.name || src.label}`);
    try { await ingestMedia(pid, src.id, projectPath(pid, src.meta!.mediaFile), src.meta!.name || src.label, sublog(pr)); }
    catch (e: any) { await updateProject(pid, (p) => { const x = p.sources.find((y) => y.id === src.id); if (x) { x.status = 'error'; x.error = e.message; } }); await pr.fail(e.message); }
  }
  const p = await getProject(pid);
  const added = p.sources.filter((s) => !before.sources.some((b) => b.id === s.id) || items.some((i) => i.kind === 'upload' && i.ref === s.id));
  if (!p.sources.some((s) => s.status === 'ready')) { await pr.finish("Couldn't read that"); await post(pid, { role: 'nick', text: "I couldn't read any of that. Check the link or path and try again, or paste the text directly." }); return; }
  if (p.talk.media.length) return talkIntake(pid, pr, added.map((x) => x.id));
  const ws = (await projectMeta(pid))?.workspaceId;
  if (ws) {
    // real product screens the team captured for this site beat anything a crawler can see
    const hits = (await suggestForProject(pid, ws).catch(() => [])).sort((a, b) => Number(!!(a.analysis as any)?.sensitive?.has) - Number(!!(b.analysis as any)?.sensitive?.has)).slice(0, 8);
    if (hits.length) { await pr.step(`Adding ${hits.length} product shot${hits.length > 1 ? 's' : ''} from the team Library`); await attachToProject(pid, hits.map((h) => h.id), ws); }
  }
  await pr.step('Pulling out facts, numbers and visuals');
  await analyze(pid, sublog(pr));
  await pr.step('Fact-checking every claim against the source');
  if (ws && added.some((s) => s.kind === 'url')) {
    const n = await saveSourceVisuals(pid, ws, (await getJob(jobId).catch(() => null))?.createdBy || null).catch((e) => { console.error('[library] save', e?.message); return 0; });
    if (n) await pr.step(`Saved ${n} image${n > 1 ? 's' : ''} from the site (logo and screens) to the team Library for next time`);
  }
  await pr.finish('Read and fact-checked');
  const q = await getProject(pid);
  if (/^Untitled video/.test(q.name) && q.intake.productName && !/^Untitled/.test(q.intake.productName)) await updateProject(pid, (pp) => { pp.name = `${q.intake.productName} video`; });
  const verified = q.facts.filter((f) => f.status === 'verified').length;
  const shots = q.visuals.filter((v) => v.use).length;
  await post(pid, {
    role: 'nick',
    text: summaryLine(q, verified, shots),
    cards: [{ kind: 'sources', ids: added.map((s) => s.id) }, { kind: 'facts' }],
  });
  if (ws && q.intake.productName) {
    const more = await suggestForProject(pid, ws).catch(() => []);
    if (more.length) await post(pid, { role: 'nick', text: `The team Library also has **${more.length}** screenshot${more.length > 1 ? 's' : ''} of ${q.intake.productName}. Want me to use them? Their on-screen numbers count as sourced facts.`, cards: [{ kind: 'library', ids: more.slice(0, 12).map((m) => m.id) }], replies: ['Use the Library shots'] });
  }
  // from a brief, the questions are only the gaps: with none, there is nothing to ask and the story starts (the brief was the answer)
  if (fromBrief && !(await getProject(pid)).questions.length) return afterAnswers(pid, {}, jobId);
  await updateProject(pid, (pp) => { pp.stage = 'questions'; });
  await post(pid, { role: 'nick', text: (fromBrief ? "Your brief covers most of it. These are the things it didn't say: I've pre-filled my best guesses, so change what's wrong and send." : "A few things only you know. I've pre-filled my best guesses, so change what's wrong and send.") + noLogoNote(await getProject(pid)), cards: [{ kind: 'questions' }] });
}

/** No logo we're sure is the brand's own (a client's or a partner's mark doesn't count): ask for it rather than draw one or use the wrong one. */
function noLogoNote(p: Project) {
  const own = p.visuals.some((v) => v.kind === 'logo' && v.use && !wrongProduct(v.description));
  return own ? '' : `\n\nOne more: I couldn't find a logo I'm sure is ${p.intake.brandName || p.intake.productName || 'yours'}. Drop the logo file here (PNG) so the video uses the real one; otherwise I'll set the name in type and won't draw a mark.`;
}

function summaryLine(p: Project, verified: number, shots: number) {
  const name = p.intake.productName || p.name;
  const one = p.intake.oneLiner ? ` ${p.intake.oneLiner.replace(/\.$/, '')}.` : '';
  return `Got it: **${name}**.${one} I found ${p.facts.length} facts (${verified} matched word-for-word in the source) and ${shots} visuals I can use. Anything I couldn't verify stays off screen unless you approve it.`;
}

// ───────────── founder talk ─────────────
async function talkIntake(pid: string, pr: Prog, added: string[]) {
  const p = await getProject(pid);
  const others = p.sources.filter((s) => s.status === 'ready' && !s.meta?.media && s.textFile);
  if (others.length && !p.facts.length) { await pr.step('Reading your other sources for brand, facts and screenshots'); await analyze(pid, sublog(pr)); }
  await pr.finish('Transcribed');
  const q = await getProject(pid); const m = q.talk.media[q.talk.media.length - 1];
  if (/^Untitled video/.test(q.name) || q.name === m.name) await updateProject(pid, (pp) => { pp.name = m.name.replace(/\.[a-z0-9]+$/i, '').replace(/[_-]+/g, ' '); });
  await post(pid, { role: 'nick', text: `Got the recording: **${fmtMin(m.duration)}**, ${m.words} words${m.speakers.length > 1 ? `, ${m.speakers.length} speakers` : ''}. Here's the transcript. Tell me who's speaking and how long you want it, and I'll cut it, then design an illustration for every beat. The audio is always the speaker's own voice. I never re-voice a founder.`, cards: [{ kind: 'transcript' }, ...(added.some((id) => !q.sources.find((s) => s.id === id)?.meta?.media) ? [{ kind: 'sources', ids: added }] : []), { kind: 'talkbrief' }] });
  await updateProject(pid, (pp) => { pp.stage = 'questions'; });
}
const fmtMin = (s: number) => `${Math.floor(s / 60)}:${String(Math.round(s % 60)).padStart(2, '0')}`;

async function cutTalk(pid: string, brief: Record<string, any>, jobId: string, instruction = '') {
  const tpl = brief.template ? templateById(String(brief.template)) : null;
  if (tpl) {
    await useBuiltins(pid, tpl.skills);
    brief = { length: tpl.length, layout: tpl.layout, music: tpl.music, captions: tpl.captions !== 'none', ...brief };
    instruction = instruction || tpl.note;
    await updateProject(pid, (pp) => { pp.talk.template = tpl.id; pp.style = { ...(pp.style || {}), preset: tpl.direction, captions: tpl.captions }; pp.audioHash = undefined; });
  }
  // a cut can't be longer than the recording it is cut from: asking for 90s of a 70s clip means "keep it all"
  const src = Math.round((await getProject(pid)).talk.media.reduce((a, m) => a + (m.duration || 0), 0));
  if (brief.length && src >= 10 && Number(brief.length) > src) {
    await post(pid, { role: 'nick', text: `The recording is only **${fmtMin(src)}**, so I can't make it longer than that. I'll keep the strongest ${src} seconds or less instead of padding.` });
    brief = { ...brief, length: src };
  }
  await updateProject(pid, (p) => {
    if (brief.length) p.intake.length = Math.max(10, Math.min(180, Number(brief.length) || p.intake.length));
    if (TALK_LAYOUTS.includes(brief.layout)) p.talk.layout = brief.layout;
    if (brief.music) p.talk.music = brief.music;
    if (brief.name != null) p.talk.speaker.name = String(brief.name);
    if (brief.role != null) p.talk.speaker.role = String(brief.role);
    if (brief.label != null) p.talk.label = String(brief.label);
    if (brief.captions != null) p.talk.showCaptions = !!brief.captions;
    if (brief.formats?.length) p.intake.formats = brief.formats;
    if (brief.note != null) p.talk.instruction = String(brief.note);
    if (brief.productName) p.intake.productName = brief.productName;
  });
  const pr = await progress(pid, jobId, 'Editing the talk');
  await pr.step('Choosing the strongest moments and designing each beat');
  await planTalk(pid, sublog(pr), instruction);
  await pr.step('Cutting the speaker and scoring the bed');
  await buildProxies(pid, sublog(pr));
  await pr.finish('Edit ready');
  const p = await getProject(pid); const m = p.talk.media[0];
  const kinds = [...new Set(p.talk.beats.map((b) => b.visual?.kind))];
  await post(pid, { role: 'nick', text: `Cut **${fmtMin(m.duration)} → ${p.talk.duration.toFixed(0)}s**, ${p.talk.beats.length} beats, ${kinds.length} kinds of illustration. It's playing on the right with the real audio. Every number on screen is one the speaker actually said.`, cards: [{ kind: 'edit' }, { kind: 'directions' }], replies: ['Render it', 'Make it shorter', 'Switch to overlay layout', 'Try another look'] });
}

// ───────────── 2. answers → angles ─────────────
async function afterAnswers(pid: string, answers: Record<string, string>, jobId: string) {
  await updateProject(pid, (p) => {
    for (const q of p.questions) if (answers[q.id] != null) q.answer = String(answers[q.id]);
    for (const [k, v] of Object.entries(answers)) if (k.startsWith('intake.')) (p.intake as any)[k.slice(7)] = k === 'intake.length' ? Number(v) || p.intake.length : v;
    p.stage = 'storyboard';
  });
  const pr = await progress(pid, jobId, 'Finding the story');
  await defaultBrandLook(pid, pr);
  await pr.step('Looking for the sharpest angles in your facts');
  const angles = await proposeAngles(pid);
  await updateProject(pid, (p) => { p.angles = angles; });
  await pr.finish('Three ways to tell it');
  // A customer who wrote a brief already told us what they want: go with the angle that follows it best (the angles are written with it first) and keep the other
  // two on the card, so changing it is one click. Without a brief, the choice is theirs.
  const first = p0brief(await getProject(pid)) ? angles[0] : null;
  if (first) {
    await post(pid, { role: 'nick', text: `Going with **${first.title}**: “${first.hook}” It follows your brief most closely. The other two ways to tell it are below if you'd rather switch, and I'll redo the storyboard.`, cards: [{ kind: 'angles' }] });
    return pickAngle(pid, first.id, jobId);
  }
  await post(pid, { role: 'nick', text: 'Here are three different ways to tell this story. Pick one, or tell me what you have in mind.', cards: [{ kind: 'angles' }] });
}
const p0brief = (p: Project) => !!p.intake.request;

const ANGLE_TOOL = {
  name: 'record_angles', description: 'Three distinct creative angles for the video.',
  input_schema: { type: 'object', required: ['angles'], properties: { angles: { type: 'array', minItems: 3, maxItems: 3, items: { type: 'object', required: ['title', 'hook', 'why', 'preset', 'structure'], properties: {
    title: { type: 'string', description: '2-4 word name of the concept' },
    hook: { type: 'string', description: 'the opening line the viewer hears/sees in the first 2 seconds, built from a REAL fact' },
    why: { type: 'string', description: 'one line: why this lands with the audience' },
    structure: { type: 'string', description: 'the beats, e.g. "real number → the pain → reveal → 3 proofs → CTA"' },
    preset: { type: 'string', enum: Object.keys(DIRECTIONS), description: 'the visual + sonic direction that suits this angle' } } } } } },
};

async function proposeAngles(pid: string): Promise<Angle[]> {
  const p = await getProject(pid);
  const facts = p.facts.filter((f) => f.approved).slice(0, 40).map((f) => `${f.id} [${f.kind}] ${f.statement}`).join('\n');
  const qa = p.questions.map((q) => `Q: ${q.question}\nA: ${q.answer || q.suggested}`).join('\n');
  if (!config.anthropicKey) throw new MissingKey('anthropic', 'Finding the angles');
  {
    const picked = await chooseSkills(pid).catch(() => null);
    if (picked) await post(pid, { role: 'nick', text: `Following your team's skills on this one: ${picked.names.map((n) => `**${n}**`).join(', ')}.${picked.why ? ' ' + picked.why : ''} Say “drop the ${picked.names[0]} skill” to leave one out.` });
    const skills = await skillBlock(pid, 'angles').catch(() => '');
    {
      const out = await callTool<any>({
        model: config.creativeModel, maxTokens: 3000,
        system: `You are a creative director. Propose three angles for a ${p.intake.length}s motion-graphics ad that are GENUINELY different from each other — different emotional route, different structure, different look. Hooks must be built only from the facts listed (no invented numbers), and must be about this brand: a client's or partner's result is proof of the brand's work ("Slalom helped Siemens…"), never the hook by itself and never said as if it were the brand's own. Directions available:\n${Object.entries(DIRECTIONS).map(([k, d]: any) => `- ${k}: ${d.vibe}`).join('\n')}\nPick a different direction for each angle.${p.intake.request ? ' The customer wrote a brief: put the angle that follows it most faithfully FIRST (it will be made without asking), and make the other two real alternatives.' : ''}${skills}`,
        tool: ANGLE_TOOL,
        content: [{ type: 'text', text: `${briefBlock(p).trim() ? briefBlock(p).trim() + '\n\n' : ''}Product: ${p.intake.productName} — ${p.intake.oneLiner}\nAudience: ${p.intake.audience}\nGoal/CTA: ${p.intake.goal} / ${p.intake.cta}\nTone: ${p.intake.tone}\n\n${qa}\n\nFACTS\n${facts}` }],
      });
      const angles = (out.angles || []).slice(0, 3).map((a: any) => ({ id: 'a' + newId().slice(0, 5), title: a.title, hook: a.hook, why: a.why || '', preset: DIRECTIONS[a.preset] ? a.preset : 'signal', structure: a.structure || '' }));
      if (!angles.length) throw new UserFacingError("I couldn't come up with angles for this one. Say “try again” and I'll have another go.", 'angles_empty', true);
      return angles;
    }
  }
}

// ───────────── 3. angle → direction → storyboard ─────────────
async function pickAngle(pid: string, angleId: string, jobId: string) {
  const ang = (await getProject(pid)).angles.find((a) => a.id === angleId);
  if (!ang) throw new Error('That angle is no longer available.');
  // the brand's own look (read before the angles) stays; an angle's preset only sets the look when there is no brand look to keep
  await updateProject(pid, (p) => { p.angleId = angleId; p.style = p.style?.brandLook ? { ...p.style, why: ang.why } : { preset: ang.preset, why: ang.why }; });
  await writeStory(pid, jobId);
}

/** Learn the company's own visual language from its sources (and what the person says) and use it as the look. */
async function matchBrand(pid: string, instruction: string, jobId: string) {
  if (!instruction.trim() || /^(use|apply)\b.*\b(saved|kit)\b/i.test(instruction)) {
    const saved = await useSavedBrand(pid).catch(() => null);
    if (saved) { await post(pid, { role: 'nick', text: `I already know **${saved.name}**'s look from an earlier project, so I've applied it: **${saved.lang.mood}** The preview has updated. Say “re-read the brand” if the site has changed, or tell me what to adjust (“warmer”, “rounder”).`, replies: ['Render it', 'Re-read the brand', 'Make it warmer'] }); return; }
  }
  if (/^re-?read\b/i.test(instruction.trim())) instruction = '';
  const pr = await progress(pid, jobId, 'Reading the brand');
  await pr.step(instruction ? `Applying “${instruction.slice(0, 70)}”` : 'Reading the site, logo and screenshots for their visual language');
  const l = await deriveBrandLanguage(pid, instruction);
  await pr.finish('Brand language ready');
  await post(pid, { role: 'nick', text: `I read the brand and I'm drawing in its own language now: **${l.mood}** ${l.shapes} Fonts: ${l.fonts.display} / ${l.fonts.body}. ${l.why} The preview has updated. Tell me what to change (“warmer”, “rounder”, “more playful”) and I'll adjust it.`, replies: ['Render it', 'Make it warmer', 'Use a preset look instead'] });
}

/** The company's own look is the default, not an extra: reuse the saved brand kit, or read the brand from its site, logo and
 *  screenshots, before any angle is proposed. Never blocks the story: with no key, no brand evidence, or an error, the project
 *  simply keeps the direction it would have had. A brand look already on the project is kept. */
export async function defaultBrandLook(pid: string, pr: { step: (s: string) => any }) {
  try {
    const p = await getProject(pid);
    if (p.style?.brandLook || !config.anthropicKey) return;
    const note = (p.intake.lookNote || '').trim(); // a look the customer asked for in words: that, not a saved kit (and it works with no site at all)
    const hasEvidence = p.sources.some((s: any) => s.meta?.look) || p.visuals.some((v: any) => /logo/i.test(v.kind || ''));
    if (!note && !hasEvidence && !(await savedBrand(pid))) return;
    await pr.step(note ? 'Finding the look you asked for' : 'Reading the brand’s own look');
    if (note) { await deriveBrandLanguage(pid, note); return; }
    const saved = await useSavedBrand(pid).catch(() => null);
    if (!saved) await deriveBrandLanguage(pid, '');
  } catch (e: any) { slog('nick', 'brand.default.failed', { project: pid, error: e?.message || String(e) }); }
}

async function setDirection(pid: string, preset: string, jobId: string, announce: boolean) {
  if (!DIRECTIONS[preset]) throw new Error('Unknown direction');
  await updateProject(pid, (p) => { p.style = { ...dropBrandLook(p.style || {}), preset }; p.audioHash = undefined; });
  if (announce) await post(pid, { role: 'nick', text: `Switched to **${DIRECTIONS[preset].label}**: ${DIRECTIONS[preset].vibe} The preview on the right has updated, and the music changes with it.`, replies: ['Render it', 'Make it punchier', 'Try another look'] });
}

/** Captions are part of the direction, but people often want a different caption look on the same direction
 *  (e.g. bold outline for sound-off feeds). Stored as a style override, so it survives a direction switch. */
async function setCaptionStyle(pid: string, cap: string) {
  if (!CAPTIONS.includes(cap)) throw new Error('Unknown caption style');
  await updateProject(pid, (p) => { p.style = { ...(p.style || {}), captions: cap }; });
  await post(pid, { role: 'nick', text: cap === 'none' ? 'Captions are off. The preview has updated.' : `Captions are now **${cap}**: ${CAPTION_STYLES[cap]} The preview has updated.`, replies: ['Render it', 'Captions: outline', 'Captions: highlight'] });
}

/** Add, drop or list the team skills this project follows. */
async function skillAction(pid: string, act: string, name?: string) {
  if (act === 'list_skills' || !name) {
    const { on, available } = await projectSkills(pid);
    if (!on.length && !available.length) { await post(pid, { role: 'nick', text: 'Your team has no skills yet. Add one in **Settings → Skills**: a name, one line on when to use it, and the instructions (or import a SKILL.md). I’ll pick the ones that fit each project.' }); return; }
    await post(pid, { role: 'nick', text: `${on.length ? `Following: ${on.map((s) => `**${s.name}**`).join(', ')}.` : 'Not following any team skills on this project.'}${available.length ? ` Also available: ${available.map((s) => `${s.name} (${s.description.slice(0, 80)})`).join('; ')}.` : ''}`, replies: available.slice(0, 2).map((s) => `Use the ${s.name} skill`) });
    return;
  }
  const s = await toggleSkill(pid, name, act === 'use_skill');
  if (!s) { await post(pid, { role: 'nick', text: `I couldn't find a team skill called “${name}”. Type /skills to see them.` }); return; }
  await post(pid, { role: 'nick', text: act === 'use_skill' ? `I'll follow **${s.name}** from now on in this project. It applies to what I write next; say “redo the storyboard” to apply it to what's there.` : `Dropped **${s.name}** for this project.`, replies: act === 'use_skill' ? ['Redo the storyboard', 'Render it'] : [] });
}

/** Match a typed caption-style request: "captions highlight", "caption style: outline", "use karaoke captions". */
export function captionStyleFrom(t: string): string | null {
  const pats = [/^\/captions?\s+([a-z]+)/, /\bcaptions?(?:\s+style)?(?:\s*[:=]\s*|\s+)(?:to\s+)?([a-z]+)\b/, /\b([a-z]+)\s+captions?\b/];
  for (const re of pats) { const m = t.match(re); if (m && CAPTIONS.includes(m[1])) return m[1]; }
  return null;
}

/** Match a typed direction request against every direction's key and label. */
export function directionFrom(t: string): string | null {
  const slash = t.match(/^\/(?:direction|look)\s+(\w+)/);
  if (slash) return DIRECTIONS[slash[1]] ? slash[1] : null;
  if (!/\b(switch|change|try|use|go)\b/.test(t)) return null;
  // "show the Chrome extension" must not switch to the Chrome look: needs a look word or a short message
  if (!/\b(look|direction|style|vibe|theme)\b/.test(t) && t.split(/\s+/).length > 5) return null;
  for (const [k, d] of Object.entries(DIRECTIONS) as any) {
    const label = String(d.label || '').toLowerCase().replace(/[^a-z0-9 ]/g, '').trim();
    if (new RegExp(`\\b${k}\\b`).test(t) || (label && t.includes(label))) return k;
  }
  return null;
}

/** The formats a person named in words ("render it in 9:16 and 4:5", "a square one", "vertical"). Empty when none. */
export function formatsIn(text: string): FormatId[] {
  const t = text.toLowerCase(); const out: FormatId[] = [];
  if (/\b9\s*[:x×/]\s*16\b|vertical|portrait story|\bstor(y|ies)\b|\breels?\b|tiktok|shorts/.test(t)) out.push('9x16' as FormatId);
  if (/\b4\s*[:x×/]\s*5\b|\bfeed\b|portrait(?! story)/.test(t)) out.push('4x5' as FormatId);
  if (/\b1\s*[:x×/]\s*1\b|square/.test(t)) out.push('1x1' as FormatId);
  return out;
}

const MEDIA = /\.(mp4|mov|m4v|webm|mkv|mp3|wav|m4a|aac|ogg|flac)$/i;
/** A video Claude makes in conversation: any new ad that is not an old storyboard project and not a founder talk (a recording). */
function directorMode(p: Project, found: Attachment[] = []) {
  return filmEnabled() && p.kind !== 'talk' && !p.scenes.length && !p.talk?.media?.length && !found.some((f) => f.kind === 'upload' && MEDIA.test(f.label));
}

/** Read what they gave (links, files, folders) as evidence for Claude. Nothing is decided here. */
async function gather(pid: string, items: Attachment[], pr: Prog, jobId?: string) {
  const before = await getProject(pid);
  const seenVis = new Set(before.visuals.map((v) => v.id));
  for (const it of items) {
    try {
      if (it.kind === 'upload') { const src = before.sources.find((x) => x.id === it.ref); if (src && src.status === 'pending' && !src.meta?.mediaFile) { await pr.step(`Reading ${it.label}`); await ingestStoredUpload(pid, it.ref); } continue; }
      if (it.kind === 'text') continue; // what they typed is in the conversation itself
      const already = (it.kind === 'url' || it.kind === 'path') && before.sources.find((x) => x.status === 'ready' && x.kind === it.kind && sourceKey({ kind: it.kind, label: '', ref: x.ref } as Attachment) === sourceKey(it));
      if (already) continue;
      const s = await addSource(pid, it.kind as any, it.ref, undefined);
      try {
        if (it.kind === 'url') { await pr.step(`Reading ${it.label}`); let u = it.ref.trim(); if (!/^https?:\/\//i.test(u)) u = 'https://' + u; await ingestUrl(pid, s.id, u, sublog(pr)); }
        else if (it.kind === 'path' && !pathsAllowed()) throw new Error(PATHS_OFF);
        else if (it.kind === 'path') { await pr.step(`Reading ${it.label}`); await ingestPath(pid, s.id, path.resolve(ROOT, it.ref.trim().replace(/^~(?=\/)/, process.env.HOME || '~')), sublog(pr)); }
      } catch (e: any) { await updateProject(pid, (pp) => { const x = pp.sources.find((y) => y.id === s.id); if (x) { x.status = 'error'; x.error = e.message; } }); await pr.fail(`${it.label}: ${e.message}`); }
    } catch (e: any) { await pr.fail(`${it.label}: ${e.message}`); }
  }
  // what the person uploaded is marked as theirs, and the brand's logo is the one the film uses
  const uploads = new Set(items.filter((x) => x.kind === 'upload').map((x) => x.ref));
  await updateProject(pid, (pp) => {
    for (const v of pp.visuals) if (!seenVis.has(v.id) && v.sourceId && uploads.has(v.sourceId)) { v.origin = `upload: ${pp.sources.find((x) => x.id === v.sourceId)?.label || v.origin}`; v.use = true; }
    if (!pp.intake.logoVisual) { const lg = pp.visuals.find((v) => v.kind === 'logo' && v.use); if (lg) pp.intake.logoVisual = lg.id; }
  });
  // keep the site's logo and screens in the team Library for the next video, as the storyboard path does (a screen the
  // Library already has from that page is recognised and not saved again)
  const ws = items.some((x) => x.kind === 'url') ? (await projectMeta(pid))?.workspaceId : null;
  if (ws) {
    const n = await saveSourceVisuals(pid, ws, jobId ? (await getJob(jobId).catch(() => null))?.createdBy || null : null).catch((e) => { console.error('[library] save', e?.message); return 0; });
    if (n) await pr.step(`Saved ${n} image${n > 1 ? 's' : ''} from the site to the team Library for next time`);
  }
  // the brand's own type, when its site is set in open fonts
  if (items.some((x) => x.kind === 'url')) {
    const r = await loadBrandFonts(pid).catch((e) => { console.error('[fonts]', e?.message); return { added: [] as string[], missing: [] as string[] }; });
    if (r.added.length) await pr.step(`Loaded the brand's fonts: ${r.added.join(', ')}`);
  }
}

/** One turn of the conversation, run by Claude. Its question, answer or film is what the person sees. */
async function directorChat(pid: string, text: string, found: Attachment[], jobId: string) {
  const pr = await progress(pid, jobId, 'Working on it');
  if (found.length) await gather(pid, found, pr, jobId);
  await pr.step('Thinking about what you said');
  // what Claude does (reading, recording, writing, reviewing) is a step; what it thinks is the step's detail
  const log: Log = (m) => { if (!/^(Reading |Recording |Writing the film|Revising the film|Looking at |Reviewing |Making the music|Mixing |Searching |Adding )/.test(m)) void pr.say(m); if (/^(Reading |Recording |Writing the film|Revising the film|Looking at |Reviewing |Making the music|Mixing |Searching |Adding |Using skills)/.test(m)) void pr.step(m); else void pr.detail(m); };
  const end = await directorTurn(pid, log, text);
  await pr.finish(end.kind === 'finished' ? 'Film ready' : end.kind === 'asked' ? 'A question for you' : 'Done');
  // the list shows where the video stands: waiting on their answer, or made and ready to render
  if (end.kind !== 'replied') await updateProject(pid, (pp) => { pp.stage = end.kind === 'asked' && !pp.film?.html ? 'questions' : pp.film?.html ? 'render' : pp.stage; });
  const q = await getProject(pid);
  if (end.kind === 'finished') {
    const short = (end.message.replace(/\s+/g, ' ').match(/[^.!?]+[.!?]+/g) || [end.message]).slice(0, 4).join('').trim();
    await post(pid, { role: 'nick', text: `${short ? short + ' ' : ''}It's ${Math.round(q.film?.total || 0)} seconds, playing on the right ${q.film?.voiceless ? 'with music and sound, no voiceover' : 'with the voice and music'}. Tell me what to change, or render it.`, replies: ['Render it'] });
  } else await post(pid, { role: 'nick', text: end.message, replies: end.options || [] });
}

async function writeStory(pid: string, jobId: string) {
  if (filmEnabled() && (await getProject(pid)).kind !== 'talk') return directorChat(pid, 'Make the film from what we have.', [], jobId);
  const pr = await progress(pid, jobId, 'Writing the storyboard');
  await pr.step('Writing scenes from your verified facts');
  await storyboard(pid, sublog(pr), 'write'); // every scene laid out and playing in the preview; the drawings follow
  await pr.step('Running the fact guard');
  if (config.elevenKey) { await pr.step('Casting the voice and choosing the score'); try { const vn = (await getProject(pid)).intake.voiceNote; await castVoices(pid, sublog(pr), vn ? `THE CUSTOMER ASKED FOR THIS VOICE: ${vn}. Cast the closest match from the library.` : ''); } catch (e: any) { await pr.fail(e.message); } }
  await pr.finish('Storyboard ready');
  const p = await getProject(pid);
  const drawing = programsEnabled() && p.scenes.some((s) => !s.props?.html && (s.type === 'program' || s.props?.idea));
  const words = p.scenes.reduce((a, s) => a + (s.vo?.text || '').split(/\s+/).filter(Boolean).length, 0);
  const errs = checkScenes(p).filter((i) => i.level === 'error');
  await post(pid, {
    role: 'nick',
    text: `${p.scenes.length} scenes, ${words} spoken words, in the **${DIRECTIONS[p.style?.preset || 'signal']?.label}** direction. It's playing on the right${drawing ? ", and I'm drawing each scene now: they replace the placeholders one by one as they finish (a few minutes)" : ''}.${errs.length ? ` ⚠ ${errs.length} line(s) use something I couldn't trace. They're flagged below.` : ''}`,
    cards: [{ kind: 'storyboard' }, ...((await getProject(pid)).cast.members.length ? [{ kind: 'cast' }] : []), { kind: 'directions' }],
    replies: drawing ? [] : ['Render it', 'Make the hook punchier', 'Try a different voice', 'Try another look'],
  });
  if (!drawing) return;
  const dr = await progress(pid, jobId, 'Drawing the scenes');
  await dr.step('Drawing each scene as its own animation');
  await storyboard(pid, sublog(dr), 'draw');
  await dr.finish('Scenes drawn');
  const q = await getProject(pid);
  const left = checkScenes(q).filter((i) => i.level === 'error').length;
  await post(pid, { role: 'nick', text: `All ${q.scenes.length} scenes are drawn.${left ? ` ⚠ ${left} line(s) use something I couldn't trace. They're flagged below.` : ' Every number on screen traces back to a source.'}`, replies: ['Render it', 'Make the hook punchier', 'Try a different voice', 'Try another look'] });
}

// ───────────── 4. render ─────────────
async function render(pid: string, formats: FormatId[] | undefined, jobId: string) {
  let p = await getProject(pid);
  if (p.kind === 'talk') {
    if (!p.talk.beats.length) { await post(pid, { role: 'nick', text: "I haven't cut the talk yet. Fill in the brief above and hit Cut it.", replies: [] }); return; }
    const fm0 = (formats?.length ? formats : p.intake.formats) as FormatId[];
    const pr0 = await progress(pid, jobId, 'Rendering the talk');
    pr0.step(`Compositing ${fm0.map((f) => f.replace('x', ':')).join(' + ')} at full quality`);
    const before0 = new Set(p.renders.map((r) => r.id));
    await renderTalk(pid, fm0, sublog(pr0));
    const fresh0 = (await getProject(pid)).renders.filter((r) => !before0.has(r.id));
    await makePoster(pid, fresh0);
    pr0.finish('Rendered');
    await post(pid, { role: 'nick', text: 'Done. Want a variation? I can tighten it, swap the layout, change the look, or redraw any beat.', cards: [{ kind: 'render', ids: fresh0.map((r) => r.id) }], replies: ['Cut a 30s version', 'Switch to overlay layout', 'Try another look'] });
    return;
  }
  if (!p.scenes.length && !p.film?.html) { await post(pid, { role: 'nick', text: "There's no storyboard yet. Let me write one first.", replies: ['Write the storyboard'] }); return; }
  // a film renders every format its brief asked for (its main one first) unless the person named others
  const fm = (formats?.length ? formats : p.film?.html ? [...new Set([p.film.format || p.intake.formats[0] || '4x5', ...(p.intake.formats || [])])] : p.intake.formats) as FormatId[];
  const pr = await progress(pid, jobId, 'Making your video');
  if (p.film?.html) { // the film already has its voice and soundtrack: render it frame by frame
    await pr.step(`Rendering ${fm.map((f) => f.replace('x', ':')).join(' + ')}`);
    const before0 = new Set(p.renders.map((r) => r.id));
    await renderProject(pid, fm, sublog(pr));
    const fresh0 = (await getProject(pid)).renders.filter((r) => !before0.has(r.id));
    await makePoster(pid, fresh0);
    await pr.finish('Rendered');
    await post(pid, { role: 'nick', text: 'Done. Here it is. Tell me anything to change and I will revise the film.', cards: [{ kind: 'render', ids: fresh0.map((r) => r.id) }], replies: ['Make the opening punchier', 'Try a different voice', 'Cut a 15s version'] });
    return;
  }
  if (config.elevenKey && !(await getProject(pid)).cast.members.length) { await pr.step('Casting the voice'); try { await castVoices(pid, sublog(pr)); } catch (e: any) { await pr.fail(e.message); } }
  if (config.elevenKey) { const c = (await getProject(pid)).cast; await pr.step(`Recording the voice-over${c.members.length ? ` (${c.members.map((m) => m.name).join(' + ')})` : ''}`); try { await voiceAll(pid, sublog(pr)); } catch (e: any) { await pr.fail(e.message); } }
  else await pr.step('No voice key set, so rendering with music and captions only');
  await pr.step('Scoring music and sound design');
  await buildAudio(pid, sublog(pr));
  await pr.step(`Rendering ${fm.map((f) => f.replace('x', ':')).join(' + ')}`);
  const before = new Set((await getProject(pid)).renders.map((r) => r.id));
  await renderProject(pid, fm, sublog(pr));
  p = await getProject(pid);
  const fresh = p.renders.filter((r) => !before.has(r.id));
  await makePoster(pid, fresh);
  await pr.finish('Rendered');
  // offer the other length, not the one we just made
  const alt = p.intake.length > 20 ? 15 : 30;
  await post(pid, { role: 'nick', text: `Done. Here it is. Want a variation? I can change the look, tighten it, or cut a ${alt}-second version.`, cards: [{ kind: 'render', ids: fresh.map((r) => r.id) }], replies: [`Cut a ${alt}s version`, 'Try another look', 'Make it punchier'] });
}

async function makePoster(pid: string, fresh: { id: string; file: string; duration: number; format: string }[]) {
  const first = fresh.find((r) => r.format === '4x5') || fresh[0]; if (!first) return;
  try { const poster = `renders/poster-${first.id}.jpg`; await ffmpeg(['-ss', String(Math.min(2.2, first.duration / 3)), '-i', projectPath(pid, first.file), '-frames:v', '1', '-vf', 'scale=540:-2', '-q:v', '4', projectPath(pid, poster)]); await updateProject(pid, (pp) => { pp.product = { ...(pp.product || {}), poster }; }); } catch {}
}

// ───────────── free-form: interpret the message ─────────────
const DECIDE_TOOL = {
  name: 'decide', description: 'Decide what to do with the user message.',
  input_schema: { type: 'object', required: ['reply', 'actions'], properties: {
    reply: { type: 'string', description: 'short, warm reply in plain language (1-2 sentences). Say what you are about to do.' },
    actions: { type: 'array', items: { type: 'object', required: ['do'], properties: {
      do: { type: 'string', enum: ['revise_scene', 'restoryboard', 'set_length', 'set_brief', 'set_direction', 'propose_angles', 'render', 'delete_scene', 'set_layout', 'apply_template', 'match_brand', 'set_captions', 'set_caption_style', 'use_skill', 'drop_skill', 'list_skills', 'recast', 'pronounce', 'ask', 'set_noise', 'none'] },
      noise: { type: 'string', enum: ['off', 'auto', 'strong'], description: 'for set_noise: how much background noise to remove from the speaker' },
      word: { type: 'string', description: 'for pronounce: the word the voice says wrong, exactly as written in the script (e.g. "Slalom")' },
      sayAs: { type: 'string', description: 'for pronounce: how to say it, respelled so a voice engine reads it right, one word, syllables joined by hyphens, stressed syllable in capitals (e.g. "SLAH-lum"). Your best respelling of what the user said, or your best guess when they did not say.' },
      heard: { type: 'boolean', description: 'for pronounce: true ONLY when the user themselves said how it should sound (in this message or the answer to your question). false when sayAs is your guess: then they will be asked before anything is re-recorded.' },
      options: { type: 'array', items: { type: 'string' }, description: 'for pronounce when heard is false: 2-3 likely respellings to offer them, the most likely first' },
      form: FORM_SPEC,
      skill: { type: 'string', description: 'for use_skill / drop_skill: the team skill name' },
      captionStyle: { type: 'string', enum: CAPTIONS, description: 'for set_caption_style: how the on-screen captions look' },
      layout: { type: 'string', enum: TALK_LAYOUTS }, template: { type: 'string', enum: TALK_TEMPLATES.map((x) => x.id) }, captions: { type: 'boolean' },
      scene: { type: 'number', description: '1-based scene number for revise/delete' },
      instruction: { type: 'string' }, length: { type: 'number' }, preset: { type: 'string', enum: Object.keys(DIRECTIONS) },
      brief: { type: 'object', description: 'intake fields to change: productName, audience, cta, ctaUrl, tone, goal, mustSay, mustAvoid, byline' },
      formats: { type: 'array', items: { type: 'string', enum: ['4x5', '9x16', '1x1'] } } } } } } },
};

/** The conversation so far, for Claude: the last turns before this message (short, newest last). Without it
 *  Nick only saw the current message, so "like I said earlier" or "the second option" meant nothing. */
export function recentChat(p: Project, max = 12) {
  const msgs = p.chat.slice(0, -1).filter((m) => (m.text || '').trim() || m.cards?.length).slice(-max);
  const line = (m: any) => {
    let t = String(m.text || '').replace(/\s+/g, ' ').trim().slice(0, 300);
    if (m.cards?.some((c: any) => c.kind === 'angles') && p.angles?.length) t += ` [offered angles: ${p.angles.map((a, i) => `${i + 1}. ${a.title}`).join('; ')}]`;
    return `${m.role === 'user' ? 'User' : 'Nick'}: ${t || `(${m.cards.map((c: any) => c.kind).join(', ')})`}`;
  };
  return msgs.length ? `Conversation so far (oldest first):\n${msgs.map(line).join('\n')}\n\n` : '';
}

/** They said a word sounds wrong but not how it should sound: ask them, with likely respellings to pick and a box to type their own. Nothing is re-recorded on a guess. */
async function askPronunciation(pid: string, word: string, guesses: any[]) {
  const opts = [...new Set(guesses.map((g) => String(g || '').trim().replace(/\s+/g, '-')).filter(Boolean))].slice(0, 3);
  const form = normalizeForm({ title: `How should the voice say “${word}”?`, description: 'Pick the closest, or type it the way it sounds (stress in capitals). I\'ll re-record the voice with it; the captions keep the real word.', submit: 'Re-record the voice',
    fields: [...(opts.length >= 2 ? [{ id: 'say', label: `How should the voice say ${word}`, type: 'choice', options: opts.map((o) => ({ value: o, label: o })), value: opts[0] }] : []),
      { id: 'own', label: opts.length >= 2 ? 'Or type how it sounds' : `How should the voice say ${word}`, type: 'text', placeholder: opts[0] ? `e.g. ${opts[0]}` : 'e.g. SLAH-lum', value: opts.length >= 2 ? '' : opts[0] || '' }] });
  await post(pid, { role: 'nick', text: `I don't want to guess how you say **${word}**.`, cards: form ? [{ ...form }] : [] });
}

/** A word the voice says wrong: the respelling is sent to the voice engine in place of the word (captions keep the real word), and the voice is recorded again. */
async function fixPronunciation(pid: string, word: string, sayAs: string, jobId: string) {
  const say = sayAs.trim().replace(/\s+/g, '-');
  await updateProject(pid, (pp) => { pp.intake.pronounce = { ...(pp.intake.pronounce || {}), [word.trim()]: say }; pp.audioFile = undefined; pp.audioHash = undefined; });
  const p = await getProject(pid);
  if (p.film?.lines?.length && !p.film?.voiceless && config.elevenKey) {
    const pr = await progress(pid, jobId, 'Fixing the pronunciation');
    await pr.step(`Recording the voice again, saying ${word} as “${say}”`);
    await revoiceFilm(pid, sublog(pr)); await pr.finish('Voice re-recorded');
    await post(pid, { role: 'nick', text: `Re-recorded the voice so it says **${word}** as “${say}”; the film follows the new timing. Play it on the right; if it's still not right, tell me how it should sound.`, replies: ['Render it'] });
    return;
  }
  if (!p.scenes.some((s) => s.vo?.text) || !config.elevenKey) { await post(pid, { role: 'nick', text: `Noted: the voice will say **${word}** as “${say}”. It applies the next time the voice is recorded.` }); return; }
  const pr = await progress(pid, jobId, 'Fixing the pronunciation');
  await pr.step(`Recording the voice again, saying ${word} as “${say}”`);
  try { await voiceAll(pid, sublog(pr)); await pr.finish('Voice re-recorded'); }
  catch (e: any) { await pr.fail(e.message); throw e; }
  await post(pid, { role: 'nick', text: `Re-recorded the voice so it says **${word}** as “${say}”. The captions still read “${word}”. Play it on the right; if it's still not right, tell me how it should sound (“SLAH-lum, like slalom skiing”).`, replies: ['Render it'] });
}

async function interpret(pid: string, text: string, jobId: string) {
  const p = await getProject(pid);
  if (p.kind === 'talk') return interpretTalk(pid, text, jobId);
  if (/\b(library|captures?)\b/i.test(text) && /\b(use|add|include|pull|take|grab)\b|^\/library/i.test(text)) return useLibrary(pid, jobId);
  const quick = rules(text, p);
  let plan: { reply: string; actions: any[] } | null = quick;
  if (!plan && config.anthropicKey) {
    const sk = await projectSkills(pid).catch(() => ({ on: [], available: [] }));
    const skillsInfo = sk.on.length || sk.available.length ? ` Team skills (saved instructions; use_skill / drop_skill / list_skills when the user asks about them): in use: ${sk.on.map((x) => x.name).join(', ') || 'none'}; available: ${sk.available.map((x) => `${x.name} (${x.description.slice(0, 120)})`).join('; ') || 'none'}.` : '';
    const skills = await skillBlock(pid, 'chat', p).catch(() => '');
    plan = await callTool<any>({
      model: config.model, maxTokens: 1500,
      system: `You are Nick, the director inside TrueCut, a tool that turns real product sources into motion-graphics video ads. Map the user's message to actions. Never invent facts. If they ask for something general ("punchier", "more energy"), revise the relevant scenes or restoryboard with that instruction. Anything about the VOICE(S), narrator, accent, a second voice or the music/score → recast with their words as the instruction. A word the voice SAYS wrong (\"the pronunciation of X is wrong\", \"it's pronounced …\", or their answer to \"How should the voice say X\") → pronounce, with word and sayAs, and heard=true only if they said how it sounds; if they did not, heard=false with your best guesses in options, and they will be asked. This changes what the voice engine is sent, not the cast. Never put a pronunciation into recast. Directions: ${Object.entries(DIRECTIONS).map(([k, d]: any) => `${k} (${d.label})`).join(', ')}. Caption styles (set_caption_style): ${Object.entries(CAPTION_STYLES).map(([k, d]) => `${k}: ${d}`).join('; ')}.${ASK_GUIDE}${skillsInfo}${skills}`,
      tool: DECIDE_TOOL,
      content: [{ type: 'text', text: `Stage: ${p.stage}. Direction: ${p.style?.preset}. Length target: ${p.intake.length}s.\nStoryboard:\n${p.scenes.map((s, i) => `${i + 1}. [${s.type}] ${s.vo?.text || ''}`).join('\n') || '(none yet)'}\n\n${recentChat(p)}User: ${text}` }],
    });
  }
  if (!plan) {
    await post(pid, { role: 'nick', text: "Without an AI key I can only do the basics: pick a look, change the length, write the storyboard, or render. Add an Anthropic API key in Settings → API keys to unlock free-form edits.", replies: ['Write the storyboard', 'Render it', 'Try another look'] });
    return;
  }
  if (plan.reply) await post(pid, { role: 'nick', text: plan.reply });
  // a film is revised as a whole by Claude with what they said; only rendering, pronunciation, questions and skills are handled here
  const KEEP = ['render', 'pronounce', 'ask', 'use_skill', 'drop_skill', 'list_skills', 'none'];
  if (p.film?.html && filmEnabled()) {
    if ((plan.actions || []).some((a: any) => !KEEP.includes(a.do))) return directorChat(pid, text, [], jobId);
  }
  let restory = false; let changed = false; let ask = null as ReturnType<typeof normalizeForm>;
  for (const ac of plan.actions || []) {
    if (ac.do === 'ask' && !ask) ask = normalizeForm(ac.form);
    if (ac.do === 'set_length' && ac.length) { await updateProject(pid, (pp) => { pp.intake.length = Math.max(10, Math.min(60, Math.round(ac.length))); }); restory = true; }
    if (ac.do === 'set_brief' && ac.brief) { await updateProject(pid, (pp) => { Object.assign(pp.intake, ac.brief); }); changed = true; }
    if (ac.do === 'set_direction' && ac.preset) { await setDirection(pid, ac.preset, jobId, true); }
    if (ac.do === 'set_caption_style' && ac.captionStyle) await setCaptionStyle(pid, ac.captionStyle);
    if (ac.do === 'revise_scene' && ac.logo) {
      const ids = logoScenes(await getProject(pid)); const pr = await progress(pid, jobId, 'Using the real logo');
      await pr.step(`Redrawing ${ids.length} scene${ids.length === 1 ? '' : 's'} with the logo file`);
      if (programsEnabled() && ids.length) await authorPrograms(pid, sublog(pr), ids, LOGO_RULE).catch((e: any) => pr.fail(e.message));
      await pr.finish('Logo in place'); changed = true; continue;
    }
    if (ac.do === 'match_brand') await matchBrand(pid, ac.instruction || '', jobId);
    if (ac.do === 'use_skill' || ac.do === 'drop_skill' || ac.do === 'list_skills') await skillAction(pid, ac.do, ac.skill);
    if (ac.do === 'propose_angles') { const angles = await proposeAngles(pid); await updateProject(pid, (pp) => { pp.angles = angles; }); await post(pid, { role: 'nick', text: 'Fresh angles:', cards: [{ kind: 'angles' }] }); }
    if (ac.do === 'restoryboard') { if (ac.instruction) await updateProject(pid, (pp) => { pp.intake.mustSay = [pp.intake.mustSay, ac.instruction].filter(Boolean).join(' · '); }); restory = true; }
    if (ac.do === 'delete_scene' && ac.scene) { await updateProject(pid, (pp) => { pp.scenes.splice(ac.scene - 1, 1); pp.audioHash = undefined; }); changed = true; }
    if (ac.do === 'revise_scene' && ac.scene && ac.instruction) {
      const sc = (await getProject(pid)).scenes[ac.scene - 1];
      if (sc) { const pr = await progress(pid, jobId, `Revising scene ${ac.scene}`); await pr.step(ac.instruction); await reviseScene(pid, sc.id, ac.instruction); await pr.finish(`Scene ${ac.scene} revised`); changed = true; }
    }
    if (ac.do === 'recast') { await recast(pid, ac.instruction || text, jobId); }
    if (ac.do === 'pronounce' && ac.word && ac.sayAs && ac.heard) { await fixPronunciation(pid, String(ac.word), String(ac.sayAs), jobId); return; }
    if (ac.do === 'pronounce' && ac.word) { await askPronunciation(pid, String(ac.word), [ac.sayAs, ...(Array.isArray(ac.options) ? ac.options : [])]); return; }
    if (ac.do === 'render') { await render(pid, ac.formats, jobId); return; }
  }
  if (ask) { await post(pid, { role: 'nick', text: '', cards: [{ ...ask }] }); return; }
  if (restory) return writeStory(pid, jobId);
  if (changed) await post(pid, { role: 'nick', text: 'Updated. The preview has the change.', cards: [{ kind: 'storyboard' }], replies: ['Render it', 'Try another look'] });
}

async function useLibrary(pid: string, jobId: string) {
  const ws = (await projectMeta(pid))?.workspaceId;
  const hits = ws ? await suggestForProject(pid, ws) : [];
  if (!hits.length) { await post(pid, { role: 'nick', text: "I couldn't find screenshots of this product in the team Library. Capture some with the TrueCut extension (or upload them on the Library page), then ask me again." }); return; }
  const pr = await progress(pid, jobId, 'Adding shots from the Library');
  await pr.step(`Copying ${Math.min(hits.length, 12)} screenshot${hits.length > 1 ? 's' : ''}`);
  const added = await attachToProject(pid, hits.slice(0, 12).map((h) => h.id), ws!);
  const p = await getProject(pid);
  if (['sources', 'facts', 'questions'].includes(p.stage)) { await pr.step('Reading their numbers and text'); await analyze(pid, sublog(pr)); }
  await pr.finish('Library shots added');
  const flagged = (await getProject(pid)).visuals.filter((v) => added.some((a) => a.visualId === v.id) && !v.use).length;
  await post(pid, { role: 'nick', text: `Added **${added.length}** Library shot${added.length === 1 ? '' : 's'}.${flagged ? ` ${flagged} show personal data, so they're switched off. Turn them on in the Edit bay if that's fine to show.` : ''}${p.scenes.length ? ' Ask me to rework the storyboard if you want them in the video.' : ''}`, cards: [{ kind: 'sources', ids: added.map((a) => a.sourceId) }], replies: p.scenes.length ? ['Rework the storyboard with the new shots'] : [] });
}

/** "loom style", "bubble", "picture in picture"... → a talk layout id. */
export function layoutFrom(t: string): string | null {
  t = t.toLowerCase();
  if (/\b(loom|bubble|screen ?share|screen ?cast|face ?cam)\b/.test(t)) return 'bubble';
  if (/\b(pip|picture[- ]in[- ]picture|small window)\b/.test(t)) return 'pip';
  if (/\b(framed|card layout|podcast card)\b/.test(t)) return 'framed';
  if (/\b(clean|talking head|just (me|him|her|the speaker)|no (graphics|illustrations))\b/.test(t)) return 'clean';
  const m = t.match(/\b(split|overlay)\b/); return m ? m[1] : null;
}

/** Apply a founder-talk template: layout, look, captions, music, length and its skills. Everything stays editable afterwards. */
async function applyTalkTemplate(pid: string, id: string, jobId: string) {
  const tpl = templateById(id); if (!tpl) { await post(pid, { role: 'nick', text: `I don't have a template called “${id}”. Ask for “templates” to see them.` }); return; }
  const names = await useBuiltins(pid, tpl.skills);
  await updateProject(pid, (pp) => {
    pp.talk.layout = tpl.layout; pp.talk.music = tpl.music; pp.talk.mix = undefined; pp.talk.showCaptions = tpl.captions !== 'none'; pp.talk.template = tpl.id;
    pp.style = { ...(pp.style || {}), preset: tpl.direction, captions: tpl.captions }; pp.audioHash = undefined;
    pp.intake.length = tpl.length; pp.talk.instruction = tpl.note;
  });
  await post(pid, { role: 'nick', text: `Using the **${tpl.name}** template: ${tpl.layout} layout, ${DIRECTIONS[tpl.direction]?.label || tpl.direction} look, ${tpl.captions} captions, about ${tpl.length}s${names.length ? `, following ${names.map((n) => `**${n}**`).join(', ')}` : ''}. Re-cutting now. You can still change anything after.` });
  return cutTalk(pid, { length: tpl.length, layout: tpl.layout, music: tpl.music, captions: tpl.captions !== 'none' }, jobId, tpl.note);
}

/** Free-form chat for a founder talk, run as an agent loop on the Claude Agent SDK. Nick can call any editing tool, as many
 *  times as it takes. The tools only record decisions; the same code that runs the deterministic rules carries them out. */
async function talkAgentPlan(pid: string, p: Project, text: string): Promise<{ reply: string; actions: any[] } | null> {
  const actions: any[] = [];
  const beatN = (n: number) => { if (!Number.isInteger(n) || n < 1 || n > p.talk.beats.length) throw new Error(`There is no beat ${n}; the talk has ${p.talk.beats.length}.`); return n; };
  const tools: AgentTool[] = [
    { name: 'get_state', description: 'The current layout, look, captions, music, length and every beat. Call this first if you need to see the talk.', shape: {}, run: () =>
      `Length ${p.talk.duration.toFixed(0)}s (target ${p.intake.length}s). Layout ${p.talk.layout}. Template ${p.talk.template || 'none'}. Look ${p.style?.preset}. Captions ${p.talk.showCaptions === false ? 'off' : 'on'}. Music ${p.talk.music}.\nBeats:\n${p.talk.beats.map((b, i) => `${i + 1}. "${b.headline}" [${b.visual?.kind}]`).join('\n')}` },
    { name: 'list_templates', description: 'The ready-made founder-talk templates (layout, look, captions, music and formats bundled).', shape: {}, run: () => TALK_TEMPLATES.map((x) => `${x.id}: ${x.name}, ${x.tagline} (${x.layout} layout, ~${x.length}s)`).join('\n') },
    { name: 'apply_template', description: 'Apply a template and re-cut the talk with it. Use only when the person asks for a template or a ready-made style. Everything stays editable afterwards.', shape: { template: z.enum(TALK_TEMPLATES.map((x) => x.id) as [string, ...string[]]) }, run: (a) => { actions.push({ do: 'apply_template', template: a.template }); return `Queued: apply the ${a.template} template and re-cut.`; } },
    { name: 'match_brand', description: "Learn the company's own visual language (colours, fonts, shapes, mood) from its site, logo and screenshots and use it as the look, optionally steered by what the person said (\"warmer\", \"feel like a fintech\"). Use when the person talks about their brand, or asks for a look that none of the presets is.", shape: { instruction: z.string().max(400).optional() }, run: (a) => { actions.push({ do: 'match_brand', instruction: a.instruction || '' }); return 'Queued: read the brand and apply its look.'; } },
    { name: 'set_layout', description: `Change how the speaker and graphics are arranged. ${Object.entries(LAYOUT_INFO).map(([k, v]) => `${k}: ${v}`).join(' ')}`, shape: { layout: z.enum(TALK_LAYOUTS as [string, ...string[]]) }, run: (a) => { actions.push({ do: 'set_layout', layout: a.layout }); return `Queued: ${a.layout} layout.`; } },
    { name: 'set_look', description: `Change the visual direction (colours, type, motion). Options: ${Object.entries(DIRECTIONS).map(([k, d]: any) => `${k} (${d.label})`).join(', ')}.`, shape: { direction: z.enum(Object.keys(DIRECTIONS) as [string, ...string[]]) }, run: (a) => { actions.push({ do: 'set_direction', preset: a.direction }); return `Queued: ${a.direction} look.`; } },
    { name: 'set_captions', description: 'Turn captions on or off.', shape: { on: z.boolean() }, run: (a) => { actions.push({ do: 'set_captions', captions: a.on }); return `Queued: captions ${a.on ? 'on' : 'off'}.`; } },
    { name: 'set_noise', description: "Clean the speaker's voice: remove background noise (room tone, fans, traffic, chatter) and level the volume. Use when the person says the voice is not clear, noisy, echoey or quiet. 'strong' removes more, 'auto' is the normal setting, 'off' leaves the original. The words and the voice itself never change.", shape: { level: z.enum(['off', 'auto', 'strong']) }, run: (a) => { actions.push({ do: 'set_noise', noise: a.level }); return `Queued: noise reduction ${a.level}.`; } },
    { name: 'set_music', description: 'Change the music bed under the founder\'s voice. The voice itself is never replaced.', shape: { music: z.enum(['lofi', 'piano', 'ambient', 'cinematic', 'bright', 'none']) }, run: (a) => { actions.push({ do: 'set_music', music: a.music }); return `Queued: ${a.music} music.`; } },
    { name: 'revise_beat', description: 'Redraw one beat\'s headline and illustration with an instruction ("make it a bar chart", "shorter headline"). Facts must come from what the speaker said.', shape: { beat: z.number().int(), instruction: z.string().min(2).max(400) }, run: (a) => { beatN(a.beat); actions.push({ do: 'revise_scene', scene: a.beat, instruction: a.instruction }); return `Queued: redraw beat ${a.beat}.`; } },
    { name: 'delete_beat', description: 'Remove one beat from the talk.', shape: { beat: z.number().int() }, run: (a) => { beatN(a.beat); actions.push({ do: 'delete_scene', scene: a.beat }); return `Queued: delete beat ${a.beat}.`; } },
    { name: 'recut', description: 'Re-edit the whole talk from the recording with an instruction ("start with the tribal knowledge bit", "more energy", "drop the intro"), optionally to a new length in seconds.', shape: { instruction: z.string().max(500).optional(), length: z.number().int().min(10).max(180).optional() }, run: (a) => { if (a.length) actions.push({ do: 'set_length', length: a.length }); actions.push({ do: 'restoryboard', instruction: a.instruction || '' }); return 'Queued: re-cut.'; } },
    { name: 'list_skills', description: 'The team skills in use on this project and the ones available.', shape: {}, run: () => { actions.push({ do: 'list_skills' }); return 'Queued: list the skills in chat.'; } },
    { name: 'use_skill', description: 'Follow a team skill (a saved format or house style) from now on in this project.', shape: { name: z.string() }, run: (a) => { actions.push({ do: 'use_skill', skill: a.name }); return `Queued: use ${a.name}.`; } },
    { name: 'drop_skill', description: 'Stop following a team skill on this project.', shape: { name: z.string() }, run: (a) => { actions.push({ do: 'drop_skill', skill: a.name }); return `Queued: drop ${a.name}.`; } },
    { name: 'ask_user', description: 'Ask the person to decide with real controls in the chat: option cards (choice/multi), slider, colour swatches, toggle, text. Use it instead of asking in prose when a choice is theirs or the request is too vague. Give defaults. One form per turn; after calling it, stop and wait for their answer.', shape: { title: z.string(), description: z.string().optional(), submit: z.string().optional(), fields: z.array(z.object({ id: z.string().optional(), label: z.string(), hint: z.string().optional(), type: z.enum(['choice', 'multi', 'text', 'slider', 'color', 'toggle']), options: z.array(z.object({ value: z.string(), label: z.string().optional(), description: z.string().optional(), swatch: z.string().optional() })).optional(), min: z.number().optional(), max: z.number().optional(), step: z.number().optional(), unit: z.string().optional(), value: z.any().optional(), placeholder: z.string().optional() })).min(1).max(4) }, run: (a) => { const f = normalizeForm(a); if (!f) return 'That form had nothing askable (choices need 2+ options). Rewrite it or ask in plain text.'; if (actions.some((x) => x.do === 'ask')) return 'Only one form per turn.'; actions.push({ do: 'ask', form: a }); return 'Queued: the form will appear in chat. Stop and wait for the answer.'; } },
    { name: 'render', description: 'Render the final video files. Only when the person asks to render or export.', shape: { formats: z.array(z.enum(['9x16', '4x5', '1x1'])).optional() }, run: (a) => { actions.push({ do: 'render', formats: a.formats }); return 'Queued: render.'; } },
  ];
  const skills = await skillBlock(pid, 'chat', p).catch(() => '');
  const system = `You are Nick, the video editor inside TrueCut. This project is a FOUNDER TALK: a real recording cut into a short with an illustrated panel per beat. You edit by calling tools; the edits run after you finish. Work freely: use as many tools as the request needs (for example change the layout, look and captions together), and ask nothing unless the request is truly unclear or a choice is genuinely theirs; when you do ask, call ask_user so they get buttons, cards, sliders or swatches instead of a typed question (one form per turn, then stop and wait). "Beat N" and "scene N" mean the same thing. Never invent facts, numbers or quotes: everything on screen comes from what the speaker said. The speaker's own voice is never replaced or re-voiced. Reply in one or two short, friendly sentences saying what you did; do not list the tools.${skills}`;
  const prompt = `Current talk: ${p.talk.duration.toFixed(0)}s (target ${p.intake.length}s), layout ${p.talk.layout}, look ${p.style?.preset}.\nBeats:\n${p.talk.beats.map((b, i) => `${i + 1}. "${b.headline}" [${b.visual?.kind}]`).join('\n')}\n\n${recentChat(p)}User: ${text}`;
  try {
    const r = await runAgent({ system, prompt, tools, operation: 'nick-agent', maxTurns: 8 });
    return { reply: r.text, actions };
  } catch (e: any) {
    if (e instanceof UserFacingError && e.code === 'agent_failed') { console.error('[nick-agent] falling back:', e.message); return null; }
    throw e;
  }
}

async function interpretTalk(pid: string, text: string, jobId: string) {
  const p = await getProject(pid);
  if (!p.talk.beats.length) { await post(pid, { role: 'nick', text: 'Fill in the brief above and hit **Cut it**: I need the speaker and the length before I edit.' }); return; }
  const t = text.trim().toLowerCase();
  // the founder's voice is never replaced: answer requests to re-voice / dub / add a narrator
  if (/\b(voice ?over|re-?voice|dub|narrat|ai voice|different voice|another voice|new voice|\/voice)\b/.test(t) && !/music|bed|score/.test(t)) {
    await post(pid, { role: 'nick', text: "In founder talks the audio is always the founder's own recorded voice. I never replace, re-voice or add a synthetic narrator to it. I can change the music bed under it (lo-fi, piano, ambient, cinematic, bright, or none), the cut, the captions or the look.", replies: ['Music: piano', 'Music: none', 'Render it'] });
    return;
  }
  const noise = /\b(noise|noisy|denoise|background (sound|noise|chatter|hum)|hiss|echo|echoey|muffled|(voice|audio) (is |was )?(not|isn'?t) (clear|clean)|clean (up )?(the )?(voice|audio|sound)|clearer voice|can'?t hear)\b/.test(t);
  if (noise) {
    const cur = p.talk.denoise || 'auto';
    const lvl = /\b(off|original|raw|no (noise|denoise)|don'?t|disable)\b/.test(t) ? 'off' : /\b(less|gentler|lighter|softer|thin|watery|robotic|tinny)\b/.test(t) ? (cur === 'strong' ? 'auto' : 'off') : 'strong';
    await cleanVoiceTurn(pid, lvl, jobId); return;
  }
  const mus = t.match(/^(?:\/music|music:?|use)\s+(lo-?fi|piano|ambient|cinematic|bright|none|no music)\b/);
  if (mus) {
    const g = mus[1].replace('lo-fi', 'lofi').replace('no music', 'none');
    await updateProject(pid, (pp) => { pp.talk.music = g; pp.talk.mix = undefined; });
    const pr = await progress(pid, jobId, 'Re-scoring the bed'); await pr.step(g === 'none' ? 'Founder voice only' : `A quiet ${g} bed under the founder's voice`); await buildProxiesFresh(pid, sublog(pr)); await pr.finish('Bed updated');
    await post(pid, { role: 'nick', text: g === 'none' ? 'Music off. It\'s just the founder now.' : `Switched the bed to **${g}**, kept low under the founder's voice.`, cards: [{ kind: 'edit' }], replies: ['Render it'] });
    return;
  }
  let plan = rules(text, p);
  if (/^\/templates?$|\b(what|which|show|list)\b.*\btemplates\b/.test(t)) { await post(pid, { role: 'nick', text: `Templates for founder talks: ${TALK_TEMPLATES.map((x) => `**${x.name}** (${x.tagline})`).join('; ')}. Say “use the loom template” (or any name), or ask me for a layout or look directly.`, replies: ['Use the Loom walkthrough template', 'Use the Hot take template'] }); return; }
  const tplHit = templateFrom(t); if (tplHit) { await applyTalkTemplate(pid, tplHit.id, jobId); return; }
  const lay = layoutFrom(t); if (!plan && lay && /\b(layout|switch|use|try|make|show|put|loom|bubble)\b/.test(t)) plan = { reply: '', actions: [{ do: 'set_layout', layout: lay }] };
  if (!plan && /captions? (on|off)|(show|hide|add|remove) captions/.test(t)) plan = { reply: '', actions: [{ do: 'set_captions', captions: /on|show|add/.test(t) }] };
  if (!plan && sdkEnabled()) plan = await talkAgentPlan(pid, p, text);
  if (!plan && config.anthropicKey) plan = await callTool<any>({
    model: config.model, maxTokens: 1500,
    system: `You are Nick, the editor inside TrueCut. This project is a FOUNDER TALK: a real recording cut into a short with an illustrated panel per beat. Map the user's message to actions. "scene N" means beat N. restoryboard = re-edit the whole cut with the instruction (e.g. "start with the tribal knowledge bit", "more energy", "drop the intro"). revise_scene = redraw one beat's headline/illustration. set_layout (${TALK_LAYOUTS.join(' | ')}): ${Object.entries(LAYOUT_INFO).map(([k, v]) => `${k} = ${v}`).join(' ')} Templates (apply_template, only when the user asks for a template or a ready-made style): ${TALK_TEMPLATES.map((x) => `${x.id} = ${x.tagline}`).join('; ')}. Without a template you have full freedom: change the layout, look, captions, music, cut and individual beats as the user asks. Directions: ${Object.keys(DIRECTIONS).join(', ')}. HOW TO DECIDE THE LOOK: read what the person asks for and the kind of visual they describe, then pick. A named style or ready-made look means a template or direction. Their own company, brand or a feel no preset matches means match_brand, then draw in that language. A specific picture or idea that no tool kind covers means a freehand custom visual. Mix freely. Always start from what the person asked for and the picture that would explain it; use a library block only when it draws exactly that picture, and draw it freehand otherwise. Never default to a template just because it exists.${ASK_GUIDE}`,
    tool: DECIDE_TOOL,
    content: [{ type: 'text', text: `Length now: ${p.talk.duration.toFixed(0)}s (target ${p.intake.length}s). Layout: ${p.talk.layout}. Look: ${p.style?.preset}.\nBeats:\n${p.talk.beats.map((b, i) => `${i + 1}. "${b.headline}" [${b.visual?.kind}]`).join('\n')}\n\n${recentChat(p)}User: ${text}` }],
  });
  if (!plan) { await post(pid, { role: 'nick', text: 'Without an AI key I can change the length, layout, look and captions, or render. Add an Anthropic API key in Settings → API keys for free-form edits.', replies: ['Render it', 'Switch to overlay layout', 'Make it shorter'] }); return; }
  if (plan.reply) await post(pid, { role: 'nick', text: plan.reply });
  let recut = null as { brief: any; note: string } | null; let changed = false; let relayout = false; let noiseMsg = ''; let ask = null as ReturnType<typeof normalizeForm>;
  for (const ac of plan.actions || []) {
    if (ac.do === 'ask' && !ask) ask = normalizeForm(ac.form);
    if (ac.do === 'set_length' && ac.length) recut = { brief: { ...(recut?.brief || {}), length: ac.length }, note: recut?.note || '' };
    if (ac.do === 'restoryboard') recut = { brief: recut?.brief || {}, note: ac.instruction || '' };
    if (ac.do === 'set_direction' && ac.preset) await setDirection(pid, ac.preset, jobId, true);
    if (ac.do === 'apply_template' && ac.template) { await applyTalkTemplate(pid, ac.template, jobId); return; }
    if (ac.do === 'match_brand') { await matchBrand(pid, ac.instruction || '', jobId); relayout = false; changed = true; }
    if (ac.do === 'set_layout' && ac.layout) { await updateProject(pid, (pp) => { pp.talk.layout = ac.layout; }); relayout = true; }
    if (ac.do === 'set_captions') { await updateProject(pid, (pp) => { pp.talk.showCaptions = !!ac.captions; }); changed = true; }
    if (ac.do === 'set_noise' && ac.noise) { await updateProject(pid, (pp) => { pp.talk.denoise = ac.noise; pp.talk.mix = undefined; }); relayout = true; noiseMsg = ac.noise; }
    if (ac.do === 'set_music' && ac.music) { await updateProject(pid, (pp) => { pp.talk.music = ac.music; pp.talk.mix = undefined; }); relayout = true; }
    if (ac.do === 'list_skills' || ac.do === 'use_skill' || ac.do === 'drop_skill') await skillAction(pid, ac.do, ac.skill);
    if (ac.do === 'set_brief' && ac.brief) { await updateProject(pid, (pp) => { Object.assign(pp.intake, ac.brief); }); }
    if (ac.do === 'delete_scene' && ac.scene) { await updateProject(pid, (pp) => { pp.talk.beats.splice(ac.scene - 1, 1); }); changed = true; }
    if (ac.do === 'revise_scene' && ac.scene && ac.instruction) { const pr = await progress(pid, jobId, `Redrawing beat ${ac.scene}`); await pr.step(ac.instruction); await reviseBeat(pid, ac.scene - 1, ac.instruction); await pr.finish(`Beat ${ac.scene} redrawn`); changed = true; }
    if (ac.do === 'render') { await render(pid, ac.formats, jobId); return; }
  }
  if (ask) { await post(pid, { role: 'nick', text: '', cards: [{ ...ask }] }); return; }
  if (recut) return cutTalk(pid, recut.brief, jobId, recut.note);
  if (noiseMsg) { await cleanVoiceTurn(pid, noiseMsg as any, jobId); return; }
  if (relayout) { const pr = await progress(pid, jobId, 'Re-framing the speaker'); await pr.step(`Switching to the ${(await getProject(pid)).talk.layout} layout`); await buildProxies(pid, sublog(pr)); await pr.finish('Layout switched'); changed = true; }
  if (changed) await post(pid, { role: 'nick', text: 'Updated. The monitor has the change.', cards: [{ kind: 'edit' }], replies: ['Render it', 'Try another look'] });
}

/** Rebuild the speaker's audio with a different noise-reduction level and refresh the preview. */
async function cleanVoiceTurn(pid: string, level: 'off' | 'auto' | 'strong', jobId: string) {
  await updateProject(pid, (pp) => { pp.talk.denoise = level; pp.talk.mix = undefined; });
  const pr = await progress(pid, jobId, level === 'off' ? 'Using the original audio' : 'Cleaning the voice');
  await pr.step(level === 'off' ? 'Noise reduction off' : level === 'strong' ? 'Removing background noise firmly, then levelling the volume' : 'Removing background noise, then levelling the volume');
  await buildProxiesFresh(pid, sublog(pr)); await pr.finish(level === 'off' ? 'Original audio' : 'Voice cleaned');
  await post(pid, { role: 'nick', text: level === 'off' ? "Noise reduction is off, so you're hearing the original recording." : level === 'strong' ? "Cleaned the voice firmly: background noise is removed and the volume is levelled. The words are untouched. If it sounds thin or watery, say \"less noise reduction\"." : "Cleaned the voice: background noise is reduced and the volume is levelled. If it's still noisy, say \"more noise reduction\".", cards: [{ kind: 'edit' }], replies: level === 'strong' ? ['Less noise reduction', 'Render it'] : ['More noise reduction', 'Render it'] });
}

async function recast(pid: string, instruction: string, jobId: string) {
  const pr = await progress(pid, jobId, 'Recasting');
  await pr.step(instruction ? `“${instruction.slice(0, 80)}”` : 'Choosing a different cast');
  await castVoices(pid, sublog(pr), instruction);
  await pr.finish('Recast');
  const c = (await getProject(pid)).cast;
  await post(pid, { role: 'nick', text: c.members.length ? `New cast: **${c.members.map((m) => `${m.name}${c.members.length > 1 ? ` (${m.role})` : ''}`).join(' + ')}**. ${c.why}` : "I couldn't reach the voice library just now.", cards: c.members.length ? [{ kind: 'cast' }] : [], replies: ['Render it', 'Try a different voice'] });
}

/** Cheap deterministic intents (work without an AI key). */
function rules(text: string, p: Project): { reply: string; actions: any[] } | null {
  const t = text.trim().toLowerCase();
  if (/^\/skills$|^(which|what) skills\b/.test(t)) return { reply: '', actions: [{ do: 'list_skills' }] };
  const sk = t.match(/^\/skill\s+(off\s+)?([\w-]+)$/) || t.match(/^(?:use|apply|follow)\s+(?:the\s+)?([\w-]+)\s+skill$/) || t.match(/^(drop|remove|stop using)\s+(?:the\s+)?([\w-]+)\s+skill$/);
  if (sk) { const off = /^\/skill\s+off|^(drop|remove|stop)/.test(t); return { reply: '', actions: [{ do: off ? 'drop_skill' : 'use_skill', skill: sk[sk.length - 1] }] }; }
  if (/^\/brand\b/.test(t) || /\b(match|use|follow|read|learn)\b.{0,25}\b(our|my|their|the company'?s?|the brand'?s?)\b.{0,12}\b(brand|visual language|look and feel|identity)\b/.test(t)) return { reply: '', actions: [{ do: 'match_brand', instruction: t.replace(/^\/brand\s*/, '') }] };
  // "the logo doesn't match": redrawing the brand's look will not fix a logo that was never the real one. With a real logo on file, redraw the scenes that show it with that file; without one, say so and ask for it.
  if (p.scenes.length && SAYS_LOGO.test(t) && /\b(not|n'?t|wrong|off|different|incorrect|fake|bad|doesn'?t|do not|don'?t)\b.{0,30}\b(match|right|real|correct|look|logo)\b|\b(wrong|incorrect|fake|not (the )?real)\b/.test(t)) {
    const lg = p.visuals.find((v) => v.id === p.intake.logoVisual && v.kind === 'logo') || p.visuals.find((v) => v.kind === 'logo' && v.use);
    if (!lg) return { reply: "You're right: I couldn't find this brand's logo on the site, so the scenes show a drawn imitation of it. Drop the logo file here (PNG, JPG, or SVG exported as PNG) and I'll use it exactly as it is, in the reveal and the end card.", actions: [] };
    return { reply: '', actions: [{ do: 'revise_scene', scene: 0, instruction: LOGO_RULE, logo: true }] };
  }
  const cap = captionStyleFrom(t);
  if (cap && !/\b(on|off)\b/.test(t)) return { reply: '', actions: [{ do: 'set_caption_style', captionStyle: cap }] };
  const dir = directionFrom(t);
  if (dir) return { reply: '', actions: [{ do: 'set_direction', preset: dir }] };
  if (/^(try )?another look$/.test(t)) { const keys = Object.keys(DIRECTIONS).filter((k) => k !== p.style?.preset); return { reply: '', actions: [{ do: 'set_direction', preset: keys[Math.floor(Math.random() * keys.length)] }] }; }
  const len = t.match(/\b(\d{2})\s*(?:s|sec|secs|seconds)\b/);
  if (len && /\b(cut|make|version|long|length|shorter|longer)\b/.test(t)) return { reply: `Re-cutting it to ${len[1]} seconds.`, actions: [{ do: 'set_length', length: Number(len[1]) }] };
  if (/^\/shorter$|^make it shorter$/.test(t)) return { reply: `Tightening it to ${Math.max(15, p.intake.length - 10)} seconds.`, actions: [{ do: 'set_length', length: Math.max(15, p.intake.length - 10) }] };
  if (/^\/?render( it)?\.?$/.test(t)) return { reply: '', actions: [{ do: 'render' }] };
  if (/^\/?(write|redo) (the )?storyboard\.?$/.test(t)) return { reply: '', actions: [{ do: 'restoryboard' }] };
  if (/^\/angles$|^new angles$/.test(t)) return { reply: '', actions: [{ do: 'propose_angles' }] };
  const vname = t.match(/^\/voice\s+(.+)$/); if (vname) return { reply: '', actions: [{ do: 'recast', instruction: `Use the voice named "${vname[1]}" as the narrator.` }] };
  if (/^(try )?(a )?different voice$/.test(t)) return { reply: '', actions: [{ do: 'recast', instruction: 'Try a clearly different narrator voice from the current one.' }] };
  if (/^(use )?(a )?(single|one) voice$/.test(t)) return { reply: '', actions: [{ do: 'recast', instruction: 'Use a single narrator for every line.' }] };
  if (t === 'try again') return { reply: '', actions: [{ do: p.scenes.length ? 'restoryboard' : 'propose_angles' }] };
  return null;
}
