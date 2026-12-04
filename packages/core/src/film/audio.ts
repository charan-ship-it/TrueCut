// The film's soundtrack: each recorded line at its place in the film, a music bed under it, mixed to broadcast-ish
// loudness (voice about -17 LUFS, music about -31, limited), the way the direct-Claude films were mixed.
//
// The music bed must never drop out. A generated clip is about 22 seconds and can carry its own dead air: a fade to
// silence at the end, or a hole in the middle. Looped as-is, a 30-second film had a second of near silence where the
// clip ran out and then jumped back to its start. So the bed is measured, its quiet stretches are cut out, and the
// cleaned clip is looped with crossfades for as long as the film runs.
//
// The bed is also present enough to carry the pauses: mixed 14 dB under the voice it left every gap between lines
// (where the scene changes land) sounding like the audio broke. Now it sits at about -23 LUFS and ducks under the
// voice while someone speaks, swelling back up in the pauses, the way an editor mixes a promo.
import fs from 'node:fs';
import crypto from 'node:crypto';
import { getProject, updateProject } from '@truecut/db';
import { projectPath } from '@truecut/storage';
import { config } from '@truecut/config';
import { ffmpeg, decodeAudio } from '../render/media';
import { elevenFetch } from '../system/eleven';

/** Generate a music bed: a seamless loop when the account's model supports it, a plain clip otherwise. */
export async function generateBed(prompt: string): Promise<Buffer> {
  const ask = (extra: Record<string, any>) => elevenFetch('/sound-generation', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: prompt, duration_seconds: 22, prompt_influence: 0.5, ...extra }), operation: 'music', what: 'Making the music', units: 22, unitKind: 'seconds' });
  let r: Response;
  try { r = await ask({ loop: true, model_id: 'eleven_text_to_sound_v2' }); }
  catch (e: any) { if (e?.code !== 'bad_request') throw e; r = await ask({}); }
  return Buffer.from(await r.arrayBuffer());
}

/** One sound from a prompt: a music section (loopable when long) or a sound effect. Cached by what was asked, so a revised
 *  soundtrack that keeps a cue does not pay for it again. Returns the project-relative file. */
export async function generateSound(pid: string, prompt: string, seconds: number, loop: boolean) {
  const dur = Math.max(0.5, Math.min(30, Math.round(seconds * 10) / 10));
  const rel = `film/sound/${crypto.createHash('sha1').update(JSON.stringify([prompt, dur, loop])).digest('hex').slice(0, 12)}.mp3`;
  if (fs.existsSync(projectPath(pid, rel))) return rel;
  const ask = (extra: Record<string, any>) => elevenFetch('/sound-generation', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: prompt, duration_seconds: dur, prompt_influence: 0.55, ...extra }), operation: loop ? 'music' : 'sfx', what: loop ? 'Making the music' : 'Making a sound effect', units: dur, unitKind: 'seconds' });
  let r: Response;
  if (loop) { try { r = await ask({ loop: true, model_id: 'eleven_text_to_sound_v2' }); } catch (e: any) { if (e?.code !== 'bad_request') throw e; r = await ask({}); } }
  else r = await ask({});
  fs.mkdirSync(projectPath(pid, 'film/sound'), { recursive: true });
  fs.writeFileSync(projectPath(pid, rel), Buffer.from(await r.arrayBuffer()));
  return rel;
}

/** A score the director wrote: music sections in film seconds (gaps between them are deliberate silence) and sound
 *  effects placed on moments (an impact AT a time; a riser or whoosh that LANDS on a time, i.e. ends there). */
export type ScoreSection = { from: number; to: number; prompt: string; file: string };
export type ScoreEffect = { at: number; prompt: string; file: string; lands?: boolean; level?: 'loud' | 'medium' | 'soft' };
export type Score = { sections: ScoreSection[]; effects: ScoreEffect[] };
const LEVEL = { loud: -3, medium: -9, soft: -16 }; // peak dBFS of an effect in the mix

