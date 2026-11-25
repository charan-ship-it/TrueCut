// AI layer (Anthropic Claude): analyse sources → facts/visuals/questions; write brief + storyboard;
// revise a single scene. Every call uses a forced tool so output is structured JSON.
// Without an API key, deterministic fallbacks keep the product usable (lower quality, still fact-safe).
import fs from 'node:fs';
import { config } from '@truecut/config';
import { getProject, newId, updateProject } from '@truecut/db';
import { projectPath } from '@truecut/storage';
import { corpus } from '../sources/corpus';
import { toJpeg } from '../render/media';
import { verifyFact, numbersIn, checkScenes } from '@truecut/shared/facts';
import type { Fact, Project, Question, Scene, Visual } from '@truecut/shared/types';
import { SCENE_TYPES } from '@truecut/engine/timeline.js';
import { sanitizeProgram } from '@truecut/engine/program.js';
import { wrongProduct } from '../design/pictures';
import { programsEnabled, authorPrograms, MAX_PROGRAMS } from '../design/program';
import { sanitizeMarkup } from '@truecut/engine/talk.js';
import { timed } from '../system/log';
import { DESIGN_PROCESS, DESIGN_CRAFT, DESIGN_PLAYBOOK, EXEMPLARS, critiqueDrawings } from '../design/craft';
import { projectLayout } from '@truecut/shared/compose';
import { briefBlock, knownFromBrief } from '../director/brief';

type Log = (msg: string, pct?: number) => void;

export const SCENE_SPEC = `
Scene library: building blocks (type → props), for when a block draws exactly the picture you found. "custom" is NOT a fallback, it is your main tool for the hook, the central explanation and the payoff. Strings are short. All numbers MUST come from approved facts.
- stat: { kicker: "SOURCE · CONTEXT label", value: integer, label: "what the number counts", chips: [{value: integer, label}] (0-3), source: "where it came from", rows?: [{title, meta, status}] (0-2 real records shown faintly behind) }
- headline: { lines: ["≤22 chars", ...] (1-3 lines), image?: visualId (screenshot shown tilted behind), markerLabel?: "idea" }
- bars: { kicker, value: integer, barsLabel: "Grouped by …", bars: [{label, value: number}] (1-4), tagline: "≤26 chars" }
- reveal: { image?: visualId (character/product/logo), shape?: "circle"|"square", title: "Meet X." , highlight: "word to colour", subtitle: "≤34 chars", orbit: ["3-5 short verbs/phrases about what it does"] }
- card: { kicker, tag?, title: "a real record title", pills: [{label, tone: "good"|"accent"|"warn"|"neutral"}] (0-3), body?, note?, meta?: [{label, value}] (0-3), gauge?: {value, max, label}, image?: visualId }
- wall: { kicker, items: [{title, meta, status, tag?}] (4-9 real items), featured: {title, meta, tag?} }
- selector: { title, groupLabel, options: ["2-4 options"], selected: index, note, checksLabel?, checksTotal?, checks?: [{label, on: boolean}], listTitle?, listMeta?, list?: [{title, meta}] (0-5) }
- document: { tabs?: [..], meta, badgeBefore, badgeAfter, title, lines: ["1-3 real lines that type out"], highlights?: ["words in lines to colour"], chip?: {label}, chipsLabel?, chips?: [..], image?: visualId }
- action: { button: "Approve", done: "Approved", label: "what happened", images: [visualId] (0-3) }
- quote: { context: "Call · Acme × Globex", speaker: "Name, Role", time?: "14:32", quote: "VERBATIM line from a source", before?: {speaker, time, text} }
- screen: { image: visualId (REQUIRED), kicker, title: "≤34 chars", focus?: {x,y,w,h} normalised 0-1 region to zoom into, callout: "≤40 chars label for that region" }
- kinetic: { words: ["2-6 short phrases, 1-3 words each, slammed one per beat"], kicker?: "small label" }
- split: { image: visualId (REQUIRED), kicker, title: "≤34 chars", body?: "≤90 chars" }
- list: { kicker?, title: "≤30 chars", items: ["3-5 items, ≤28 chars each"] | [{title, meta}], marker?: "number"|"check"|"dot" }
- compare: { kicker?, left: {label: "Before/old way", items: ["≤4 short items"]}, right: {label: "With <product>", items: ["≤4 short items"]} }
- custom: { html: "<svg viewBox='0 0 1080 1080'>…</svg>" (or plain HTML) with a <style> block of CSS @keyframes } → FREEHAND: when no scene above fits the idea, DRAW the scene yourself in this company's own visual language (see the brand block). Rules: design in a 1080×1080 viewBox, centred with 70px margins (it is centred in taller frames); use the theme colours via var(--a) accent, var(--a2), var(--cr) ink, var(--bg), var(--card), var(--mu), var(--ln); animate with CSS keyframes (animation: name .8s ease-out both; animation-delay: .3s) so it builds in step with the voice line; one clear idea, plain shapes, a few big labels (≤24 chars, large type), at most ~6000 characters; NO scripts, handlers, links or external images (a real screenshot may be used as <img data-asset="visualId">). Any number or name drawn must come from an approved fact. Use it when it explains the idea better than a template (a diagram, a custom metaphor, how things connect), and use a template scene when one fits well.
- end: { image?: visualId, shape?, wordmark: "product name", tagline: "≤40 chars", cta: "button text", url?: "domain", byline?: "by Company" }
Durations are automatic (from the voice line). Scene type guidance:
${Object.entries(SCENE_TYPES).filter(([k]) => k !== 'program').map(([k, v]: any) => `  · ${k} — ${v.desc}`).join('\n')}
`;

