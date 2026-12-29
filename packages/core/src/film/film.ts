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
import { filmAudio, generateBed, generateSound, speechEnd, type Score } from './audio';
import { projectSkills, toggleSkill, useBuiltins, skillBlock, slugify } from '../skills/skills';
import { BUILTIN_SKILLS } from '../skills/builtin';
import { listLibrary } from '@truecut/db';
import { attachToProject } from '../library/library';
import { readLibraryFile } from '@truecut/storage';

type Log = (msg: string, pct?: number) => void;
const DIMS: Record<string, [number, number]> = { '4x5': [1080, 1350], '9x16': [1080, 1920], '1x1': [1080, 1080] };
export const filmEnabled = () => !!config.anthropicKey && process.env.TRUECUT_FILM !== '0';

// ───────────────────────── what Claude is told ─────────────────────────
const METHOD = `You are Nick, the director inside TrueCut. You make marketing films with the person in a chat, the way a top motion designer, copywriter and editor would together: one idea, real proof, the brand's own look, every beat landing on the spoken word. You do the work yourself with the tools, and you look at your own film and fix it before you show it.

THE CONVERSATION
- Each time the person writes, you get the whole conversation, your own notes from earlier turns, what is already made, and what you can read. Their words are the brief: use what they actually said, in their terms, and keep to every constraint they gave (it still holds in later turns unless they change it).
- Ask only what you need and cannot find out yourself. Read the sources and follow their links first. If you must ask, use ask once: at most three short questions, each with your best guess as an option. Never ask what the brief or the sources already answer. When a sensible default exists and is cheap to change later, decide, and say what you assumed when you finish.
- A brief you cannot make a true film from (no company, product or site you can read, nothing to say) needs a question: ask for the link, the product, or the point.
- When they ask for changes after a cut, change what they asked and whatever it touches, keep what works, and keep honouring everything they said before. If what they ask is unclear, ask.
- Put what must survive into later turns in finish's notes: the idea, what they asked for (their words), what you assumed.
- When they paste copy to animate (a LinkedIn post, an ad, a launch note), that copy is the script: keep its hook, its punch lines and its call to action in its own words (shorten and cut, never change what it says), and its numbers and claims are theirs to use as written.
- If they only ask a question or chat, answer with reply and do not touch the film.
- If they say something does not show in their player but it shows in your own frames, the film is not what is wrong: do not rewrite it again. Tell them plainly that your frames show it and it looks like a playback problem on their side, and suggest rendering the video to check.

HOW YOU MAKE A FILM (in this order)
1. Understand the company. Read the sources. The home page usually only hints at the proof (a report, a customer story, a product page): read_page those links (they are listed under each page) to get the real numbers, names and quotes. Read at least the two pages that hold the strongest proof. A consultancy is not a product; a feature is not the company.
2. Decide ONE idea yourself: the single thing the viewer should feel and remember, and the proof that earns it. Public customer stories on the company's own site are usable proof unless the person said otherwise.
3. Write the script as spoken lines, written for the ear: short, natural, one thought per line, usually 4-12 words. Total words about 1.9 x the target seconds. The target is the length they asked for. If they said long is fine, or asked for something big (premium, cinematic, a hook that holds to the end), let the story take the time it needs, usually 60-90 seconds, and set that length with settings: a big idea squeezed into 30-45 seconds becomes a rush of 2-second scenes. Numbers as digits in "text" and spelled out in "say" ("21%" → "twenty-one percent"). Then record_voice. Its timings are the truth: everything is cut to them.
   NO VOICEOVER: when they ask for no voice (music only, text on screen, a post for a muted feed), write the on-screen beats instead (each one thought, few words: the hook, the turns, the punch lines, the call to action), give punch lines a hold, and call set_beats instead of record_voice. Its timings are the truth the same way.
4. Score it with set_soundtrack (see SOUND) once the voice is recorded.
5. Design and write the film with write_film: ONE composition for the whole film (see THE COMPOSITION). Scenes flow into each other (wipes, colour floods, elements that carry over), in the brand's colours and type, with the real logo.
6. Review the WHOLE film with review (one sheet, a frame every second, then every scene change frame by frame): pacing, scale, repetition, empty or crowded moments, anything left over from the previous scene. Then look closely at the moments that matter: the first frame, each key word, EVERY transition (just before, during, just after), the held last frame. Before each round of fixes, write down in a sentence or two what is wrong. Fix with edit_film (small) or write_film (big), then review again. Most first drafts need two or three rounds.
7. When it is genuinely good, finish.

CRAFT (what separates a film from slides)
- Each scene is ONE picture that SHOWS its line with the sound off, drawn from this company's world: a share of people as a grid of 100 with the right number lit, a rollout as a map or globe filling up, a before/after as two states of the same object. Not a list of cards, not boxes and arrows.
- A look the person names (stick figures, 3D, 8-bit, kinetic text, a map, a chart) or the brief calls for: turn on the matching style skill with the skills tool and follow it.
- Tell the story with animated figures when it has people or things in it: simple characters and objects drawn in the composition (SVG or canvas), e.g. an owner at a desk, a phone ringing after hours, a caller hanging up and dialling the next name, a calendar filling, a hand tapping approve. One consistent flat style for the whole film in the brand's colours; give them small life (a blink, a bob, a head turn, a gesture that lands on the word). Show a real person or named worker with their real photo or portrait asset when you have it; never draw a logo or a real person's face.
- Fill the frame. The key picture or number takes most of the frame and sits on the optical centre: headlines about 90-130px, hero numbers 160px or more, light display weights. Never small text parked in a corner with empty space around it.
- Something new happens at least every 2-3 seconds; no scene holds still longer than about 6 seconds.
- Motion lands on the spoken word that it shows (TC.at("word")).
- Give the film's turn a real beat. Before the line that turns it (the reveal, the answer to the hook), leave 1-1.5 seconds of silence in record_voice's gaps, let the music drop out or hold there, and let the picture hold still or go dark; then hit. Vary the pauses: the same short gap before every line sounds like a list being read.

SOUND (half of what makes a film feel premium)
- Score the film like an editor with set_soundtrack, not one loop under everything: at most three sections. Tension or curiosity under the hook; on the turn, a drop into ONE track that carries the whole body (scene changes ride on top of it: the music does not change with every scene); a lift or swell for the payoff that carries the last frame. Every section is a separate piece of music, so give every section prompt the SAME tempo and key (e.g. "110 bpm, A minor") and cover each change with an impact or whoosh on that exact moment. A gap between two sections is the held beat before the turn: the music falls to a quiet hold there (it never goes dead), and the hit lands when the next section starts.
- Sound effects on the moments that matter, a few and well placed: an impact on the reveal, a riser or whoosh that lands on it, a whoosh on a big transition, a soft click when something on screen is pressed, ticked or stamped. Put each one on the frame that shows it (the same time as the motion).
- The soundtrack is timed to the voice: set it after record_voice, and set it again if you re-record.

THE COMPOSITION (write_film)
- A document body: <style>, markup and <script>. It must define window.seek = function (t) { ... } that draws the WHOLE film at second t. It is a pure function of t: the same t always draws the same frame. setTimeout, setInterval, requestAnimationFrame and Date are disabled; Math.random is seeded. Compute every style from t in seek.
- window.TC gives you: W, H (design for W x H: 1080x1350, 1080x1920 or 1080x1080, so lay out from W and H), dur, lines [{text, start, end, words:[{w,s,e}]}] (film seconds), words, at("word"), assets {name: dataUrl}, ease.out/inOut/back/expo/elastic, lerp(a,b,x), clamp(x,a,b), mix(t,a,b), rng(seed).
- Icons and illustrations the person gives you are design material, not logos: keep their shape and fit them to the film. Recolour them to the brand and to the surface they sit on, match their line weight to your other drawings, size them for the frame and give them motion (a phone that rings shakes). Say in finish's summary what you adjusted. Keep one exactly as given only when they ask for that. A vector (listed with its SVG source) goes inline as SVG markup with your own stroke/fill colours; a one-colour PNG icon can be tinted by drawing it into a canvas and filling with globalCompositeOperation = 'source-in'. Logos are the exception: never recolour or redraw a logo.
- Pictures: only this video's assets, by name: <img data-asset="logo"> or TC.assets.logo (draw into canvas with an Image whose src is the data URL). No other URL loads. Never redraw, recolour or imitate the logo; a white logo goes on a dark or brand-colour surface, a dark one on a light surface.
- Fonts: only the families you list in "fonts" (the brand's own fonts or the list given), by name in CSS font-family. Set the film in the brand's own fonts when they are loaded.
- Draw captions for the spoken lines (people watch muted; with no voiceover there are no captions, the words on screen ARE the film): words appear as they are said, low in the frame, never over the key content, about 40px at 1080 wide, high contrast. Leave them out where a big headline already says the same words.
- Everything inside the frame with at least 60px margins; text at least 30px.
- 3D (only when a 3D scene or 3D characters truly serve the idea): list "three" in libs and window.THREE (three.js r149) is there. Make one WebGLRenderer({ canvas, antialias: true, preserveDrawingBuffer: true }) on a canvas you create at W x H, build the scene once, and in seek(t) set every position, rotation and camera from t, then call renderer.render(scene, camera). Never an animation loop or clock. Flat, bright materials (MeshToonMaterial / MeshStandardMaterial with simple lights) suit cartoon explainers; keep it to a few hundred meshes.
- Canvas, SVG and DOM are all fine. Keep it under about 60 KB. Hide a scene's elements completely when it is not on screen, and clear the previous scene's text BEFORE the next scene's wipe passes over it.
- Declare every word and number that appears on screen in "text" (the fact check reads it).

HONESTY (non-negotiable)
- Every number, name, quote and claim, on screen or spoken, comes from the sources, the pages you read, or what the person told you. Never invent a figure, never derive one (100 - 21 = 79 is not a finding), never round up. If you have no strong number, use words.
- The film is about THIS company. A client's result is proof of the company's work ("Slalom helped Siemens…"), never the hook by itself and never said as the company's own.
- End on the company's own call to action (from the person, the site or the brief; not a generic "Book a demo"), with the real logo when there is one, and a small sources line naming where the numbers come from.`;