export type LevelledSection = { from: number; to: number; file: string; parts: [number, number][]; gain?: number; hold?: number };
/** Each section: one constant gain to the music level; one that leads into a held beat: a hold that lands at HOLD_DB. */
export async function levelSections(secs: LevelledSection[], total: number) {
  await Promise.all(secs.map(async (s) => {
    if (!s.parts.length) return;
    const sp = sectionSpan(s, secs, total); const held = !sp.joins && sp.B - sp.A >= 0.2;
    const m = await sectionLevels(s.file, s.parts, sp.len, held ? sp.A + 0.5 : undefined, held ? sp.B : undefined).catch(() => null);
    if (!m || !Number.isFinite(m.all)) return;
    s.gain = levelGain(m.all);
    if (held && Number.isFinite(m.at)) s.hold = holdGain(m.at + 20 * Math.log10(s.gain));
  }));
  return secs;
}

/** Filter graph for a scored film. Inputs: the voice lines first (0..n-1), then each section's copies, then each effect.
 *  Sections loop their clip's sounding parts for their length, meet the next section with a short overlap so there is no
 *  dip, fade out into a deliberate silence, and duck under the voice; effects sit on top, not ducked. Output label [a]. */
/** How a section plays. Into the next section: a 1.5s crossfade past its end. Into a gap (the film's held beat) or the
 *  end: it does NOT stop dead; it falls to a quiet held level (HOLD, about -18 dB) that carries the pause and gives way
 *  when the next section arrives. A gap rendered as digital silence (-180 dB) sounded like the audio broke. */
export const XF = 1.5; export const HOLD = 0.126;
/** The least the music keeps under the voice: 0.2 = 14 dB down. */
export const DUCK_FLOOR = 0.2;
export function sectionSpan(s: { from: number; to: number }, all: { from: number; to: number }[], total: number) {
  const later = all.filter((o) => o !== s && o.from >= s.to - 0.05).map((o) => o.from);
  const next = later.length ? Math.min(...later) : total;
  const joins = next - s.to < 0.05 && next < total;
  const after = all.some((o) => o !== s && Math.abs(o.to - s.from) < 0.05); // a section hands over into this one
  const holdEnd = Math.min(next, s.to + 4); // a long gap is carried for up to 4s, then falls away
  const end = joins ? s.to + XF : holdEnd + (next < total ? 0.3 : 0);
  return { joins, after, len: Math.max(0.5, Math.min(total, end) - s.from), A: s.to - s.from, B: holdEnd - s.from };
}

/** The held beat lands at about this level (dBFS), whatever the clip is doing there. A fixed fraction of a clip that is
 *  itself fading out ("tension builds and decays") left the beat at -51 dB: heard as a gap again. */
export const HOLD_DB = -38; // about 15 dB under the music (-23): a near-silent bed, as trailer sound designers leave it
/** levelDb: the section's own level under the beat, after its constant gain. */
export const holdGain = (levelDb: number) => Math.max(0.05, Math.min(1, Math.pow(10, (HOLD_DB - levelDb) / 20)));

/** Measure a section as it will play (its looped sounding parts): its overall level, and its level from A to B seconds
 *  in (where a held beat sits), both in dBFS RMS. The mix then applies ONE constant gain per section: loudnorm's
 *  single-pass (dynamic) mode lifts quiet passages toward loud ones, which flattened the score and undid every hold. */