const RULES = `
Creative rules (non-negotiable):
1. NO FAKE DATA. A 'stat' or 'bars' scene needs a real positive number from an approved fact — if the sources have no strong number, open with a headline, quote or screen instead. Every number, name, title, quote and claim on screen or in the voice must come from the approved facts or the source text. Never invent metrics, customers, testimonials, results or prices. If you lack a number, use words, not a made-up figure. List the fact ids each scene uses in "facts".
2. Problem before product: open on a hook built from a real number or a sharp real line; land the pain; THEN the reveal (once, roughly 25-40% in), then show how it works with real records, then the end card (always last).
3. One spoken line per scene, usually 4-9 words (never more than 12), conversational, written for the ear. Numbers as digits (the voice engine reads them). Caption = the same line unless digits help (caption optional).
4. Show, don't list features: each "how it works" scene shows ONE real artefact (a record, a document, a screen region) from the sources/visuals.
5. Use the real visuals by id. Prefer screenshots for card/document/headline backplates and screen zooms. Never reference a visual id that is not listed.
6b. People & permission: never present placeholder, sample or mock data (names like "Sarah Chen", "Acme", lorem ipsum, fixture records) as real. Do not show real third-party people's names or quotes (clients, prospects, customers) unless the customer's answers explicitly grant permission — the brand's own team and founders are fine.
6. Respect the brand: use the customer's product name, CTA and tone. Do not promise capabilities flagged as risks or not in the facts.
7. Pacing — HARD LIMIT: the narrator reads ~2.4 words/second and every scene has a minimum on-screen time (~2.5-3.5s), so total spoken words across ALL scenes must be ≤ 2.0 × target seconds (30s → ≤ 60 words, 15s → ≤ 30, 45s → ≤ 90), and the scene count is capped: 15s → 4 scenes (5 at most), 30s → 7-8 scenes, 45s → 10-11 scenes, 60s → 13-14. Most lines are 4-9 words; some scenes can be silent (vo: \"\").
8. "status" (optional) is a 2-5 word live status line shown in the HUD after the reveal, e.g. "Scoring 457 ideas".
`;

/** The scene menu Nick sees. With programs on, "program" replaces the old freehand "custom": the scene is drawn by its own step, with the art direction, the real assets and a look-and-fix loop. */
export function sceneSpec(): string {
  if (!programsEnabled()) return SCENE_SPEC;
  return SCENE_SPEC
    .replace(/"custom" is NOT a fallback, it is your main tool for the hook, the central explanation and the payoff\./, '"program" is your main tool: use it for the hook, the central explanation, the payoff and most scenes in between (at most ' + MAX_PROGRAMS + ' per film). Use a block only when it draws exactly the picture you found, and keep the reveal and the end card as blocks.')
    .replace(/^- custom: .*$/m, '- program: { idea: "the ONE picture that makes this line obvious with the sound off, drawn from THIS company\'s own world: objects, layout, what moves on which spoken word, the end state that holds (2-3 concrete sentences)", assets?: {"name": visualId} (0-3 real visuals that carry the idea: the logo, a screenshot, a person), text?: ["every word/number that will be on screen"] } → the scene is written as a small animated web program by a motion designer who is shown your idea, the brand language and the assets. Do NOT write the drawing yourself and do not put html here. The idea must be specific to the company and must not be a generic diagram of boxes and arrows.')
    .replace(/^ {2}· custom — .*$/m, '  · program — ' + (SCENE_TYPES as any).program.desc);
}

/** The storyboard tool, with "program" selectable (and "custom" retired) when programs are on. */
function storyTool() {
  if (!programsEnabled()) return STORY_TOOL;
  const t: any = JSON.parse(JSON.stringify(STORY_TOOL));
  t.input_schema.properties.scenes.items.properties.type.enum = Object.keys(SCENE_TYPES).filter((k) => k !== 'custom');
  return t;
}

export { callTool } from '../system/claude';
import { callTool } from '../system/claude';
import { MissingKey } from '../system/errors';
import { chooseSkills, skillBlock } from '../skills/skills';
import { brandBlock } from '../brand/language';