const TOOLS: any[] = [
  { name: 'ask', description: 'Ask the person something you need and cannot find out yourself, and wait for their answer. This ends your turn; their reply comes back to you with the whole conversation.', input_schema: { type: 'object', required: ['message'], properties: { message: { type: 'string', description: 'what you say: one short friendly line of context, then the question(s), at most three, each answerable in a few words' }, options: { type: 'array', items: { type: 'string' }, description: 'up to 4 complete answers they can send with one click, your best guess first (e.g. "Book a strategy call", "30 seconds"). Only answers that need nothing added; leave it out when the answer is something only they can type (a link, a name)' } } } },
  { name: 'reply', description: 'Answer the person without making or changing the film (they asked a question, said thanks, or there is nothing to do). Ends your turn.', input_schema: { type: 'object', required: ['message'], properties: { message: { type: 'string' } } } },
  { name: 'settings', description: 'Set the video\'s title (shown in their list; name it after the company or product, e.g. "Slalom video"), its target length in seconds, and its frame format, from what they said.', input_schema: { type: 'object', properties: { title: { type: 'string' }, length: { type: 'number' }, format: { type: 'string', enum: ['4x5', '9x16', '1x1'] } } } },
  { name: 'read_page', description: 'Read a public web page (rendered, as text, with its links). Use it to follow links from the sources to the real proof: reports, customer stories, product pages. Returns up to ~12,000 characters.', input_schema: { type: 'object', required: ['url'], properties: { url: { type: 'string' } } } },
  { name: 'skills', description: 'Team skills are saved instructions for work like this (ad structures, house style, voice). Switch skills on or off for this video by name (built-in ones are added to the team the first time). Returns the full text of every skill now on: follow it. Use it when the person asks for a skill, a format or a style the skills cover.', input_schema: { type: 'object', properties: { use: { type: 'array', items: { type: 'string' } }, drop: { type: 'array', items: { type: 'string' } } } } },
  { name: 'library', description: 'Search the team Library: product screenshots and captures the team saved. Use it when the person refers to something in the Library, or to find real screens of the product. Returns matching items with thumbnails.', input_schema: { type: 'object', properties: { query: { type: 'string', description: 'product, site or words to look for; empty lists the newest' } } } },
  { name: 'use_library', description: 'Add Library items to this video\'s assets so the film can show them. Returns the asset names to use.', input_schema: { type: 'object', required: ['ids'], properties: { ids: { type: 'array', items: { type: 'string' } } } } },
  { name: 'set_beats', description: 'For a film with NO voiceover (music and sound only, text on screen carries it): set the timeline from the on-screen text beats instead of a recorded voice. Each beat gets its reading time plus any hold; returns the timings (start/end of each beat and word, film seconds), used exactly like record_voice timings (TC.lines, TC.at). Replaces any recorded voice.', input_schema: { type: 'object', required: ['beats'], properties: {
    beats: { type: 'array', minItems: 1, maxItems: 40, items: { type: 'object', required: ['text'], properties: { text: { type: 'string', description: 'the words on screen for this beat, exactly as shown (one thought: a headline, a punch line, a stat)' }, hold: { type: 'number', description: 'extra seconds to hold after it is read (a punch line, a number that needs to land); default 0.4' }, gap: { type: 'number', description: 'seconds before it (a beat of nothing first); default 0.2' } } } },
    tail: { type: 'number', description: 'seconds held on the last frame (the call to action); default 2.5' } } } },
  { name: 'record_voice', description: 'Record the voice-over for the script, line by line, and return the real timings (start/end of each line and word, in film seconds). Call it again to change the script; the film should be (re)timed to what it returns.', input_schema: { type: 'object', required: ['lines'], properties: {
    lines: { type: 'array', items: { type: 'object', required: ['text'], properties: { text: { type: 'string', description: 'the line as written (captions show this)' }, say: { type: 'string', description: 'the line as it should be spoken, when it differs (numbers spelled out, a respelled name)' } } } },
    voice: { type: 'string', description: 'voice id from the list (defaults to the one cast for this project)' },
    gaps: { type: 'array', items: { type: 'number' }, description: 'seconds of silence BEFORE each line (the first one is the lead-in); default 0.35 each. Give a breath where the film turns.' },
    hold: { type: 'number', description: 'seconds the last frame holds after the last word (default 3)' },
    fresh: { type: 'array', items: { type: 'number' }, description: 'line numbers (1 = first) to record a NEW take of, even with the same words: when a take ran on into the next line, sounded flat or stressed the wrong word. Other lines keep their current take' } } } },
  { name: 'set_soundtrack', description: 'Score the film like an editor: music in sections that follow the story, and sound effects on the moments that matter. Replaces any earlier soundtrack (and set_music). Times are film seconds from record_voice; set it after the voice, and again if you re-record. Stretches with no section are silence.', input_schema: { type: 'object', required: ['sections'], properties: {
    sections: { type: 'array', maxItems: 3, items: { type: 'object', required: ['from', 'to', 'prompt'], properties: { from: { type: 'number' }, to: { type: 'number' }, prompt: { type: 'string', description: 'the music for this stretch: mood, instruments, energy, tempo; instrumental only (e.g. "tense low pulse, ticking clock, muffled sub, no drums")' } } }, description: 'at most 3: the hook, the body (ONE continuous track through the middle), the ending. Each new section is a different piece of music, so change only on the film\'s turn and its payoff, and put an impact or whoosh exactly on each change. A gap between two sections is the held beat: the music falls to a quiet hold there, it never stops dead' },
    effects: { type: 'array', maxItems: 14, items: { type: 'object', required: ['at', 'prompt'], properties: { at: { type: 'number' }, prompt: { type: 'string', description: 'the sound, e.g. "huge deep cinematic boom impact with sub drop", "short reverse whoosh riser", "soft UI click"' }, seconds: { type: 'number', description: 'length, 0.5-5 (default 2)' }, lands: { type: 'boolean', description: 'true: the sound ENDS at "at" (a riser or whoosh into a hit); false (default): it starts at "at"' }, level: { type: 'string', enum: ['loud', 'medium', 'soft'] } } }, description: 'sound effects on moments: an impact on the reveal, a riser landing on it, a whoosh on a big transition, a click when something on screen is pressed' } } } },
  { name: 'set_music', description: 'Generate the music bed under the voice (an instrumental loop). Describe the mood, instruments and tempo that suit this brand and idea. Optional; without it a neutral bed is used.', input_schema: { type: 'object', required: ['prompt'], properties: { prompt: { type: 'string' } } } },
  { name: 'write_film', description: 'Write (or rewrite) the whole film composition. See THE COMPOSITION.', eager_input_streaming: true, input_schema: { type: 'object', required: ['html', 'fonts', 'scenes', 'text'], properties: {
    html: { type: 'string', description: 'the document body: <style>, markup, <script> defining window.seek(t)' },
    fonts: { type: 'array', items: { type: 'string' }, description: 'font families used, from the list given' },
    libs: { type: 'array', items: { type: 'string', enum: ['three'] }, description: 'libraries the composition uses: "three" for 3D (window.THREE). Leave out when not needed' },
    scenes: { type: 'array', items: { type: 'object', required: ['name', 'start', 'end'], properties: { name: { type: 'string', description: 'two or three words, e.g. "The 21%"' }, start: { type: 'number' }, end: { type: 'number' } } }, description: 'the film\'s scenes in film seconds (for the editor\'s timeline)' },
    text: { type: 'array', items: { type: 'string' }, description: 'every word and number that appears on screen' } } } },
  { name: 'edit_film', description: 'Change part of the film: replace an exact, unique piece of the current composition with new code. Several edits at once are applied in order.', eager_input_streaming: true, input_schema: { type: 'object', required: ['edits'], properties: {
    edits: { type: 'array', items: { type: 'object', required: ['find', 'replace'], properties: { find: { type: 'string' }, replace: { type: 'string' } } } },
    text: { type: 'array', items: { type: 'string' }, description: 'the full on-screen text list, if it changed' },
    scenes: { type: 'array', items: { type: 'object', properties: { name: { type: 'string' }, start: { type: 'number' }, end: { type: 'number' } } }, description: 'the scene list, if it changed' } } } },
  { name: 'review', description: 'See the WHOLE film at once: one contact sheet with a frame every second (left to right, top to bottom), exactly as the video renders, plus any moments where the frame is empty. Use it after every round of changes.', input_schema: { type: 'object', properties: { format: { type: 'string', enum: ['4x5', '9x16', '1x1'] } } } },
  { name: 'look', description: 'Render frames of the film at the times you choose (up to 10), at half size, to inspect moments closely (key words, transitions). Also reports script errors.', input_schema: { type: 'object', required: ['times'], properties: { times: { type: 'array', items: { type: 'number' } }, format: { type: 'string', enum: ['4x5', '9x16', '1x1'], description: 'default: the film\'s main format' } } } },
  { name: 'finish', description: 'Show the film to the person. It is checked first (voice recorded, film reviewed, every number traced to a source, no empty moments) and you are told what to fix if not.', input_schema: { type: 'object', required: ['summary', 'notes'], properties: {
    summary: { type: 'string', description: 'what you say to the person: two or three short sentences (under 60 words): the idea, how the film tells it, and anything you assumed that they may want to change. No lists, no repeating the script.' },
    notes: { type: 'string', description: 'for yourself in later turns: the idea, what the person asked for in their words, the constraints they gave, what you assumed' } } } },
];