export async function sectionLevels(file: string, parts: [number, number][], len: number, A?: number, B?: number) {
  const bg = bedGraph(0, parts, len, 'b');
  const pcm = await ffmpeg([...Array.from({ length: bg.copies }, () => ['-i', file]).flat(), '-filter_complex', `${bg.graph};[b]aresample=16000,aformat=channel_layouts=mono[o]`, '-map', '[o]', '-f', 'f32le', '-']);
  const x = new Float32Array(pcm.buffer, pcm.byteOffset, Math.floor(pcm.byteLength / 4));
  const rms = (a: number, b: number) => { let q = 0, n = 0; for (let i = Math.max(0, Math.floor(a * 16000)); i < Math.min(x.length, Math.floor(b * 16000)); i++) { q += x[i] * x[i]; n++; } return 20 * Math.log10(Math.sqrt(q / Math.max(1, n)) + 1e-9); };
  return { all: rms(0, len), at: A != null && B != null ? rms(A, B) : NaN };
}
/** The constant gain that brings a section to the music level (about -23 dBFS RMS, roughly -20 LUFS for music). */
export const MUSIC_DB = -23;
export const levelGain = (allDb: number) => Math.max(0.1, Math.min(8, Math.pow(10, (MUSIC_DB - allDb) / 20)));

export function scoreGraph(starts: number[], total: number, secs: { from: number; to: number; parts: [number, number][]; hold?: number; gain?: number }[], fx: { start: number; gain: number }[], lens: (number | null)[] = []) {
  const n = starts.length; const ms = (x: number) => Math.round(Math.max(0, x) * 1000);
  const R = 'aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,asetpts=N/SR/TB';
  const g: string[] = [];
  g.push(n ? `${starts.map((t, i) => voiceChain(i, t, lens[i])).join(';')};${starts.map((_, i) => `[d${i}]`).join('')}amix=inputs=${n}:normalize=0,asetpts=N/SR/TB,apad=whole_dur=${total},atrim=0:${total},loudnorm=i=-17:tp=-2:lra=9,${R},asplit=2[vox][key]`
    : `anullsrc=r=48000:cl=stereo,atrim=0:${total},asplit=2[vox][key]`);
  let input = n; const beds: string[] = [];
  secs.forEach((s, i) => {
    if (!s.parts.length) return;
    const { joins, after, len, A, B } = sectionSpan(s, secs, total);
    const bg = bedGraph(input, s.parts, len, `s${i}r`); input += bg.copies;
    const fin = s.from < 0.05 ? 0.6 : after ? 1.0 : 0.25;
    // into the next section: fade out across the crossfade; into a gap: fall to the held level, hold, then give way
    const out = joins ? `afade=t=out:st=${A.toFixed(3)}:d=${XF}:curve=qsin`
      : (() => { const h = (s.hold ?? HOLD).toFixed(4); return `volume='if(lt(t,${A.toFixed(3)}),1,if(lt(t,${(A + 0.5).toFixed(3)}),1-(1-${h})*(t-${A.toFixed(3)})/0.5,if(lt(t,${B.toFixed(3)}),${h},max(0,${h}*(1-(t-${B.toFixed(3)})/0.3)))))':eval=frame`; })();
    // each section is levelled on its own BEFORE its fades and hold, so a bus normaliser cannot lift the held beat back up
    // (loudnorm hands on audio in multi-second blocks and volume is evaluated once per block, so re-block it first or the
    // whole block around the section's end keeps full volume and the hold never happens)
    g.push(`${bg.graph};[s${i}r]${R},volume=${(s.gain ?? 1).toFixed(4)},asetnsamples=n=1024:p=0,afade=t=in:d=${fin},${out},adelay=${ms(s.from)}|${ms(s.from)},asetpts=N/SR/TB[s${i}]`);
    beds.push(`[s${i}]`);
  });
  const fxl: string[] = [];
  fx.forEach((e, i) => { const k = input++; g.push(`[${k}]${R},volume=${e.gain.toFixed(4)},adelay=${ms(e.start)}|${ms(e.start)},asetpts=N/SR/TB[f${i}]`); fxl.push(`[f${i}]`); });
  if (beds.length) {
    g.push(`${beds.join('')}amix=inputs=${beds.length}:normalize=0,apad=whole_dur=${total},atrim=0:${total},asetpts=N/SR/TB,${R}[mu]`);
    // attack 50ms / release 1s: the music settles under the voice instead of jumping back up in every short gap
    // with a floor: an un-ducked copy 14 dB down sits under the ducked music, so the music dips under the voice (about
    // 12-14 dB, the usual setting) but never falls away between lines; sparse music ducked to nothing (-47 dB between
    // lines on the Pepper film) was heard as gaps
    g.push(`[mu]asplit=2[mu1][mu2];[mu1][key]sidechaincompress=threshold=0.03:ratio=4:attack=50:release=1000:makeup=1[dk];[mu2]volume=${DUCK_FLOOR}[fl];[dk][fl]amix=inputs=2:normalize=0,volume=0.85,asetpts=N/SR/TB[duck]`);
  } else g.push(`[key]anullsink`);
  const all = ['[vox]', ...(beds.length ? ['[duck]'] : []), ...fxl];
  g.push(`${all.join('')}amix=inputs=${all.length}:normalize=0:duration=first,asetpts=N/SR/TB,alimiter=limit=0.89,apad[a]`);
  return g.join(';');
}