async function imageBlocks(p: Project, max = 8) {
  const pick = p.visuals.filter((v) => v.use).slice(0, max);
  const blocks: any[] = [];
  for (const v of pick) {
    try {
      const prev = projectPath(p.id, `assets/_ai_${v.id}.jpg`);
      if (!fs.existsSync(prev)) await toJpeg(projectPath(p.id, v.file), prev, 1280, 5);
      blocks.push({ type: 'text', text: `Visual ${v.id} (${v.kind}, ${v.w}x${v.h}, from ${v.origin}):` });
      blocks.push({ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: fs.readFileSync(prev).toString('base64') } });
    } catch {}
  }
  return blocks;
}

// ───────────────────────── analyse ─────────────────────────
const ANALYZE_TOOL = {
  name: 'record_analysis',
  description: 'Record what the sources prove about the product, the usable visuals, and the questions to ask the customer.',
  input_schema: {
    type: 'object', required: ['product', 'facts', 'visuals', 'questions'],
    properties: {
      product: { type: 'object', properties: {
        name: { type: 'string' }, company: { type: 'string' }, oneLiner: { type: 'string' }, category: { type: 'string' },
        audience: { type: 'string' }, problem: { type: 'string' }, howItWorks: { type: 'array', items: { type: 'string' } },
        differentiator: { type: 'string' }, suggestedAccent: { type: 'string', description: 'hex brand colour if evident' },
        tone: { type: 'string' }, risks: { type: 'array', items: { type: 'string' }, description: 'claims that look unverified, outdated or roadmap-only' } } },
      facts: { type: 'array', description: '15-40 atomic, checkable facts', items: { type: 'object', required: ['statement', 'quote', 'kind'], properties: {
        statement: { type: 'string', description: 'plain restatement' }, value: { type: ['string', 'number', 'null'] },
        kind: { type: 'string', enum: ['metric', 'feature', 'claim', 'quote', 'example', 'other'] },
        quote: { type: 'string', description: 'EXACT verbatim excerpt copied from the source text (8-200 chars). Must be findable by string search.' },
        sourceId: { type: 'string' }, where: { type: 'string', description: 'page URL or file path' } } } },
      visuals: { type: 'array', items: { type: 'object', required: ['id', 'description'], properties: {
        id: { type: 'string' }, description: { type: 'string' }, bestFor: { type: 'string', description: 'which scene type it suits' },
        focus: { type: ['object', 'null'], properties: { x: { type: 'number' }, y: { type: 'number' }, w: { type: 'number' }, h: { type: 'number' } }, description: 'normalised 0-1 box of the most telling region' },
        kind: { type: 'string', enum: ['screenshot', 'image', 'logo', 'avatar'] },
        usable: { type: 'boolean', description: 'false when the picture shows a DIFFERENT product or company than the one this video is about (a library capture mislabelled with this site, another brand\'s hero), or is unrelated. It is then never put in the video.' } } } },
      questions: { type: 'array', description: '3-7 questions only the customer can answer (audience, goal, proof they can share, offer, what to avoid…)', items: { type: 'object', required: ['question'], properties: {
        question: { type: 'string' }, why: { type: 'string' }, suggested: { type: 'string', description: 'best-guess default answer' } } } },
    },
  },
};