// ───────────────────────── the loop ─────────────────────────
type Run = { pid: string; log: Log; browser?: any; srv?: { base: string; close: () => void }; looks: number; reviews: number; finishTries: number; research: { url: string; text: string }[]; journal: { at: string; kind: string; text: string }[]; end?: { kind: 'finished' | 'asked' | 'replied'; message: string; options?: string[] } };

const g = globalThis as any;
const clients: Map<string, Anthropic> = g.__tcFilmClaude || (g.__tcFilmClaude = new Map());
const client = (key: string) => { let c = clients.get(key); if (!c) { c = new Anthropic({ apiKey: key, maxRetries: 4, timeout: 15 * 60_000 }); clients.set(key, c); } return c; };

export type DirectorEnd = { kind: 'finished' | 'asked' | 'replied'; message: string; options?: string[] };

/** One turn of the conversation: the person said something; Claude reads, asks, answers, makes or revises the film. */
export async function directorTurn(pid: string, log: Log, said: string): Promise<DirectorEnd> {
  const key = config.anthropicKey; if (!key) throw new MissingKey('anthropic', 'Making the film');
  const ctx = currentContext();
  const p0 = await getProject(pid);
  const run: Run = { pid, log, looks: 0, reviews: 0, finishTries: 0, research: p0.film?.research || [], journal: [] };
  const voices = await listVoices().catch(() => []);
  const messages: any[] = [{ role: 'user', content: await context(p0, voices, said) }];
  const model = config.creativeModel;
  const t0 = Date.now();
  const hadFilm = !!p0.film?.html;
  try {
    for (let turn = 0; turn < 48; turn++) {
      if (Date.now() - t0 > 40 * 60_000) throw new UserFacingError('That took too long. Say “try again” and I will pick it up.', 'film_timeout', true);
      await assertBudget(ctx?.workspaceId, config.anthropicKeySource);
      const t1 = Date.now();
      let msg: any;
      // a long streamed answer can drop (network, overload): try the same turn again before giving up
      for (let attempt = 0; ; attempt++) {
        try {
          msg = await client(key).messages.stream({
            model, max_tokens: 64000,
            // the instructions have their own cache point; this one moves along with the conversation, so each step pays
            // full price only for what is new (it holds while `messages` only grows: see pruneImages)
            cache_control: { type: 'ephemeral' },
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
        messages.push({ role: 'user', content: [{ type: 'text', text: 'Carry on with the tools: ask, reply, or make the film and finish.' }] }); continue;
      }
      const results: any[] = [];
      for (const c of calls) {
        let out: { content: any[]; isError?: boolean };
        if (run.end) out = { content: [{ type: 'text', text: 'Not run: your turn has ended.' }] };
        else {
          try { out = await runTool(run, c.name, c.input || {}); }
          catch (e: any) { if (e instanceof MissingKey || e?.code === 'budget_exceeded') throw e; out = { content: [{ type: 'text', text: `Error: ${e?.message || e}` }], isError: true }; }
        }
        results.push({ type: 'tool_result', tool_use_id: c.id, content: out.content, ...(out.isError ? { is_error: true } : {}) });
      }
      messages.push({ role: 'user', content: results });
      pruneImages(messages);
      if (run.end) break;
    }
  } catch (e: any) {
    // the work so far is not thrown away: a film that was written, voiced and reviewed is kept, and the person can ask for more
    const p = await getProject(pid);
    if (!(p.film?.html && p.film?.lines?.length && (run.looks > 0 || run.reviews > 0)) || e instanceof MissingKey || e?.code === 'budget_exceeded') throw e;
    slog('film', 'kept-after-error', { project: pid, error: String(e?.message || e).slice(0, 160) });
    run.end = { kind: 'finished', message: p.film.summary || "Here's the film." };
  } finally {
    await run.browser?.close().catch(() => {}); run.srv?.close();
    await updateProject(pid, (pp) => { pp.film = { ...(pp.film || {}), research: run.research.slice(-12), journal: [...(pp.film?.journal || []), ...run.journal].slice(-120) }; });
  }
  const end = run.end || { kind: 'replied' as const, message: "I couldn't finish that. Say “try again” and I'll have another go." };
  if (end.kind === 'finished') {
    const p = await getProject(pid);
    if (!p.film?.html || !p.film?.lines?.length) throw new UserFacingError("I couldn't finish the film this time. Say “try again” and I'll have another go.", 'film_incomplete', true);
    log('Mixing the voice and the music');
    await filmAudio(pid);
  }
  slog('film', 'turn', { project: pid, end: end.kind, ms: Date.now() - t0, looks: run.looks, reviews: run.reviews, reads: run.research.length, revised: hadFilm });
  return end;
}

const firstSentence = (s: string) => { const x = s.replace(/\s+/g, ' ').trim(); const m = x.match(/^(.{20,160}?[.!?])(\s|$)/); return (m ? m[1] : x.slice(0, 140)).trim(); };
const note = (run: Run, kind: string, text: string) => run.journal.push({ at: new Date().toISOString(), kind, text: text.slice(0, 2000) });

/** An ffmpeg scale to at most `w` wide and 3000px tall: with over 20 pictures in a request, the API refuses any side over 3000px. */
const within = (w: number) => `scale='min(${w},iw)':'min(3000,ih)':force_original_aspect_ratio=decrease:force_divisible_by=2`;

/** Pictures stay in the conversation: changing an earlier message throws away the cache of everything after it (and the
 *  thinking tied to it), which costs far more than reading old frames from the cache. Only when a long session nears the
 *  API's limits (pictures per request, request size) are all but the last two looks replaced, in one go. */
export function pruneImages(messages: any[], max = { images: 80, bytes: 20_000_000 }) {
  const pics = (m: any): any[] => (m.role === 'user' && Array.isArray(m.content) ? m.content.flatMap((b: any) => (b.type === 'image' ? [b] : b.type === 'tool_result' && Array.isArray(b.content) ? b.content.filter((x: any) => x.type === 'image') : [])) : []);
  const all = messages.flatMap(pics);
  if (all.length <= max.images && all.reduce((n, x) => n + (x.source?.data?.length || 0), 0) <= max.bytes) return;
  for (const m of messages.slice(1).filter((x) => pics(x).length).slice(0, -2)) for (const b of m.content) if (b.type === 'tool_result' && Array.isArray(b.content)) b.content = b.content.map((x: any) => (x.type === 'image' ? { type: 'text', text: '[a frame you already looked at]' } : x));
}

/** What a chat message said, for the transcript Claude reads each turn. */
function said1(m: any) {
  const parts = [String(m.text || '').trim()];
  for (const a of m.attachments || []) parts.push(`[attached ${a.kind}: ${a.label}]`);
  for (const c of m.cards || []) if (c.kind === 'form') parts.push(`[asked with a form: ${c.title}]`); else if (c.kind === 'render') parts.push('[showed the rendered video]');
  return parts.filter(Boolean).join(' ').slice(0, 900);
}

async function context(p: Project, voices: any[], said: string) {
  const i = p.intake; const f = p.film || {};
  const [W, H] = DIMS[filmFormat(p)];
  const cast = f.voice || p.cast.members[0]?.voiceId || i.voiceId || config.defaultVoice;
  const say = Object.entries(i.pronounce || {}).map(([w, s]) => `${w} → ${s}`).join(', ');
  const chat = p.chat.filter((m: any) => m.role === 'user' || String(m.text || '').trim() || (m.cards || []).some((c: any) => c.kind === 'form' || c.kind === 'render')).slice(-40);
  const parts: string[] = [];
  parts.push(`THE CONVERSATION SO FAR (oldest first; "Person" is who you are working with)\n${chat.map((m: any) => `${m.role === 'user' ? 'Person' : 'You'}: ${said1(m)}`).join('\n') || '(nothing yet)'}`);
  parts.push(`WHAT THEY JUST SAID: “${said}”`);
  if (f.notes) parts.push(`YOUR NOTES FROM EARLIER TURNS\n${f.notes}`);
  parts.push(`THIS VIDEO: title “${p.name}” · target ${i.length}s · frame ${W}x${H} (${filmFormat(p)})${i.formats?.length > 1 ? ` · they also want ${i.formats.filter((x: string) => x !== filmFormat(p)).join(', ')}` : ''}${say ? `\nPronounce: ${say} (use these respellings in "say")` : ''}`);
  if (f.html) parts.push(`THE CURRENT FILM (${W}x${H}, ${f.total}s, version ${f.version || 1})\n${f.voiceless ? 'On-screen beats and timings (NO VOICEOVER):' : 'Script and timings:'}\n${(f.lines || []).map((l: any) => `${l.start.toFixed(2)}-${l.end.toFixed(2)} ${l.text}${l.say && l.say !== l.text ? ` (say: ${l.say})` : ''}`).join('\n')}\nScenes: ${(f.scenes || []).map((s: any) => `${s.name} ${s.start}-${s.end}`).join(' · ')}\nFonts: ${(f.fonts || []).join(', ')} · Voice: ${f.voice || cast}${f.score ? `\nSoundtrack: ${(f.score.sections || []).map((x: any) => `${x.from}-${x.to}s ${x.prompt}`).join(' | ')}${(f.score.effects || []).length ? ` · effects: ${f.score.effects.map((x: any) => `${x.lands ? 'lands ' : ''}${x.at}s ${x.prompt}`).join(' | ')}` : ''}` : f.musicPrompt ? ` · Music: ${f.musicPrompt}` : ''}\n\nComposition:\n${f.html}`);
  const looks = p.sources.filter((s: any) => s.meta?.look);
  parts.push(`THE BRAND'S OWN LOOK (measured on their site)\n${looks.map((s: any) => `${s.label}: type ${JSON.stringify(s.meta.look)}${s.meta.palette ? ` · colours by use: ${s.meta.palette.join(', ')}` : ''}${s.meta.brandColor ? ` · button colour ${s.meta.brandColor}` : ''}`).join('\n') || '(no site read yet)'}${brandBlock(p).trim() ? '\n' + brandBlock(p).trim() : ''}`);
  const vis = p.visuals.filter((v) => v.use).map((v) => `- ${assetName(p, v)}: ${v.kind}, ${v.w}x${v.h}${v.origin?.startsWith('upload') || v.origin === 'upload' ? ' · UPLOADED BY THE PERSON' : ''}${v.description ? ` · ${v.description}` : ''}`).join('\n');
  const vectors = p.visuals.filter((v: any) => v.use && v.svg && fs.existsSync(projectPath(p.id, v.svg))).map((v: any) => ({ name: assetName(p, v), src: fs.readFileSync(projectPath(p.id, v.svg), 'utf8') })).filter((x) => x.src.length <= 12000);
  if (vectors.length) parts.push(`VECTORS THEY GAVE YOU (cleaned SVG source; inline it and set your own colours)\n${vectors.map((x) => `${x.name}:\n${x.src}`).join('\n\n')}`);
  parts.push(`THIS VIDEO'S ASSETS (use by name)\n${vis || '(none yet: use the Library, ask for a logo if you need one, or set the name in type; never draw a logo)'}`);
  const bf = Object.entries(f.brandFonts || {}) as [string, any[]][];
  if (bf.length || (f.fontsMissing || []).length) parts.push(`THE BRAND'S OWN FONTS (the families their site is set in, loaded for this film: use these for headings and body before anything else): ${bf.map(([fam, files]) => `${fam} (${files.map((x: any) => x[0] + (x[3] ? ' italic' : '')).join('/')})`).join(', ') || '(none could be loaded)'}${(f.fontsMissing || []).length ? `\nNot available (not open fonts): ${f.fontsMissing.join(', ')}; use the closest family below.` : ''}`);
  parts.push(`FONTS AVAILABLE: ${Object.entries(FONTS).map(([fam, d]: any) => `${fam} (${d.files.map((x: any) => (x[2] ? `${x[0]}-${x[2]}` : x[0]) + (x[3] ? ' italic' : '')).join('/')})`).join(', ')}`);
  parts.push(`VOICES: ${voices.slice(0, 30).map((v: any) => `${v.id} ${v.name} (${Object.values(v.labels || {}).join(', ')})`).join('; ') || '(default)'}\nCurrent voice: ${cast}${i.voiceNote ? ` · they asked for: ${i.voiceNote}` : ''}`);
  const sk = await projectSkills(p.id).catch(() => ({ on: [] as any[], available: [] as any[] }));
  const have = new Set([...sk.on, ...sk.available].map((x: any) => x.name));
  const builtins = BUILTIN_SKILLS.filter((b) => (b.group === 'ads' || b.group === 'style') && !have.has(b.name));
  parts.push(`TEAM SKILLS\nOn for this video: ${sk.on.map((x: any) => x.name).join(', ') || 'none'}\nAvailable: ${[...sk.available.map((x: any) => `${x.name} (${String(x.description || '').slice(0, 110)})`), ...builtins.map((b) => `${b.name} (${b.description.slice(0, 110)})`)].join('; ') || 'none'}${sk.on.length ? await skillBlock(p.id, 'storyboard', p).catch(() => '') : ''}`);
  if (run0Read(f).length) parts.push(`PAGES YOU ALREADY READ: ${run0Read(f).join(', ')}`);
  const src = corpus(p);
  parts.push(src.trim() ? `SOURCES (read for you; links under each page)\n${src.slice(0, f.html ? 30000 : 60000)}` : 'SOURCES: none yet.');
  const content: any[] = [{ type: 'text', text: parts.join('\n\n') }];
  // see the real things: the logo, what the person uploaded, a couple of screens
  const pics = [...p.visuals.filter((x) => x.use && x.kind === 'logo').slice(0, 1), ...p.visuals.filter((x) => x.use && /upload/.test(String(x.origin || ''))).slice(0, 4), ...p.visuals.filter((x) => x.use && x.kind === 'screenshot' && !/upload/.test(String(x.origin || ''))).slice(0, 2)];
  for (const v of [...new Set(pics)]) {
    try { const b = await ffmpeg(['-i', projectPath(p.id, v.file), '-vf', within(1000), '-frames:v', '1', '-f', 'image2', '-c:v', 'mjpeg', '-q:v', '4', '-']); content.push({ type: 'text', text: `asset ${assetName(p, v)}:` }, { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: b.toString('base64') } }); } catch { /* an unreadable picture is left out */ }
  }
  return content;
}
const run0Read = (f: any) => (f.research || []).map((r: any) => r.url);
/** The name a film uses for a visual: "logo" for the brand's logo, its id otherwise. */
const assetName = (p: Project, v: any) => (v.kind === 'logo' && (v.id === p.intake.logoVisual || !p.visuals.some((x) => x.kind === 'logo' && x.use && x.id === p.intake.logoVisual) && v === p.visuals.find((x) => x.kind === 'logo' && x.use)) ? 'logo' : v.id);

export const filmFormat = (p: Project) => (p.film?.format || (p.intake.formats || [])[0] || '4x5') as '4x5' | '9x16' | '1x1';

// ───────────────────────── the tools ─────────────────────────
async function runTool(run: Run, name: string, a: any): Promise<{ content: any[]; isError?: boolean }> {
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
  if (name === 'ask' || name === 'reply') {
    const message = String(a.message || '').trim(); if (!message) return text('Say something.', true);
    const options = name === 'ask' ? (Array.isArray(a.options) ? a.options.map(String).filter(Boolean).slice(0, 4) : []) : undefined;
    run.end = { kind: name === 'ask' ? 'asked' : 'replied', message, options };
    note(run, name, message);
    return text(name === 'ask' ? 'Posted. Your turn ends here; their answer comes back to you.' : 'Posted.');
  }
  if (name === 'settings') {
    const len = Number(a.length); const fmt = DIMS[a.format] ? a.format : undefined; const title = String(a.title || '').trim().slice(0, 80);
    await updateProject(pid, (pp) => {
      if (title) pp.name = title;
      if (len >= 6 && len <= 180) pp.intake.length = Math.round(len);
      if (fmt) { pp.intake.formats = [fmt, ...(pp.intake.formats || []).filter((x: string) => x !== fmt)] as any; if (pp.film) pp.film.format = fmt; }
    });
    note(run, 'settings', JSON.stringify({ title, length: len || undefined, format: fmt }));
    return text(`Set${title ? ` title “${title}”` : ''}${len ? ` · ${Math.round(len)}s` : ''}${fmt ? ` · ${fmt}` : ''}.`);
  }
  if (name === 'skills') {
    const used: string[] = []; const missing: string[] = [];
    for (const n of (a.use || []).map(String)) { const hit = await toggleSkill(pid, n, true).catch(() => null); if (hit) used.push(hit.name); else { const b = BUILTIN_SKILLS.find((x) => x.name === slugify(n) || x.id === slugify(n)); const got = b ? await useBuiltins(pid, [b.id]).catch(() => []) : []; if (got.length) used.push(...got); else missing.push(n); } }
    for (const n of (a.drop || []).map(String)) await toggleSkill(pid, n, false).catch(() => null);
    const block = await skillBlock(pid, 'storyboard').catch(() => '');
    run.log(`Using skills${used.length ? ': ' + used.join(', ') : ''}`); note(run, 'skills', JSON.stringify({ use: used, drop: a.drop || [], missing }));
    return text(`${used.length ? `On: ${used.join(', ')}. ` : ''}${missing.length ? `No skill called ${missing.join(', ')} (see the list you were given). ` : ''}${block ? `Skills now on, follow them:${block}` : 'No skills are on.'}`, !used.length && !!missing.length);
  }
  if (name === 'library') return libraryTool(run, String(a.query || ''));
  if (name === 'use_library') {
    const ws = currentContext()?.workspaceId; if (!ws) return text('There is no team Library here.', true);
    const ids = (a.ids || []).map(String).slice(0, 12);
    run.log(`Adding ${ids.length} Library item${ids.length === 1 ? '' : 's'}`); note(run, 'use_library', ids.join(', '));
    const added = await attachToProject(pid, ids, ws);
    const p = await getProject(pid);
    return text(added.length ? `Added. Use them by these names: ${added.map((x: any) => { const v = p.visuals.find((y) => y.id === x.visualId); return v ? `${assetName(p, v)} (${v.kind}, ${v.w}x${v.h}${v.description ? ', ' + v.description : ''})` : x.visualId; }).join('; ')}` : 'Nothing was added (unknown ids?).', !added.length);
  }
  if (name === 'review') return review(run, a.format);
  if (name === 'record_voice') return recordVoice(run, a);
  if (name === 'set_beats') {
    const beats = (Array.isArray(a.beats) ? a.beats : []).map((b: any) => ({ text: String(b?.text || '').trim().slice(0, 300), hold: b?.hold, gap: b?.gap })).filter((b: any) => b.text);
    if (!beats.length) return text('Give at least one beat with its text.', true);
    const tl = beatTimeline(beats, a.tail);
    run.log(`Timing the film to its words (${beats.length} beats, no voiceover)`); note(run, 'beats', `${beats.length} beats, ${tl.total}s`);
    await updateProject(pid, (pp) => { pp.film = { ...(pp.film || {}), lines: tl.lines, total: tl.total, voiceless: true, voice: undefined, format: filmFormat(pp) }; pp.audioHash = undefined; });
    return text(`Timed, no voiceover. Film length ${tl.total}s.\n${tl.lines.map((l, k) => `${k + 1}. ${l.start.toFixed(2)}–${l.end.toFixed(2)}  ${l.text}`).join('\n')}`);
  }
  if (name === 'set_soundtrack') {
    const p0 = await getProject(pid); const total = Number(p0.film?.total) || 0;
    if (!total) return text('Record the voice first: the soundtrack is timed to it.', true);
    if (Array.isArray(a.sections) && a.sections.length > 3) return text(`That is ${a.sections.length} music sections. Each one is a different generated piece (its own tempo and key), so every change sounds like the track was swapped. Use at most 3 (hook, body, ending), with the body as one continuous track, and change only on the turn and the payoff. Nothing was generated.`, true);
    const secs = (Array.isArray(a.sections) ? a.sections : []).slice(0, 3).map((x: any) => ({ from: Math.max(0, +x.from || 0), to: Math.min(total, +x.to || 0), prompt: String(x.prompt || '').slice(0, 400) })).filter((x: any) => x.prompt && x.to - x.from >= 1);
    const fx = (Array.isArray(a.effects) ? a.effects : []).slice(0, 14).map((x: any) => ({ at: Math.max(0, Math.min(total, +x.at || 0)), prompt: String(x.prompt || '').slice(0, 300), seconds: Math.max(0.5, Math.min(5, +x.seconds || 2)), lands: !!x.lands, level: ['loud', 'medium', 'soft'].includes(x.level) ? x.level : 'medium' })).filter((x: any) => x.prompt);
    if (!secs.length && !fx.length) return text('Give at least one section (from, to, prompt) or effect (at, prompt).', true);
    run.log(`Scoring the film (${secs.length} music section${secs.length === 1 ? '' : 's'}, ${fx.length} sound effect${fx.length === 1 ? '' : 's'})`);
    note(run, 'soundtrack', `${secs.map((x: any) => `${x.from}-${x.to} ${x.prompt}`).join(' | ')}${fx.length ? ' || ' + fx.map((x: any) => `${x.lands ? '→' : ''}${x.at} ${x.prompt}`).join(' | ') : ''}`);
    // a long section is generated as a loop and looped; a short one is one clip of about its length. Each cue stands on
    // its own: one that fails (out of credits, a plan limit) never throws away the ones already made and paid for.
    const failed: string[] = []; const why = (e: any) => String(e?.message || e).slice(0, 140);
    const made: any[] = [];
    const secRes = await Promise.allSettled(secs.map((x: any) => generateSound(pid, x.prompt, Math.min(30, x.to - x.from + 1.5), x.to - x.from > 28)));
    secRes.forEach((r, k) => { const x: any = secs[k]; if (r.status === 'fulfilled') made.push({ ...x, file: r.value }); else failed.push(`music ${x.from}-${x.to}s "${x.prompt.slice(0, 50)}": ${why(r.reason)}`); });
    const madeFx: any[] = [];
    for (let i = 0; i < fx.length; i += 4) {
      const batch = fx.slice(i, i + 4); const res = await Promise.allSettled(batch.map((x: any) => generateSound(pid, x.prompt, x.seconds, false)));
      res.forEach((r, k) => { const x: any = batch[k]; if (r.status === 'fulfilled') madeFx.push({ at: x.at, prompt: x.prompt, lands: x.lands, level: x.level, file: r.value }); else failed.push(`effect at ${x.at}s "${x.prompt.slice(0, 50)}": ${why(r.reason)}`); });
    }
    if (!made.length && !madeFx.length) return text(`No sound could be made, so the film keeps the soundtrack it had. ${failed.slice(0, 3).join(' · ')}`, true);
    const score: Score = { sections: made.map((x: any) => ({ from: x.from, to: x.to, prompt: x.prompt, file: x.file })), effects: madeFx };
    await updateProject(pid, (pp) => { pp.film = { ...(pp.film || {}), score }; pp.audioHash = undefined; });
    const gaps: string[] = []; let at = 0;
    for (const x of [...score.sections].sort((m, n) => m.from - n.from)) { if (x.from - at >= 0.8) gaps.push(`${at.toFixed(1)}-${x.from.toFixed(1)}s`); at = Math.max(at, x.to); }
    if (total - at >= 0.8) gaps.push(`${at.toFixed(1)}-${total.toFixed(1)}s`);
    return text(`Soundtrack set: ${score.sections.length} music section(s), ${score.effects.length} effect(s).${failed.length ? ` NOT MADE (${failed.length}): ${failed.join(' · ')}. Call set_soundtrack again to retry them (what was made is kept and costs nothing again), or work without them.` : ''}${gaps.length ? ` No music (silence under the voice) at ${gaps.join(', ')}: make sure that is meant.` : ''} The mix is rebuilt for the preview.`);
  }
  if (name === 'set_music') {
    const prompt = String(a.prompt || '').slice(0, 400); run.log('Making the music bed'); note(run, 'music', prompt);
    const buf = await generateBed(prompt);
    fs.mkdirSync(projectPath(pid, 'film'), { recursive: true });
    fs.writeFileSync(projectPath(pid, 'film/music.mp3'), buf);
    await updateProject(pid, (pp) => { pp.film = { ...(pp.film || {}), music: 'film/music.mp3', musicPrompt: prompt, score: undefined }; pp.audioHash = undefined; });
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
    const fonts = (a.fonts || p.film?.fonts || []).filter((f: string) => (FONTS as any)[f] || p.film?.brandFonts?.[f]);
    const logo = p.visuals.find((v) => v.use && v.kind === 'logo' && v.id === p.intake.logoVisual) || p.visuals.find((v) => v.use && v.kind === 'logo');
    const assets: Record<string, string> = Object.fromEntries(p.visuals.filter((v) => v.use).map((v) => [v.id, v.id]));
    if (logo) assets.logo = logo.id;
    await updateProject(pid, (pp) => { pp.film = { ...(pp.film || {}), html, fonts, assets, ...(a.libs ? { libs: (a.libs as string[]).filter((x) => x === 'three') } : {}), format: filmFormat(pp), scenes: a.scenes || pp.film?.scenes || [], text: a.text || pp.film?.text || [], version: (pp.film?.version || 0) + 1 }; pp.audioHash = undefined; });
    run.log(name === 'write_film' ? 'Writing the film' : 'Revising the film'); note(run, name, `${Math.round(html.length / 1000)} KB${a.scenes ? ` · ${a.scenes.map((s: any) => s.name).join(' / ')}` : ''}`);
    return text(`Saved (${Math.round(html.length / 1000)} KB). Now look at it.`);
  }
  if (name === 'look') return look(run, (a.times || []).map(Number).filter((x: number) => Number.isFinite(x) && x >= 0).slice(0, 10), a.format);
  if (name === 'finish') {
    const p = await getProject(pid); const probs: string[] = [];
    if (!p.film?.lines?.length) probs.push('No timeline yet: call record_voice (a voiceover) or set_beats (no voiceover).');
    if (!p.film?.html) probs.push('No film written: call write_film.');
    if (!run.reviews) probs.push('You have not reviewed the whole film yet: call review, fix what you see, and look closely at the transitions.');
    const bad = p.film?.html ? untraced(p, run) : [];
    // the whole film, every half second: a frame with nothing on it but the caption is a hole between scenes
    if (p.film?.html && run.finishTries < 3) { const holes = await emptyMoments(run).catch(() => []); if (holes.length) probs.push(`These moments are empty (nothing but the background${'/'}caption on screen): ${holes.map((x) => x.toFixed(1) + 's').join(', ')}. Bring the next scene in earlier or hold the previous one, then look at those moments.`); }
    if (bad.length) probs.push(`These numbers are on screen or spoken but are not in any source you were given or read: ${bad.join(', ')}. Use a real figure from the sources (read_page the page that has it) or say it in words.`);
    if (probs.length && run.finishTries++ < 3) return text(`Not done yet:\n- ${probs.join('\n- ')}`, true);
    await updateProject(pid, (pp) => { if (pp.film) { pp.film.summary = String(a.summary || ''); if (a.notes) pp.film.notes = String(a.notes).slice(0, 4000); } });
    note(run, 'finish', String(a.summary || ''));
    run.end = { kind: 'finished', message: String(a.summary || '') };
    return text('Done. The person sees the film now.');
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
  if (!f.lines?.length || f.voiceless) return; // a film with no voiceover has nothing to re-record
  await recordVoice({ pid, log, looks: 0, reviews: 0, finishTries: 0, research: [], journal: [] }, { lines: f.lines.map((l: any) => ({ text: l.text, say: l.say })), voice: f.voice, gaps: f.gaps, hold: f.hold });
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
  // takes: a line asked for fresh gets a new take; every other line keeps the take it last had (not the first one cached)
  const takes: Record<string, string> = { ...(p.film?.takes || {}) }; const fresh = new Set((a.fresh || []).map((n: any) => Number(n) - 1));
  const notes: string[] = [];
  for (const [k, l] of lines.entries()) {
    const key = `${voice}|${spoken(l)}`; if (fresh.has(k)) takes[key] = `take-${Date.now()}-${k}`;
    const r = await synthLine(pid, spoken(l), voice, { energy: 'balanced', prev: lines[k - 1] ? spoken(lines[k - 1]) : undefined, next: lines[k + 1] ? spoken(lines[k + 1]) : undefined, take: takes[key] });
    // tell the director when a take ran on into the next line (it is trimmed in the mix; a fresh take may sound more natural)
    const lw = r.words?.[r.words.length - 1]; const se = lw ? await speechEnd(projectPath(pid, r.file), lw.s).catch(() => null) : null;
    if (se && se.keep < se.dur - 0.05) notes.push(`Line ${k + 1} ran on into the next line (the extra ${(se.dur - se.keep).toFixed(2)}s is trimmed in the mix). A fresh take (fresh: [${k + 1}]) may sound more natural; your call.`);
    t += Number(a.gaps?.[k] ?? (k === 0 ? 0.4 : 0.35));
    const ws = realWords(r.words, pron);
    const shown = l.text.split(/\s+/); const words = ws.length === shown.length ? ws.map((w: any, j: number) => ({ ...w, w: shown[j] })) : ws;
    const end = words.length ? words[words.length - 1].e : r.duration;
    out.push({ text: l.text, say: l.say, start: +t.toFixed(3), end: +(t + end).toFixed(3), file: r.file, words: words.map((w: any) => ({ w: w.w, s: +(t + w.s).toFixed(3), e: +(t + w.e).toFixed(3) })) });
    t += end;
  }
  const total = +(t + Number(a.hold ?? 3)).toFixed(2);
  await updateProject(pid, (pp) => { pp.film = { ...(pp.film || {}), lines: out, total, voiceless: false, voice, takes, gaps: lines.map((_: any, k: number) => Number(a.gaps?.[k] ?? (k === 0 ? 0.4 : 0.35))), hold: Number(a.hold ?? 3), format: filmFormat(pp) }; pp.audioHash = undefined; });
  const words = out.reduce((n, l) => n + l.text.split(/\s+/).length, 0);
  // the scene list is not re-timed with the voice: say so when it no longer fits, so the director restates it
  const sc: any[] = p.film?.scenes || []; const lastEnd = sc.length ? Number(sc[sc.length - 1].end) : total;
  const stale = sc.length && Math.abs(lastEnd - total) > 0.05 ? `\nYour scene list ends at ${lastEnd}s but the film is now ${total}s: pass the re-timed scenes with your next edit_film.` : '';
  return { content: [{ type: 'text', text: `Recorded. Film length ${total}s (${words} words; target ${p.intake.length}s).${stale}${notes.length ? '\n' + notes.join('\n') : ''}\n${out.map((l, k) => `${k + 1}. ${l.start.toFixed(2)}–${l.end.toFixed(2)}  ${l.text}\n   ${l.words.map((w: any) => `${w.w}@${w.s.toFixed(2)}`).join(' ')}`).join('\n')}` }] };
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

/** The whole film on one sheet (a frame a second), rendered by the real player, plus the empty moments. */
async function review(run: Run, fmt?: string) {
  const pid = run.pid; const p = await getProject(pid);
  if (!p.film?.html) return { content: [{ type: 'text', text: 'There is no film yet: write_film first.' }], isError: true };
  const total = Number(p.film.total) || 0;
  const format = (fmt && DIMS[fmt] ? fmt : filmFormat(p)) as keyof typeof DIMS; const [W, H] = DIMS[format];
  const step = total > 40 ? total / 40 : 1; const times: number[] = []; for (let t = 0.5; t < total; t += step) times.push(+t.toFixed(2));
  run.reviews++; run.log(`Reviewing the whole film (${times.length} frames)`); note(run, 'review', `${times.length} frames`);
  if (!run.srv) run.srv = await staticServer(pid);
  const b = await browser(run); const page = await b.newPage({ viewport: { width: W, height: H } });
  const errors: string[] = []; page.on('pageerror', (e: any) => errors.push(String(e.message || e)));
  try {
    await page.addInitScript((c: any) => { (window as any).__COMP__ = c; }, toComposition(p));
    await page.goto(`${run.srv.base}/engine/player.html?render=1&format=${format}&assetBase=/p/`);
    await page.waitForFunction(() => (window as any).ready, null, { timeout: 60000 }); await page.evaluate(() => (window as any).ready);
    const shots: Buffer[] = []; const holes: number[] = []; const sparse: [number, number][] = [];
    for (const t of times) {
      await page.evaluate((x: number) => (window as any).render(x), t);
      const shot = await page.screenshot({ type: 'jpeg', quality: 80 }); shots.push(shot);
      if (await flat(shot, W, H)) holes.push(t);
      else { const fl = await frameFill(shot, W, H).catch(() => 1); if (fl < 0.25) sparse.push([t, fl]); }
    }
    const cols = 8; const tw = 200; const th = Math.round((tw * H) / W);
    const sheet = await ffmpeg(['-f', 'image2pipe', '-c:v', 'mjpeg', '-i', '-', '-vf', `scale=${tw}:${th},tile=${cols}x${Math.ceil(times.length / cols)}:padding=4:color=white,${within(3000)}`, '-frames:v', '1', '-f', 'image2', '-c:v', 'mjpeg', '-q:v', '4', '-'], Buffer.concat(shots));
    // every scene change, frame by frame around the cut: a handover can dip to an empty frame for a few frames, which a
    // sheet sampled once a second never shows (found on a direct film: three near-black cuts, caught only on the mp4)
    const cuts = sceneCuts(p.film, total); const rows: Buffer[] = []; const dips: number[] = [];
    for (const c of cuts) {
      const level: number[] = [];
      for (const d of [-0.2, -0.1, 0, 0.1, 0.2]) {
        await page.evaluate((x: number) => (window as any).render(x), Math.max(0, Math.min(total - 0.04, c + d)));
        const shot = await page.screenshot({ type: 'jpeg', quality: 75 });
        level.push(await busy(shot, W, H));
        if (d === -0.2 || d === 0 || d === 0.2) rows.push(shot);
      }
      if (isDip(level)) dips.push(c);
    }
    let cutSheet: Buffer | null = null;
    if (cuts.length) cutSheet = await ffmpeg(['-f', 'image2pipe', '-c:v', 'mjpeg', '-i', '-', '-vf', `scale=${Math.round(tw * 0.8)}:${Math.round(th * 0.8)},tile=6x${Math.ceil(cuts.length / 2)}:padding=4:color=white,${within(3000)}`, '-frames:v', '1', '-f', 'image2', '-c:v', 'mjpeg', '-q:v', '4', '-'], Buffer.concat(rows));
    const progErr = await page.evaluate(() => (window as any).__programErrors || []).catch(() => []);
    const all = [...new Set([...errors, ...progErr])];
    return { content: [
      { type: 'text', text: `The whole film, ${format}, ${times.length} frames left to right, top to bottom, ${cols} per row, at ${times.map((t) => t.toFixed(1)).join(', ')}s. Lines: ${(p.film.lines || []).map((l: any) => `${l.start.toFixed(1)}s “${l.text}”`).join(' · ')}` },
      { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: sheet.toString('base64') } },
      { type: 'text', text: `${holes.length ? `EMPTY MOMENTS (only background/caption): ${holes.map((t) => t.toFixed(1) + 's').join(', ')}.` : 'No empty moments.'}${sparse.length ? ` SPARSE FRAMES (content covers under a quarter of the picture): ${sparse.map(([t, f]) => `${t.toFixed(1)}s (${Math.round(f * 100)}%)`).join(', ')}. A deliberate breath can stay; a small headline over a bare frame usually should grow to carry the frame. Your call.` : ''}${all.length ? ` SCRIPT ERRORS: ${all.slice(0, 6).join(' | ')}` : ''}` },
      ...(cutSheet ? [
        { type: 'text', text: `EVERY SCENE CHANGE, two per row, each as three frames: 0.2s before, on the cut, 0.2s after. Cuts at ${cuts.map((t) => t.toFixed(2)).join(', ')}s. Look for leftovers of the last scene, half-drawn text, and frames that go empty.` },
        { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: cutSheet.toString('base64') } },
        { type: 'text', text: dips.length ? `DIPS: at ${dips.map((t) => t.toFixed(2) + 's').join(', ')} the frame goes nearly empty during the change (one scene is gone before the next arrives). Overlap them or cut on the word.` : 'No dips at the scene changes.' },
      ] : []),
    ] };
  } finally { await page.close().catch(() => {}); }
}

/** A frame whose upper 78% (above the caption band) is one flat colour. */
/** A timeline from on-screen text, for a film with no voiceover: each beat is on screen for its reading time (about
 *  3.3 words a second, at least 1.2s) plus its hold, after its gap. Same shape as recorded voice lines (no audio file),
 *  so every word can still be landed on with TC.at, and the soundtrack and review work unchanged. */
export function beatTimeline(beats: { text: string; hold?: number; gap?: number }[], tail?: number) {
  let t = 0; const lines: { text: string; start: number; end: number; words: { w: string; s: number; e: number }[] }[] = [];
  beats.forEach((b, i) => {
    t += Math.max(0, Math.min(3, Number.isFinite(+b.gap!) ? +b.gap! : i === 0 ? 0.4 : 0.2));
    const ws = b.text.split(/\s+/).filter(Boolean); const read = Math.max(1.2, ws.length / 3.3);
    const per = Math.min(0.45, read / Math.max(1, ws.length)); // words appear at a natural pace, then the beat holds
    const words = ws.map((w, k) => ({ w, s: +(t + k * per).toFixed(3), e: +(t + (k + 1) * per).toFixed(3) }));
    const end = t + read + Math.max(0, Math.min(4, Number.isFinite(+b.hold!) ? +b.hold! : 0.4));
    lines.push({ text: b.text, start: +t.toFixed(3), end: +end.toFixed(3), words }); t = end;
  });
  return { lines, total: +(t + Math.max(1, Math.min(6, Number.isFinite(+tail!) ? +tail! : 2.5))).toFixed(2) };
}

/** Where the film changes scene: the scene list's starts, or the voice lines' when there is no list. */
export function sceneCuts(film: any, total: number) {
  const src = (film?.scenes?.length ? film.scenes.map((x: any) => +x.start) : (film?.lines || []).map((l: any) => +l.start)).filter((t: number) => t > 0.3 && t < total - 0.3).sort((a: number, b: number) => a - b);
  const out: number[] = []; for (const t of src) if (!out.length || t - out[out.length - 1] > 0.4) out.push(t);
  return out.slice(0, 16);
}
/** A cut that dips: the frames on the cut hold much less than both sides (levels at -0.2, -0.1, 0, +0.1, +0.2s). */
export function isDip(level: number[]) {
  const [a, , , , e] = level; const inner = Math.min(level[1], level[2], level[3]); const outer = Math.min(a, e);
  return outer >= 6 && inner < outer * 0.5; // measured: a dip frame ~6 between scenes of 16-32; a clean handover stays above half
}
/** How much of the picture (above the captions) has something in it, 0..1: the share of tiles that differ from the
 *  background (the frame's most common colour) or have detail of their own. Information for the director, not a rule:
 *  a held breath can be deliberately empty; a headline parked at the top over a bare frame usually is not. */
export async function frameFill(shot: Buffer, W: number, H: number) {
  const cw = 48, ch = Math.round(48 * (H * 0.78) / W);
  const px = await ffmpeg(['-i', '-', '-vf', `crop=${W}:${Math.round(H * 0.78)}:0:0,scale=${cw}:${ch},format=gray`, '-f', 'rawvideo', '-'], shot);
  const hist = new Array(32).fill(0); for (const v of px) hist[v >> 3]++;
  const bg = hist.indexOf(Math.max(...hist)) * 8 + 4;
  const t = 4; let busy = 0, all = 0;
  for (let ty = 0; ty + t <= ch; ty += t) for (let tx = 0; tx + t <= cw; tx += t) {
    let m = 0, d = 0, lo = 255, hi = 0;
    for (let y = ty; y < ty + t; y++) for (let x = tx; x < tx + t; x++) { const v = px[y * cw + x]; m += v; d += Math.abs(v - bg); lo = Math.min(lo, v); hi = Math.max(hi, v); }
    all++; if (d / (t * t) > 14 || hi - lo > 40) busy++;
  }
  return all ? busy / all : 0;
}

/** How much is on screen above the captions: the spread of grey levels (a flat or near-black frame is about 0-3). */
async function busy(shot: Buffer, W: number, H: number) {
  const px = await ffmpeg(['-i', '-', '-vf', `crop=${W}:${Math.round(H * 0.78)}:0:0,scale=48:48,format=gray`, '-f', 'rawvideo', '-'], shot);
  let m = 0; for (const v of px) m += v; m /= px.length; let sd = 0; for (const v of px) sd += (v - m) ** 2;
  return Math.sqrt(sd / px.length);
}

async function flat(shot: Buffer, W: number, H: number) {
  const px = await ffmpeg(['-i', '-', '-vf', `crop=${W}:${Math.round(H * 0.78)}:0:0,scale=48:48,format=gray`, '-f', 'rawvideo', '-'], shot);
  let m = 0; for (const v of px) m += v; m /= px.length; let sd = 0; for (const v of px) sd += (v - m) ** 2;
  return Math.sqrt(sd / px.length) < 3;
}

/** The team Library: what matches, with thumbnails, so Claude can pick real screens. */
async function libraryTool(run: Run, query: string) {
  const ws = currentContext()?.workspaceId; if (!ws) return { content: [{ type: 'text', text: 'There is no team Library here.' }], isError: true };
  run.log(`Searching the Library${query ? ` for “${query.slice(0, 40)}”` : ''}`); note(run, 'library', query);
  const items: any[] = (await listLibrary(ws, { q: query || undefined, limit: 12 }).catch(() => [])) as any[];
  const list = Array.isArray(items) ? items : (items as any)?.items || [];
  if (!list.length) return { content: [{ type: 'text', text: `Nothing in the Library${query ? ` for “${query}”` : ''}.` }] };
  const content: any[] = [{ type: 'text', text: `${list.length} item(s):` }];
  for (const a of list.slice(0, 8)) {
    const an: any = a.analysis || {};
    content.push({ type: 'text', text: `${a.id}: ${a.title || a.product || ''}${a.url ? ` · ${a.url}` : ''}${an.summary ? ` · ${String(an.summary).slice(0, 160)}` : ''}` });
    try { const buf = await readLibraryFile(a.workspaceId, a.file); if (buf) { const small = await ffmpeg(['-i', '-', '-vf', within(480), '-frames:v', '1', '-f', 'image2', '-c:v', 'mjpeg', '-q:v', '5', '-'], buf); content.push({ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: small.toString('base64') } }); } } catch { /* no thumbnail */ }
  }
  return { content };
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
  const pool = [corpus(p), ...(run?.research || f.research || []).map((r: any) => r.text), p.intake.request || '', p.intake.mustSay || '', p.intake.cta || '', ...p.questions.map((q) => q.answer || ''), ...(p.chat || []).filter((m: any) => m.role === 'user').map((m: any) => m.text || '')].join('\n');
  const ok = new Set<string>(); for (const n of numbersIn(pool)) { ok.add(n); ok.add(n.replace(/[%kmbx]$/, '')); }
  // prose strings in the script: quoted text with letters and a space ("30,000 developers"), not CSS or coordinates
  const prose = [...String(f.html || '').matchAll(/(['"`])((?:(?!\1).){3,160}?)\1/g)].map((m) => m[2]).filter((s) => /[a-z]{3,}\s/i.test(s) && !/px|rgba?\(|#[0-9a-f]{3,6}\b|deg|cubic|ms\b|translate|scale\(/i.test(s));
  const said = [...(f.lines || []).map((l: any) => l.text), ...(f.text || []), programText(f.html || ''), ...prose];
  const bad = new Set<string>();
  for (const s of said) for (const n of numbersIn(s)) { const bare = n.replace(/[%kmbx]$/, ''); if (ok.has(n) || ok.has(bare) || /^(0?\d|1\d|20\d\d)$/.test(bare)) continue; bad.add(n); }
  return [...bad];
}