/** Where a recorded line's own speech ends. Each line is recorded with the next line as context (for natural flow), and
 *  ElevenLabs sometimes runs on into the next line's first sound and stops mid-sound: on the Nick film "call." went
 *  silent, then a burst of "Nobody…" was chopped off at the end of the file, heard as the voice being cut. A short burst
 *  after a silence, running to the end of the file, is that run-on: the line ends at the silence. Returns the length to
 *  keep (seconds) and the file's length. */
export async function speechEnd(file: string, lastWordStart: number) {
  const sr = 16000; const pcm = await decodeAudio(file, sr); const dur = pcm.length / sr; const win = Math.round(sr * 0.02);
  const db: number[] = []; for (let i = 0; i + win <= pcm.length; i += win) { let q = 0; for (let j = i; j < i + win; j++) q += pcm[j] * pcm[j]; db.push(20 * Math.log10(Math.sqrt(q / win) + 1e-9)); }
  const from = Math.max(0, Math.round((lastWordStart + 0.1) / 0.02));
  for (let k = from; k + 3 <= db.length; k++) {
    if (db[k] < -45 && db[k + 1] < -45 && db[k + 2] < -45) {
      let r = k + 3; while (r < db.length && db[r] < -45) r++;
      const tail = (db.length - r) * 0.02; // sound after the silence, up to the end of the file
      // a run-on is cut off: the file ends while still loud. A real final consonant (the "t" of "checked", after its
      // silent closure) fades back down, so it is kept.
      const endsLoud = db.length >= 2 && Math.max(db[db.length - 1], db[db.length - 2]) > -35;
      if (r < db.length && tail < 0.7 && endsLoud) return { keep: Math.min(dur, k * 0.02 + 0.03), dur };
      return { keep: dur, dur };
    }
  }
  return { keep: dur, dur };
}

/** Each line's length to play: its own speech, never a run-on into the next line. */
async function lineLengths(pid: string, lines: any[]) {
  return Promise.all(lines.map(async (l: any) => {
    const lw = (l.words || []).slice(-1)[0]; const lastStart = lw ? Math.max(0, lw.s - l.start) : 0;
    return (await speechEnd(projectPath(pid, l.file), lastStart).catch(() => null))?.keep ?? null;
  }));
}

/** A neutral bed when Claude did not ask for one, in the mood of the brief. */
async function ensureMusic(pid: string) {
  const p = await getProject(pid); const f = p.film || {};
  if (f.music && fs.existsSync(projectPath(pid, f.music))) return f.music as string;
  if (!config.elevenKey) return null;
  const prompt = `Modern ${String(p.intake.tone || 'confident').toLowerCase()} corporate music bed, warm pads and soft pulsing plucks, steady tempo, no vocals, clean and understated`;
  const buf = await generateBed(prompt);
  fs.mkdirSync(projectPath(pid, 'film'), { recursive: true });
  fs.writeFileSync(projectPath(pid, 'film/music.mp3'), buf);
  await updateProject(pid, (pp) => { pp.film = { ...(pp.film || {}), music: 'film/music.mp3', musicPrompt: prompt }; });
  return 'film/music.mp3';
}

