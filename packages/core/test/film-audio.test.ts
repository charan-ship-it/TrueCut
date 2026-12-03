import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { soundingParts, bedGraph, mixGraph } from '../src/film/audio';
import { ffmpeg, decodeAudio } from '../src/render/media';

/** The quietest 0.25s window between from and to, in dBFS. */
async function quietest(file: string, from: number, to: number) {
  const sr = 8000; const pcm = await decodeAudio(file, sr); const w = sr / 4; let min = 0;
  for (let i = Math.round(from * sr); i + w <= Math.min(pcm.length, to * sr); i += w) { let s = 0; for (let j = i; j < i + w; j++) s += pcm[j] * pcm[j]; min = Math.min(min, 20 * Math.log10(Math.sqrt(s / w) + 1e-9)); }
  return min;
}

describe('the music bed under a film', () => {
  it('never drops out: a clip with a hole in the middle and a silent tail is cleaned and looped with crossfades', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-bed-'));
    try {
      // 6s of music, a 2.5s hole, 9s of music, then 3s of silence: what generated beds can look like
      const clip = path.join(dir, 'clip.wav');
      await ffmpeg(['-f', 'lavfi', '-i', 'sine=f=220:d=6', '-f', 'lavfi', '-i', 'anullsrc=r=44100:cl=mono:d=2.5', '-f', 'lavfi', '-i', 'sine=f=330:d=9', '-f', 'lavfi', '-i', 'anullsrc=r=44100:cl=mono:d=3',
        '-filter_complex', '[0][1][2][3]concat=n=4:v=0:a=1,aresample=44100[a]', '-map', '[a]', clip]);
      const parts = await soundingParts(clip);
      expect(parts.length).toBe(2);
      expect(parts[0][0]).toBeLessThan(0.2); expect(parts[0][1]).toBeGreaterThan(5.7); expect(parts[0][1]).toBeLessThan(6.4);
      expect(parts[1][0]).toBeGreaterThan(8.2); expect(parts[1][1]).toBeLessThan(17.8);
      const total = 31; const out = path.join(dir, 'bed.wav');
      const bg = bedGraph(0, parts, total, 'b');
      await ffmpeg([...Array.from({ length: bg.copies }, () => ['-i', clip]).flat(), '-filter_complex', bg.graph, '-map', '[b]', out]);
      const d = (await decodeAudio(out, 8000)).length / 8000;
      expect(d).toBeGreaterThan(total - 0.1);
      expect(await quietest(out, 0.5, total - 0.5)).toBeGreaterThan(-30);
      // the old way (loop the raw clip) had the dropouts this guards against
      const raw = path.join(dir, 'raw.wav');
      await ffmpeg(['-i', clip, '-af', `aloop=loop=-1:size=2e9,atrim=0:${total}`, raw]);
      expect(await quietest(raw, 0.5, total - 0.5)).toBeLessThan(-60);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it('fills the pauses between lines: the music ducks under the voice and comes back up, so a cut never sounds like a break', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-mix-'));
    try {
      // two spoken lines (2.7s each) with a 0.45s pause between them, where the scene changes; a steady music bed
      const l1 = path.join(dir, 'l1.wav'), l2 = path.join(dir, 'l2.wav'), bed = path.join(dir, 'bed.wav'), out = path.join(dir, 'mix.wav');
      for (const [f, hz] of [[l1, 180], [l2, 210]] as const) await ffmpeg(['-f', 'lavfi', '-i', `sine=f=${hz}:d=2.7,volume=0.6`, f]);
      await ffmpeg(['-f', 'lavfi', '-i', 'sine=f=440:d=12,volume=0.3', bed]);
      const total = 9; const starts = [0.4, 3.55];
      const bg = bedGraph(2, await soundingParts(bed), total, 'bed');
      await ffmpeg(['-i', l1, '-i', l2, ...Array.from({ length: bg.copies }, () => ['-i', bed]).flat(), '-filter_complex', mixGraph(starts, total, bg), '-map', '[a]', '-t', String(total), '-ar', '48000', '-c:a', 'aac', '-b:a', '192k', out.replace(/\.wav$/, '.m4a')]);
      await ffmpeg(['-i', out.replace(/\.wav$/, '.m4a'), out]); // measured the way the app ships it: AAC in an m4a
      const pause = await quietest(out, 3.15, 3.5);      // between the lines
      const speech = await quietest(out, 1.0, 2.8);      // while the voice speaks
      expect(pause).toBeGreaterThan(-30);                // was -36 to -40 dB in the film the gap was heard in
      expect(speech - pause).toBeLessThan(12);           // no cliff between speech and pause
      expect(Math.abs((await decodeAudio(out, 8000)).length / 8000 - total)).toBeLessThan(0.05); // exactly the film's length
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it('keeps every voice line exactly where the film placed it (the voice once ran 0.38s ahead of the picture)', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-sync-'));
    try {
      // MP3 voice lines with a quiet lead-in, as ElevenLabs delivers them; no music, so the onsets are easy to see
      const starts = [0.4, 3.59, 7.76]; const files: string[] = [];
      for (const [i] of starts.entries()) { const f = path.join(dir, `v${i}.mp3`); files.push(f); await ffmpeg(['-f', 'lavfi', '-i', `sine=f=${220 + 40 * i}:d=2,volume=0.6`, '-af', 'adelay=50|50', '-ar', '44100', '-c:a', 'libmp3lame', f]); }
      const total = 11; const out = path.join(dir, 'mix.m4a'); const wav = path.join(dir, 'mix.wav');
      await ffmpeg([...files.flatMap((f) => ['-i', f]), '-filter_complex', mixGraph(starts, total, null), '-map', '[a]', '-t', String(total), '-ar', '48000', '-c:a', 'aac', '-b:a', '192k', out]);
      await ffmpeg(['-i', out, wav]);
      const sr = 8000; const pcm = await decodeAudio(wav, sr); const w = sr / 100;
      const onset = (from: number) => { for (let i = Math.round(from * sr); i + w <= pcm.length; i += w) { let s = 0; for (let j = i; j < i + w; j++) s += pcm[j] * pcm[j]; if (20 * Math.log10(Math.sqrt(s / w) + 1e-9) > -30) return i / sr; } return -1; };
      // each line's sound begins at its start plus the 50ms lead-in the file has
      for (const t of starts) expect(Math.abs(onset(t - 0.3) - (t + 0.05))).toBeLessThan(0.04);
      expect(Math.abs(pcm.length / sr - total)).toBeLessThan(0.05);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
});
