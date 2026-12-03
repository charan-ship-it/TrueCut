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
  for (let i = 0; i + win <= pcm.length; i += win) { let s = 0; for (let j = i; j < i + win; j++) s += pcm[j] * pcm[j]; quiet.push(20 * Math.log10(Math.sqrt(s / win) + 1e-9) < -38); }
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
export function mixGraph(starts: number[], total: number, bg: { graph: string; copies: number } | null) {
  const n = starts.length; const ms = (x: number) => Math.round(x * 1000);
  // each line gets a tiny fade in so a cut can never click
  // Every stream's timestamps are renumbered from zero before it is placed, so a line lands exactly at its start on any
  // ffmpeg build. (Reversing a line to fade its tail, then delaying it, put every line 0.38s early on the worker's
  // ffmpeg 7.0 while 6.0 on a Mac was fine: the voice ran ahead of the picture.)
  const vo = n ? `${starts.map((t, i) => `[${i}]aresample=48000,asetpts=N/SR/TB,afade=t=in:d=0.015,adelay=${ms(t)}|${ms(t)},asetpts=N/SR/TB[d${i}]`).join(';')};${starts.map((_, i) => `[d${i}]`).join('')}amix=inputs=${n}:normalize=0,asetpts=N/SR/TB,apad=whole_dur=${total},atrim=0:${total},loudnorm=i=-17:tp=-2:lra=9,asetpts=N/SR/TB[vo]` : `anullsrc=r=48000:cl=mono,atrim=0:${total}[vo]`;
  // the music ducks under the voice (fast dip, slow swell) and fills the pauses between lines
  const fmt = 'aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,asetpts=N/SR/TB';
  const mix = bg ? `;[vo]${fmt},asplit=2[vox][key];${bg.graph};[bed]afade=t=in:d=0.8,afade=t=out:st=${Math.max(0, total - 2.2)}:d=2.2,loudnorm=i=-20:tp=-5,${fmt}[mu];[mu][key]sidechaincompress=threshold=0.03:ratio=4:attack=30:release=300:makeup=1,asetpts=N/SR/TB[duck];[vox][duck]amix=inputs=2:normalize=0:duration=longest,asetpts=N/SR/TB,alimiter=limit=0.89,apad[a]` : `;[vo]alimiter=limit=0.89,aformat=channel_layouts=stereo,apad[a]`;
  // [a] is padded endlessly: the caller cuts it at the film's exact length with -t (a trim inside the graph still left
  // the encoded track 0.38s short on the worker, though the container said the right length)
  return vo + mix;
}

/** Bump when the mix changes, so films mixed the old way are re-mixed (see the project route). */
export const MIX_VERSION = 'm6';

/** Build (or reuse) the film's mixed soundtrack and point the preview at it. Returns the project-relative file. */
export async function filmAudio(pid: string) {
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
    const graph = mixGraph(lines.map((l: any) => l.start), total, bg);
    await ffmpeg([...inputs, '-filter_complex', graph, '-map', '[a]', '-t', total.toFixed(3), '-ar', '48000', '-c:a', 'aac', '-b:a', '192k', projectPath(pid, rel)]);
  }
  await updateProject(pid, (pp) => { pp.audioFile = rel; pp.audioHash = key; if (pp.film) pp.film.mixVersion = MIX_VERSION; });
  return rel;
}