/** The parts of a clip worth looping: everything except stretches quieter than -38 dBFS that last over 0.6s (a fade-out, a hole). Seconds. */
export async function soundingParts(file: string): Promise<[number, number][]> {
  const sr = 8000; const pcm = await decodeAudio(file, sr);
  const win = Math.round(sr * 0.05); const quiet: boolean[] = [];
  const lv: number[] = []; for (let i = 0; i + win <= pcm.length; i += win) { let s = 0; for (let j = i; j < i + win; j++) s += pcm[j] * pcm[j]; lv.push(20 * Math.log10(Math.sqrt(s / win) + 1e-9)); }
  // quiet = under -38 dBFS, or more than 18 dB under the clip's normal level (its 80th-percentile window): a clip that
  // fades out over its last seconds is looped from its body, so the music never dies away under a line
  const sorted = [...lv].sort((a, b) => a - b); const norm = sorted[Math.floor(sorted.length * 0.8)] ?? -20;
  const floor = Math.max(-38, norm - 18);
  for (const v of lv) quiet.push(v < floor);
  const parts: [number, number][] = []; let start = -1; let qrun = 0;
  for (let k = 0; k <= quiet.length; k++) {
    const q = k === quiet.length || quiet[k];
    if (!q) { if (start < 0) start = k; qrun = 0; continue; }
    qrun++;
    // a quiet stretch over 0.6s (or the end of the clip) closes the current part
    if (start >= 0 && (qrun * 0.05 > 0.6 || k === quiet.length)) { const end = k - qrun + 1; if ((end - start) * 0.05 >= 2) parts.push([start * 0.05, end * 0.05]); start = -1; }
  }
  return parts;
}

/** Which parts play, in order, to fill `total` seconds (each join is a crossfade of X seconds). */
const X = 0.8;
export function bedPlan(parts: [number, number][], total: number) {
  const seq: [number, number][] = []; let len = 0;
  while (len < total + 1 && seq.length < 40) for (const p of parts) { if (len >= total + 1) break; seq.push(p); len += p[1] - p[0] - (seq.length > 1 ? X : 0); }
  return seq;
}

/** Filter graph for a bed of `total` seconds: the sounding parts in order, again and again, joined by crossfades.
 *  Each part reads its OWN input (inputs first..first+n-1, the same clip passed n times): splitting one decoded stream into
 *  branches that a crossfade chain consumes one after another made ffmpeg end the bed early (17.5s of a 34s bed). */
export function bedGraph(first: number, parts: [number, number][], total: number, out: string) {
  const seq = bedPlan(parts, total); const n = seq.length;
  let g = seq.map(([a, b], i) => `[${first + i}]aresample=44100,asetpts=N/SR/TB,atrim=${a.toFixed(3)}:${b.toFixed(3)},asetpts=PTS-STARTPTS[p${i}]`).join(';');
  let last = 'p0';
  for (let i = 1; i < n; i++) { g += `;[${last}][p${i}]acrossfade=d=${X}:c1=qsin:c2=qsin[x${i}]`; last = `x${i}`; }
  return { graph: `${g};[${last}]atrim=0:${total},asetpts=PTS-STARTPTS[${out}]`, copies: n };
}

/** The whole mix: voice lines (inputs 0..n-1, placed at their start times) over the looped bed (the inputs after them),
 *  the bed ducking under the voice and filling the pauses. Output label [a]. */
/** A voice line's chain: renumbered, cut at its own speech (lens), faded in 15ms and out 25ms so it never clicks, placed. */
export const voiceChain = (i: number, t: number, len?: number | null) => { const ms = Math.round(t * 1000); return `[${i}]aresample=48000,asetpts=N/SR/TB,${len ? `atrim=0:${len.toFixed(3)},afade=t=out:st=${Math.max(0, len - 0.025).toFixed(3)}:d=0.025,` : ''}afade=t=in:d=0.015,adelay=${ms}|${ms},asetpts=N/SR/TB[d${i}]`; };

