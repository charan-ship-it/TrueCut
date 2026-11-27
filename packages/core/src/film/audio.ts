// The film's soundtrack: each recorded line at its place in the film, a music bed under it, mixed to broadcast-ish
// loudness (voice about -17 LUFS, music about -31, limited), the way the direct-Claude films were mixed.
import fs from 'node:fs';
import crypto from 'node:crypto';
import { getProject, updateProject } from '@truecut/db';
import { projectPath } from '@truecut/storage';
import { config } from '@truecut/config';
import { ffmpeg } from '../render/media';
import { elevenFetch } from '../system/eleven';

/** A neutral bed when Claude did not ask for one, in the mood of the brief. */
async function ensureMusic(pid: string) {
  const p = await getProject(pid); const f = p.film || {};
  if (f.music && fs.existsSync(projectPath(pid, f.music))) return f.music as string;
  if (!config.elevenKey) return null;
  const prompt = `Modern ${String(p.intake.tone || 'confident').toLowerCase()} corporate music bed, warm pads and soft pulsing plucks, steady tempo, no vocals, clean and understated`;
  const r = await elevenFetch('/sound-generation', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: prompt, duration_seconds: 22, prompt_influence: 0.5 }), operation: 'music', what: 'Making the music', units: 22, unitKind: 'seconds' });
  fs.mkdirSync(projectPath(pid, 'film'), { recursive: true });
  fs.writeFileSync(projectPath(pid, 'film/music.mp3'), Buffer.from(await r.arrayBuffer()));
  await updateProject(pid, (pp) => { pp.film = { ...(pp.film || {}), music: 'film/music.mp3', musicPrompt: prompt }; });
  return 'film/music.mp3';
}

/** Build (or reuse) the film's mixed soundtrack and point the preview at it. Returns the project-relative file. */
export async function filmAudio(pid: string) {
  const music = await ensureMusic(pid).catch(() => null);
  const p = await getProject(pid); const f = p.film || {};
  const lines = (f.lines || []).filter((l: any) => l.file && fs.existsSync(projectPath(pid, l.file)));
  const total = Number(f.total) || 0;
  const key = crypto.createHash('sha1').update(JSON.stringify([lines.map((l: any) => [l.file, l.start]), total, music, 'm1'])).digest('hex').slice(0, 12);
  const rel = `film/mix-${key}.m4a`;
  if (!fs.existsSync(projectPath(pid, rel))) {
    fs.mkdirSync(projectPath(pid, 'film'), { recursive: true });
    const inputs = [...lines.flatMap((l: any) => ['-i', projectPath(pid, l.file)]), ...(music ? ['-i', projectPath(pid, music)] : [])];
    const n = lines.length; const ms = (x: number) => Math.round(x * 1000);
    const vo = n ? `${lines.map((l: any, i: number) => `[${i}]adelay=${ms(l.start)}|${ms(l.start)}[d${i}]`).join(';')};${lines.map((_: any, i: number) => `[d${i}]`).join('')}amix=inputs=${n}:normalize=0,apad=whole_dur=${total},atrim=0:${total},loudnorm=i=-17:tp=-2:lra=9[vo]` : `anullsrc=r=48000:cl=mono,atrim=0:${total}[vo]`;
    const mix = music ? `;[${n}]aloop=loop=-1:size=2e9,atrim=0:${total},afade=t=in:d=0.8,afade=t=out:st=${Math.max(0, total - 2.2)}:d=2.2,loudnorm=i=-31:tp=-9[mu];[vo][mu]amix=inputs=2:normalize=0,alimiter=limit=0.89,aformat=channel_layouts=stereo[a]` : `;[vo]alimiter=limit=0.89,aformat=channel_layouts=stereo[a]`;
    await ffmpeg([...inputs, '-filter_complex', vo + mix, '-map', '[a]', '-ar', '48000', '-c:a', 'aac', '-b:a', '192k', projectPath(pid, rel)]);
  }
  await updateProject(pid, (pp) => { pp.audioFile = rel; pp.audioHash = key; });
  return rel;
}