export async function analyze(pid: string, log: Log) {
  const p = await getProject(pid);
  const text = corpus(p);
  if (!text.trim() && !p.visuals.length) throw new Error('Add at least one source first.');
  let out: any;
  if (config.anthropicKey) {
    log('Reading sources with Claude…', 15);
    const imgs = await imageBlocks(p);
    out = await callTool<any>({
      model: config.model, maxTokens: 16000,
      system: `${p.intake.request ? 'The customer already wrote a brief (it is the first source below, and their intake answers are known). Ask 0 to 3 questions, ONLY about what a good video still needs and neither the brief nor the sources say: never about length, formats, tone, the call to action or the voice when the brief states them, and return an empty questions list when nothing important is missing. ' : ''}You are a senior B2B product marketer and a strict fact-checker preparing a motion-graphics video ad. Read the sources and extract only what they actually prove. Ignore mock, sample, fixture and test data — it is not proof. If sources quote named clients or customers, add a question asking whether we have permission to show them. Quotes must be copied character-for-character from the source text so they can be string-matched. Prefer concrete numbers, named features, real records (titles, items, names that appear in screenshots/text) and verbatim customer or founder lines. Describe each visual and where its most telling region is.`,
      tool: ANALYZE_TOOL,
      content: [{ type: 'text', text: `${p.intake.request ? `KNOWN FROM THE BRIEF (do not ask again): ${JSON.stringify(knownFromBrief(p))}\n\n` : ''}Project: ${p.name}\nVisual ids available: ${p.visuals.map((v) => `${v.id} (${v.kind}, ${v.origin})`).join('; ') || 'none'}\n\nSOURCES:\n${text}` }, ...imgs,
        { type: 'text', text: 'Now call record_analysis. Facts: atomic, quote verbatim. Include metrics shown in screenshots as facts too, with quote = the exact text visible in the screenshot and where = the visual id.' }],
    });
  } else {
    log('No Anthropic API key (Settings → API keys): using the rule-based extractor', 15);
    out = heuristicAnalysis(p, text);
  }
  log('Checking every fact against the sources…', 80);
  await updateProject(pid, (pp) => {
    const shotText = (out.facts || []).filter((f: any) => pp.visuals.some((v) => v.id === f.where)).map((f: any) => f.quote).join('\n');
    pp.product = out.product || {};
    const keep = pp.facts.filter((f) => f.id.startsWith('u')); // user-added facts survive re-analysis
    pp.facts = [...keep, ...(out.facts || []).map((f: any): Fact => {
      const fact: Fact = { id: 'f' + newId().slice(0, 6), statement: String(f.statement || ''), value: f.value ?? null, kind: f.kind || 'claim', quote: String(f.quote || ''), sourceId: f.sourceId, where: f.where, status: 'needs-check', approved: true };
      const fromShot = pp.visuals.some((v) => v.id === f.where);
      fact.status = fromShot ? 'needs-check' : verifyFact(fact, text);
      if (!fromShot && fact.status !== 'verified') fact.approved = false; // text claims we could not find word-for-word stay out until a human approves them
      if (fromShot && shotText) fact.where = `screenshot ${f.where}`;
      return fact;
    })];
    for (const v of out.visuals || []) { const vv = pp.visuals.find((x) => x.id === v.id); if (vv) { vv.description = v.description; vv.bestFor = v.bestFor; if (v.focus && v.focus.w > 0) vv.focus = v.focus; if (v.kind) vv.kind = v.kind; if (v.usable === false || wrongProduct(v.description)) vv.use = false; } }
    const answered = new Map(pp.questions.map((q) => [q.question, q.answer]));
    pp.questions = (out.questions || []).map((q: any): Question => ({ id: 'q' + newId().slice(0, 5), question: q.question, why: q.why || '', suggested: q.suggested || '', answer: answered.get(q.question) || '' }));
    const i = pp.intake; const pr = out.product || {};
    if (!i.productName && pr.name) i.productName = pr.name;
    if (!i.brandName && (pr.company || pr.name)) i.brandName = pr.company || pr.name;
    if (!i.oneLiner && pr.oneLiner) i.oneLiner = pr.oneLiner;
    if (!i.audience && pr.audience) i.audience = pr.audience;
    const meta = pp.sources.find((s) => s.meta?.brandColor || s.meta?.themeColor)?.meta;
    if (i.accent === '#F47920' && (pr.suggestedAccent || meta?.brandColor)) i.accent = (/^#[0-9a-f]{6}$/i.test(pr.suggestedAccent) ? pr.suggestedAccent : meta?.brandColor) || i.accent;
    if (!i.logoVisual) { const lg = pp.visuals.find((v) => v.kind === 'logo'); if (lg) i.logoVisual = lg.id; }
    if (!i.dataLabel) { const d = new Date(); i.dataLabel = `Real data · ${d.toLocaleString('en-US', { month: 'short' })} ${d.getFullYear()}`; }
    pp.stage = 'facts';
  });
  const fin = await getProject(pid);
  log(`Found ${fin.facts.length} facts (${fin.facts.filter((f) => f.status === 'verified').length} verified word-for-word, ${fin.facts.filter((f) => !f.approved).length} held back for review) and ${fin.questions.length} questions`, 100);
}

function heuristicAnalysis(p: Project, text: string) {
  const sentences = text.split(/(?<=[.!?])\s+|\n+/).map((s) => s.trim()).filter((s) => s.length > 20 && s.length < 220);
  const isDate = (s: string) => /\b(19|20)\d{2}\b|\d{4}-\d{2}-\d{2}/.test(s);
  const metric = sentences.filter((s) => numbersIn(s).length && !/^##/.test(s) && !isDate(s) && !/[*_#`|]/.test(s)).slice(0, 20);
  const feats = sentences.filter((s) => /\b(automatically|helps|lets you|turns|generates|connect|integrat|in minutes|without)\b/i.test(s)).slice(0, 12);
  const site = p.sources.find((s) => s.meta?.siteName || s.meta?.title)?.meta || {};
  const lead = text.replace(/=====[^\n]*=====/g, '').trim().match(/^([A-Z][\w-]+(?: [A-Z][\w-]+){0,2})\b/);
  const guess = site.siteName || (lead && !/^(The|We|Our|This|It|A|An|In)$/.test(lead[1]) ? lead[1] : '') || (/^Untitled/.test(p.name) ? '' : p.name);
  return {
    product: { name: guess, oneLiner: site.description || '', audience: '', risks: [] },
    facts: [...metric.map((s) => ({ statement: s, value: numbersIn(s)[0] || null, kind: 'metric', quote: s })), ...feats.map((s) => ({ statement: s, kind: 'feature', quote: s }))],
    visuals: p.visuals.map((v) => ({ id: v.id, description: `${v.kind} from ${v.origin}` })),
    questions: [
      { question: 'Who exactly is this video for (role, company size)?', why: 'Sets the hook and the language.', suggested: '' },
      { question: 'What should viewers do after watching?', why: 'Becomes the call-to-action.', suggested: 'Book a demo' },
      { question: 'Which single result or number are you proudest of that we may show?', why: 'A real number makes the strongest hook.', suggested: '' },
      { question: 'Anything we must not say or show?', why: 'Avoids legal/brand issues.', suggested: '' },
    ],
  };
}

// ───────────────────────── storyboard ─────────────────────────
const STORY_TOOL = {
  name: 'record_storyboard',
  description: 'Record the creative brief and the full scene-by-scene storyboard.',
  input_schema: {
    type: 'object', required: ['brief', 'scenes'],
    properties: {
      brief: { type: 'object', properties: { title: { type: 'string' }, concept: { type: 'string' }, insight: { type: 'string' }, audience: { type: 'string' }, proposition: { type: 'string' }, hook: { type: 'string' } } },
      scenes: { type: 'array', items: { type: 'object', required: ['idea', 'type', 'vo', 'props'], properties: {
        idea: { type: 'string', description: 'FIRST decide this: the picture that makes this moment obvious with the sound off, in one specific sentence about THIS company and THIS line. Then choose type.' },
        type: { type: 'string', enum: Object.keys(SCENE_TYPES).filter((k) => k !== 'program') }, // 'program' is authored by its own step, never picked from the menu
        vo: { type: 'string', description: 'the spoken line (usually 4-9 words; respect the total word budget)' },
        caption: { type: 'string' }, status: { type: 'string' },
        props: { type: 'object' }, facts: { type: 'array', items: { type: 'string' } }, notes: { type: 'string', description: 'why this scene, in one line' } } } },
    },
  },
};

function storyContext(p: Project) {
  const i = p.intake;
  const facts = p.facts.filter((f) => f.approved && f.status !== 'rejected').map((f) => `${f.id} [${f.kind}${f.status === 'verified' ? '' : ', unverified'}] ${f.statement}${f.value != null && f.value !== '' ? ` (value: ${f.value})` : ''} — quote: "${f.quote}"`).join('\n');
  const vis = p.visuals.filter((v) => v.use && !wrongProduct(v.description)).map((v) => `${v.id} · ${v.kind} · ${v.w}x${v.h} · ${v.description || v.origin}${v.focus ? ` · focus ${JSON.stringify(v.focus)}` : ''}`).join('\n');
  const qa = p.questions.filter((q) => q.answer || q.suggested).map((q) => `Q: ${q.question}\nA: ${q.answer || q.suggested}`).join('\n');
  const ang = p.angles.find((a) => a.id === p.angleId);
  const angleTxt = ang ? `\nCHOSEN CREATIVE ANGLE (build the whole story around it)\nTitle: ${ang.title}\nHook: ${ang.hook}\nStructure: ${ang.structure}\nWhy: ${ang.why}\n` : '';
  const bb = briefBlock(p).trim();
  return `${angleTxt}${bb ? bb + '\n\n' : ''}BRAND & BRIEF FROM THE CUSTOMER
Brand: ${i.brandName} · Product: ${i.productName}
One-liner: ${i.oneLiner}
Audience: ${i.audience}
Goal: ${i.goal} · CTA: ${i.cta}${i.ctaUrl ? ' · ' + i.ctaUrl : ''}
Tone: ${i.tone}
Target length: ${i.length}s · Formats: ${i.formats.join(', ')}
Hero/character image: ${i.avatarVisual || 'none'} · Logo: ${i.logoVisual || 'none'}
Must say: ${i.mustSay || '—'}
Must avoid: ${i.mustAvoid || '—'}
Known risks (do not claim): ${(p.product?.risks || []).join('; ') || '—'}
Product understanding: ${JSON.stringify({ problem: p.product?.problem, howItWorks: p.product?.howItWorks, differentiator: p.product?.differentiator })}

CUSTOMER ANSWERS
${qa || '—'}

APPROVED FACTS (the only allowed source of numbers and claims)
${facts || '—'}

VISUALS (use by id)
${vis || '—'}`;
}

/** The storyboard in two phases so the person is not left waiting for the drawings: 'write' lays out every scene (a template headline stands in for each drawn scene, in about a minute) and 'draw' replaces them with Claude's drawings one by one as each is finished. 'all' (the default) is both, for the CLI. */
export async function storyboard(pid: string, log: Log, phase: 'all' | 'write' | 'draw' = 'all') {
  const p = await getProject(pid);
  let out: any = { scenes: p.scenes };
  if (phase !== 'draw') if (config.anthropicKey) {
    const picked = await chooseSkills(pid).catch(() => null);
    if (picked) log(`Following your team's skills: ${picked.names.join(', ')}`, 18);
    const skills = (await skillBlock(pid, 'storyboard').catch(() => '')) + brandBlock(p);
    log('Writing the brief and storyboard with Claude…', 20);
    out = await callTool<any>({
      model: config.creativeModel, maxTokens: 16000,
      system: `You are an award-winning motion designer and senior B2B marketer. You write 15-45 second motion-graphics ads for LinkedIn and Instagram that feel alive every second, built ONLY from verified product reality. You think like a product manager (one clear proposition), a copywriter (spoken lines that land) and an editor (beats on a 120 BPM grid), and you design like a top motion designer: you start from what the person needs, not from a template.\n${DESIGN_PROCESS}${DESIGN_CRAFT}${DESIGN_PLAYBOOK}${EXEMPLARS}${RULES}\n${sceneSpec()}${skills}`,
      tool: storyTool(),
      content: [{ type: 'text', text: storyContext(p) + '\n\nWrite the storyboard now via record_storyboard.' }],
    });
  } else {
    log('No Anthropic API key (Settings → API keys): building a template storyboard from the facts', 20);
    out = templateStoryboard(p);
  }
  if (phase !== 'draw') {
    log('Validating scenes…', 85);
    await updateProject(pid, (pp) => {
      pp.brief = { title: '', concept: '', insight: '', audience: '', proposition: '', hook: '', ...(out.brief || {}) };
      pp.scenes = (out.scenes || []).map((s: any): Scene => normalizeScene(pp, s));
      pp.audioFile = undefined; pp.audioHash = undefined;
      pp.stage = 'storyboard';
    });
  }
  if (phase !== 'write' && programsEnabled()) await timed('storyboard', 'programs', { project: pid }, () => authorPrograms(pid, log)).catch((e) => log('Scene drawing failed: ' + (e?.message || e)));
  if (phase !== 'write' && config.anthropicKey) await timed('storyboard', 'review', { project: pid }, () => reviewDrawings(pid, log)).catch(() => {});
  if (config.anthropicKey) {
    const bad = checkScenes(await getProject(pid)).filter((i) => i.level === 'error' && i.sceneId);
    const ids = [...new Set(bad.map((b) => b.sceneId))];
    for (const [k, sid] of ids.entries()) {
      log(`Fact guard: repairing scene ${k + 1}/${ids.length}…`, 88 + (10 * k) / ids.length);
      const msgs = bad.filter((b) => b.sceneId === sid).map((b) => b.message).join(' ');
      try { await reviseScene(pid, sid, `FACT GUARD FAILED: ${msgs} Rewrite this scene so every number comes from an approved fact (or use no number at all). Keep the scene's role in the story.`); } catch (e: any) { log('Repair failed: ' + e.message); }
    }
  }
  const left = checkScenes(await getProject(pid)).filter((i) => i.level === 'error').length;
  // Fit the target length: lay the cut out with a cautious speaking rate (real voices run slower than the
  // engine's preview estimate) and tighten the lines until it fits, at most twice.
  if (config.anthropicKey) for (let pass = 0; pass < 2; pass++) {
    const fp = await getProject(pid); const est = plannedDuration(fp); const target = fp.intake.length;
    if (est <= target * 1.05) break;
    const words = fp.scenes.reduce((a, s) => a + (s.vo?.text || '').split(/\s+/).filter(Boolean).length, 0);
    const budget = Math.max(8, Math.floor(words * (target / est) * 0.95));
    log(`About ${est.toFixed(0)}s for a ${target}s target: tightening the voice to ${budget} words…`, 95);
    try { await tighten(pid, budget); } catch (e: any) { log('Tightening failed: ' + e.message); break; }
  }
  log(`Storyboard ready: ${(out.scenes || []).length} scenes${left ? ` — ${left} fact issue(s) need you` : ' — every number traced'}`, 100);
}

/** Nick looks at his own freehand scenes (rendered stills) and redraws the ones a critic would send back. */
export async function reviewDrawings(pid: string, log: Log, only?: string[]) {
  const p = await getProject(pid);
  const items = p.scenes.filter((s) => s.type === 'custom' && (!only || only.includes(s.id))).slice(0, 4)
    .map((s) => ({ id: s.id, html: String(s.props?.html || ''), w: 1080, h: 1080, says: s.vo?.text || s.caption || '', idea: s.notes }));
  if (!items.length) return;
  log(`Looking at ${items.length} freehand scene${items.length > 1 ? 's' : ''} like a critic would…`, 86);
  const fixed = await critiqueDrawings(p.style, (p.intake as any).accent, brandBlock(p), items, (m) => log(m));
  if (Object.keys(fixed).length) await updateProject(pid, (pp) => { for (const s of pp.scenes) if (fixed[s.id]) s.props = { ...s.props, html: fixed[s.id] }; });
}

export function normalizeScene(p: Project, s: any): Scene {
  let type = SCENE_TYPES[s.type as keyof typeof SCENE_TYPES] ? s.type : 'headline';
  const vids = new Set(p.visuals.map((v) => v.id));
  const props = { ...(s.props || {}) };
  if (type === 'program') {
    const html = sanitizeProgram(String(props.html || ''));
    const moves = /window\.seek|@keyframes|\.animate\(/.test(html); // a program with no motion is just a still: let the headline scene carry the line
    const idea = String(s.idea || props.idea || '').trim();
    if (html.length >= 40 && moves) props.html = html;
    else if (idea && programsEnabled()) { delete props.html; props.idea = idea; } // waits for its drawing (authorPrograms); falls back to a headline if that fails
    else { type = 'headline'; props.lines = props.lines || splitLines(String((typeof s.vo === 'string' ? s.vo : s.vo?.text) || props.title || '')); delete props.html; }
    if (props.assets && typeof props.assets === 'object') props.assets = Object.fromEntries(Object.entries(props.assets as Record<string, string>).filter(([, id]) => vids.has(String(id))));
  }
  if (type === 'custom') {
    const html = sanitizeMarkup(String(props.html || props.svg || '')); delete props.svg;
    if (!/<(svg|div)/i.test(html)) { type = 'headline'; props.lines = props.lines || splitLines(String((typeof s.vo === 'string' ? s.vo : s.vo?.text) || props.title || '')); delete props.html; }
    else props.html = html;
  }
  if (props.image && !vids.has(props.image)) delete props.image;
  if (Array.isArray(props.images)) props.images = props.images.filter((x: string) => vids.has(x));
  if (type === 'screen' && !props.image) { const v = p.visuals.find((x) => x.use && x.kind === 'screenshot'); if (v) { props.image = v.id; if (!props.focus && v.focus) props.focus = v.focus; } }
  if (type === 'screen' && props.image) { const v = p.visuals.find((x) => x.id === props.image); if (v && v.w) props.aspect = Math.min(0.75, Math.max(0.45, v.h / v.w)); }
  if ((type === 'reveal' || type === 'end') && !props.image && p.intake.avatarVisual) props.image = p.intake.avatarVisual;
  let t2 = type;
  if ((type === 'stat' || type === 'bars') && !(Number(props.value) > 0)) { t2 = 'headline'; props.lines = props.lines || splitLines(String(props.label || props.kicker || (typeof s.vo === 'string' ? s.vo : s.vo?.text) || '')); }
  for (const k of ['image']) { const v = p.visuals.find((x) => x.id === props[k]); if (v && v.kind === 'logo' && (t2 === 'reveal' || t2 === 'end')) { props.logo = true; props.shape = 'square'; } }
  const vo = typeof s.vo === 'string' ? { text: s.vo } : s.vo?.text ? { text: s.vo.text } : undefined;
  return { id: s.id || 'sc' + newId().slice(0, 6), type: t2 as Scene['type'], vo, caption: s.caption || undefined, status: s.status || undefined, duration: s.duration || undefined, props, facts: Array.isArray(s.facts) ? s.facts : [], notes: [s.idea, s.notes].filter(Boolean).join(' · ') || undefined };
}

export function splitLines(t: string, max = 20) {
  return t.split(/\s+/).filter(Boolean).reduce((acc: string[], w) => { const l = acc[acc.length - 1]; if (l && (l + ' ' + w).length <= max) acc[acc.length - 1] = l + ' ' + w; else acc.push(w); return acc; }, []).slice(0, 3);
}

function templateStoryboard(p: Project) {
  const i = p.intake; const facts = p.facts.filter((f) => f.approved);
  const metric = facts.find((f) => f.kind === 'metric' && Number.isFinite(Number(String(f.value).replace(/[,%]/g, ''))));
  const shots = p.visuals.filter((v) => v.use && v.kind === 'screenshot');
  const feats = facts.filter((f) => f.kind === 'feature').slice(0, 2);
  const scenes: any[] = [];
  if (metric) scenes.push({ type: 'stat', vo: metric.statement.slice(0, 90), props: { kicker: i.brandName, value: Math.round(Number(String(metric.value).replace(/[,%]/g, ''))), label: metric.statement.slice(0, 40), source: metric.where || '' }, facts: [metric.id] });
  scenes.push({ type: 'headline', vo: i.oneLiner || `${i.productName} changes how you work.`, props: { lines: (i.oneLiner || i.productName).split(' ').reduce((acc: string[], w) => { const l = acc[acc.length - 1]; if (l && (l + ' ' + w).length <= 20) acc[acc.length - 1] = l + ' ' + w; else acc.push(w); return acc; }, []).slice(0, 3), image: shots[0]?.id } });
  scenes.push({ type: 'reveal', vo: `Meet ${i.productName}.`, props: { image: i.avatarVisual || i.logoVisual || undefined, title: `Meet ${i.productName}.`, highlight: `${i.productName}.`, subtitle: (i.oneLiner || '').slice(0, 34), orbit: feats.map((f) => f.statement.slice(0, 28)) } });
  shots.slice(0, 3).forEach((v, k) => scenes.push({ type: 'screen', vo: feats[k]?.statement.slice(0, 80) || `See it in action.`, props: { image: v.id, kicker: i.productName, title: (feats[k]?.statement || v.description || '').slice(0, 34), focus: v.focus || null, callout: (v.description || '').slice(0, 40) }, facts: feats[k] ? [feats[k].id] : [] }));
  scenes.push({ type: 'end', vo: `${i.productName}. ${i.cta}.`, props: { image: i.avatarVisual || i.logoVisual || undefined, wordmark: i.productName, tagline: (i.oneLiner || '').slice(0, 40), cta: i.cta, url: i.ctaUrl, byline: i.byline } });
  return { brief: { title: `${i.productName} — ${i.length}s ad`, concept: 'Template storyboard (no AI key configured).', hook: scenes[0].vo }, scenes };
}

// ───────────────────────── revise one scene ─────────────────────────
export async function reviseScene(pid: string, sceneId: string, instruction: string) {
  const p = await getProject(pid);
  const sc = p.scenes.find((s) => s.id === sceneId);
  if (!sc) throw new Error('Scene not found');
  if (!config.anthropicKey) throw new MissingKey('anthropic', 'Revising a scene');
  if (programsEnabled() && sc.type === 'program' && sc.props?.html) { await authorPrograms(pid, () => {}, [sceneId], instruction); return; }
  const out = await callTool<any>({
    model: config.creativeModel, maxTokens: 4000,
    system: `You are the motion designer on this ad. Revise ONE scene per the instruction. Keep the scene type unless the instruction asks to change it, or unless the instruction asks for something a library block cannot show, in which case draw it freehand (custom).\n${DESIGN_PROCESS}${DESIGN_CRAFT}${DESIGN_PLAYBOOK}${EXEMPLARS}${RULES}\n${sceneSpec()}${await skillBlock(pid, 'storyboard', p).catch(() => '')}${brandBlock(p)}`,
    tool: { name: 'record_scene', description: 'The revised scene', input_schema: STORY_TOOL.input_schema.properties.scenes.items },
    content: [{ type: 'text', text: `${storyContext(p)}\n\nFULL STORYBOARD (for context):\n${p.scenes.map((s, k) => `${k + 1}. [${s.type}] ${s.vo?.text || ''}`).join('\n')}\n\nSCENE TO REVISE:\n${JSON.stringify({ type: sc.type, vo: sc.vo?.text, caption: sc.caption, status: sc.status, props: sc.props, facts: sc.facts })}\n\nINSTRUCTION: ${instruction}` }],
  });
  await updateProject(pid, (pp) => {
    const k = pp.scenes.findIndex((s) => s.id === sceneId);
    if (k >= 0) { const n = normalizeScene(pp, { ...out, id: sceneId }); if (n.vo && sc.vo && n.vo.text === sc.vo.text) n.vo = sc.vo; pp.scenes[k] = n; }
  });
  if ((await getProject(pid)).scenes.find((s) => s.id === sceneId)?.type === 'custom') await reviewDrawings(pid, () => {}, [sceneId]).catch(() => {});
}

/** Seconds per spoken word we plan with: measured ElevenLabs narration is ~2.4 words/s. */
const PLAN_WPS = 2.4;
/** How long the cut will run once voiced, before any voice is recorded. Exported for tests. */
export function plannedDuration(p: Project) {
  const scenes = p.scenes.map((s) => (s.vo?.text && !s.vo.duration ? { ...s, vo: { ...s.vo, duration: s.vo.text.trim().split(/\s+/).filter(Boolean).length / PLAN_WPS + 0.25 } } : s));
  return projectLayout({ ...p, scenes } as Project).duration;
}

/** Shortens voice lines to fit the word budget for the target length (one Claude call). */
async function tighten(pid: string, budget: number) {
  const p = await getProject(pid);
  const out = await callTool<any>({
    model: config.creativeModel, maxTokens: 3000,
    // skills can require exact wording (a sign-off, banned words); without them this pass quietly undid those
    system: `You are the editor. Shorten the spoken lines so the TOTAL is at most ${budget} words, keeping meaning, rhythm and every fact. Do not add numbers. You may make a line empty ("") if the visual carries the scene. Keep any wording the team skills below require (for example how the last line starts, or words to avoid).${await skillBlock(pid, 'storyboard', p).catch(() => '')}`,
    tool: { name: 'record_lines', description: 'Shortened lines, same order and count', input_schema: { type: 'object', required: ['lines'], properties: { lines: { type: 'array', items: { type: 'string' } } } } },
    content: [{ type: 'text', text: p.scenes.map((s, i) => `${i + 1}. [${s.type}] ${s.vo?.text || ''}`).join('\n') }],
  });
  const lines: string[] = out.lines || [];
  if (lines.length !== p.scenes.length) return;
  await updateProject(pid, (pp) => { pp.scenes.forEach((s, i) => { const t = String(lines[i] || '').trim(); s.vo = t ? { text: t } : undefined; if (s.caption && t) s.caption = undefined; }); });
}