export function mixGraph(starts: number[], total: number, bg: { graph: string; copies: number } | null, lens: (number | null)[] = []) {
  const n = starts.length; const ms = (x: number) => Math.round(x * 1000);
  // each line gets a tiny fade in so a cut can never click
  // Every stream's timestamps are renumbered from zero before it is placed, so a line lands exactly at its start on any
  // ffmpeg build. (Reversing a line to fade its tail, then delaying it, put every line 0.38s early on the worker's
  // ffmpeg 7.0 while 6.0 on a Mac was fine: the voice ran ahead of the picture.)
  const vo = n ? `${starts.map((t, i) => voiceChain(i, t, lens[i])).join(';')};${starts.map((_, i) => `[d${i}]`).join('')}amix=inputs=${n}:normalize=0,asetpts=N/SR/TB,apad=whole_dur=${total},atrim=0:${total},loudnorm=i=-17:tp=-2:lra=9,asetpts=N/SR/TB[vo]` : `anullsrc=r=48000:cl=mono,atrim=0:${total}[vo]`;
  // the music ducks under the voice (fast dip, slow swell) and fills the pauses between lines
  const fmt = 'aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,asetpts=N/SR/TB';
  const mix = bg ? `;[vo]${fmt},asplit=2[vox][key];${bg.graph};[bed]afade=t=in:d=0.8,afade=t=out:st=${Math.max(0, total - 2.2)}:d=2.2,loudnorm=i=-20:tp=-5,${fmt}[mu];[mu]asplit=2[mu1][mu2];[mu1][key]sidechaincompress=threshold=0.03:ratio=4:attack=50:release=1000:makeup=1[dk];[mu2]volume=${DUCK_FLOOR}[fl];[dk][fl]amix=inputs=2:normalize=0,volume=0.85,asetpts=N/SR/TB[duck];[vox][duck]amix=inputs=2:normalize=0:duration=longest,asetpts=N/SR/TB,alimiter=limit=0.89,apad[a]` : `;[vo]alimiter=limit=0.89,aformat=channel_layouts=stereo,apad[a]`;
  // [a] is padded endlessly: the caller cuts it at the film's exact length with -t (a trim inside the graph still left
  // the encoded track 0.38s short on the worker, though the container said the right length)
  return vo + mix;
}

/** Bump when the mix changes, so films mixed the old way are re-mixed (see the project route). */
export const MIX_VERSION = 'm11';

/** Build (or reuse) the film's mixed soundtrack and point the preview at it. Returns the project-relative file. */
export async function filmAudio(pid: string) {
  const scored = await getProject(pid).then((p) => p.film?.score as Score | undefined);
  if (scored && (scored.sections?.length || scored.effects?.length)) return scoreAudio(pid, scored);
  const music = await ensureMusic(pid).catch(() => null);
  const p = await getProject(pid); const f = p.film || {};
  const lines = (f.lines || []).filter((l: any) => l.file && fs.existsSync(projectPath(pid, l.file)));
  const total = Number(f.total) || 0;
  const parts = music ? await soundingParts(projectPath(pid, music)).catch(() => [] as [number, number][]) : [];
  const key = crypto.createHash('sha1').update(JSON.stringify([lines.map((l: any) => [l.file, l.start]), total, music, parts, MIX_VERSION])).digest('hex').slice(0, 12);
  const rel = `film/mix-${key}.m4a`;
  if (!fs.existsSync(projectPath(pid, rel))) {
    fs.mkdirSync(projectPath(pid, 'film'), { recursive: true });
    const bed = music && parts.length ? music : null; // a clip with nothing usable in it is left out rather than looped as silence
    const bg = bed ? bedGraph(lines.length, parts, total, 'bed') : null;
    const inputs = [...lines.flatMap((l: any) => ['-i', projectPath(pid, l.file)]), ...(bed && bg ? Array.from({ length: bg.copies }, () => ['-i', projectPath(pid, bed)]).flat() : [])];
    const graph = mixGraph(lines.map((l: any) => l.start), total, bg, await lineLengths(pid, lines));
    await ffmpeg([...inputs, '-filter_complex', graph, '-map', '[a]', '-t', total.toFixed(3), '-ar', '48000', '-c:a', 'aac', '-b:a', '192k', projectPath(pid, rel)]);
  }
  await updateProject(pid, (pp) => { pp.audioFile = rel; pp.audioHash = key; if (pp.film) pp.film.mixVersion = MIX_VERSION; });
  return rel;
}

/** The soundtrack of a film the director scored: its sections, silences and effects, under and around the voice. */
async function scoreAudio(pid: string, score: Score) {
  const p = await getProject(pid); const f = p.film || {}; const total = Number(f.total) || 0;
  const lines = (f.lines || []).filter((l: any) => l.file && fs.existsSync(projectPath(pid, l.file)));
  const sections = (score.sections || []).filter((s) => s.file && fs.existsSync(projectPath(pid, s.file)) && s.to > s.from && s.from < total);
  const effects = (score.effects || []).filter((e) => e.file && fs.existsSync(projectPath(pid, e.file)) && e.at >= 0 && e.at <= total);
  const secs = await levelSections(await Promise.all(sections.map(async (s) => ({ from: s.from, to: Math.min(s.to, total), file: projectPath(pid, s.file), parts: await soundingParts(projectPath(pid, s.file)).catch(() => [] as [number, number][]) }))), total);
  // effects: placed by their start (or so they end on their moment), each scaled to its level by its own peak
  const fx = await Promise.all(effects.map(async (e) => {
    const pcm = await decodeAudio(projectPath(pid, e.file), 16000); let peak = 0; for (const v of pcm) peak = Math.max(peak, Math.abs(v));
    const dur = pcm.length / 16000; const target = Math.pow(10, LEVEL[e.level || 'medium'] / 20);
    return { start: e.lands ? e.at - dur : e.at, gain: peak > 1e-4 ? target / peak : 0 };
  }));
  const key = crypto.createHash('sha1').update(JSON.stringify([lines.map((l: any) => [l.file, l.start]), total, sections.map((s) => [s.file, s.from, s.to]), effects.map((e) => [e.file, e.at, e.lands, e.level]), secs.map((s) => [s.parts, s.hold, s.gain]), MIX_VERSION])).digest('hex').slice(0, 12);
  const rel = `film/mix-${key}.m4a`;
  if (!fs.existsSync(projectPath(pid, rel))) {
    fs.mkdirSync(projectPath(pid, 'film'), { recursive: true });
    const inputs = [
      ...lines.flatMap((l: any) => ['-i', projectPath(pid, l.file)]),
      ...sections.flatMap((s, i) => { if (!secs[i].parts.length) return []; const { len } = sectionSpan(secs[i], secs, total); return Array.from({ length: bedPlan(secs[i].parts, len).length }, () => ['-i', projectPath(pid, s.file)]).flat(); }),
      ...effects.flatMap((e) => ['-i', projectPath(pid, e.file)]),
    ];
    const graph = scoreGraph(lines.map((l: any) => l.start), total, secs, fx, await lineLengths(pid, lines));
    await ffmpeg([...inputs, '-filter_complex', graph, '-map', '[a]', '-t', total.toFixed(3), '-ar', '48000', '-c:a', 'aac', '-b:a', '192k', projectPath(pid, rel)]);
  }
  await updateProject(pid, (pp) => { pp.audioFile = rel; pp.audioHash = key; if (pp.film) pp.film.mixVersion = MIX_VERSION; });
  return rel;
}
