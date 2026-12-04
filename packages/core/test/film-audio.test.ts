import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { soundingParts, bedGraph, mixGraph, scoreGraph, sectionSpan, bedPlan, levelSections, speechEnd } from '../src/film/audio';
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

/** Loudness (dBFS) of the window from..to. */
async function level(file: string, from: number, to: number) {
  const sr = 8000; const pcm = await decodeAudio(file, sr); let q = 0, n = 0;
  for (let i = Math.round(from * sr); i < Math.min(pcm.length, Math.round(to * sr)); i++) { q += pcm[i] * pcm[i]; n++; }
  return 20 * Math.log10(Math.sqrt(q / Math.max(1, n)) + 1e-9);
}

describe('a film the director scored', () => {
  it('plays music sections, a held beat between them (quiet, never dead air), and effects exactly on their moment', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-score-'));
    try {
      const tone = async (name: string, f: number, d: number, vol = 0.3) => { const o = path.join(dir, name); await ffmpeg(['-f', 'lavfi', '-i', `sine=f=${f}:d=${d}`, '-af', `volume=${vol}`, o]); return o; };
      const voice = await tone('vo.wav', 440, 1.5);
      const tense = await tone('tense.wav', 110, 10);        // long enough for its section
      const drive = await tone('drive.wav', 220, 3);         // must loop to fill 5.5-12
      const lift = await tone('lift.wav', 330, 12);          // starts exactly where drive ends: no dip between
      const hit = path.join(dir, 'hit.wav'); await ffmpeg(['-f', 'lavfi', '-i', 'anoisesrc=d=0.3:a=0.8', hit]);
      const total = 16; const starts = [1.0, 6.5];
      const secs = [{ from: 0, to: 4, f: tense }, { from: 5.5, to: 12, f: drive }, { from: 12, to: 16, f: lift }];
      const withParts = await levelSections(await Promise.all(secs.map(async (s) => ({ from: s.from, to: s.to, file: s.f, parts: await soundingParts(s.f) }))), total);
      const fx = [{ start: 5.2, gain: 1 }];
      const graph = scoreGraph(starts, total, withParts, fx);
      const inputs = [...starts.flatMap(() => ['-i', voice]),
        ...secs.flatMap((s, i) => Array.from({ length: bedPlan(withParts[i].parts, sectionSpan(withParts[i], withParts, total).len).length }, () => ['-i', s.f]).flat()),
        '-i', hit];
      const out = path.join(dir, 'mix.m4a');
      await ffmpeg([...inputs, '-filter_complex', graph, '-map', '[a]', '-t', String(total), '-c:a', 'aac', out]);
      expect((await decodeAudio(out, 8000)).length / 8000).toBeGreaterThan(total - 0.05);
      // the held beat between sections: much quieter than the music, but never dead air (a -180 dB gap sounded broken)
      const body = await level(out, 2.9, 3.4); const held = await level(out, 4.55, 5.15);
      expect(body - held).toBeGreaterThan(10); expect(held).toBeGreaterThan(-45);
      let dead = 0; for (let t = 0.3; t < total - 0.5; t += 0.1) if (await level(out, t, t + 0.1) < -50) dead++;
      expect(dead).toBe(0);
      expect(await level(out, 5.22, 5.45)).toBeGreaterThan(held + 8); // the impact, on its moment, well above the hold
      expect(await quietest(out, 8.5, 11.5)).toBeGreaterThan(-35);  // a 3s clip looped through its 6.5s section
      expect(await quietest(out, 11.0, 13.0)).toBeGreaterThan(-35); // drive hands to lift with no dip
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
});

describe('the held beat over music that is itself fading', () => {
  it('sets the hold from what the music is doing there, so the pause never falls into a gap', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-hold-'));
    try {
      // "tension builds and decays": loud, then fading towards nothing right where the pause starts
      const decay = path.join(dir, 'decay.wav');
      // loud for 3.5s, then a long quiet tail (about -31 dBFS: still above the 'dead air' cut, so it is kept and looped)
      await ffmpeg(['-f', 'lavfi', '-i', 'sine=f=150:d=3.5', '-f', 'lavfi', '-i', 'sine=f=150:d=5', '-filter_complex', '[0]volume=2[l];[1]volume=0.3[q];[l][q]concat=n=2:v=0:a=1[a]', '-map', '[a]', decay]);
      const next = path.join(dir, 'next.wav'); await ffmpeg(['-f', 'lavfi', '-i', 'sine=f=300:d=8', '-af', 'volume=0.3', next]);
      const total = 9; const secs: any[] = await levelSections([{ from: 0, to: 4, parts: await soundingParts(decay), file: decay }, { from: 5.5, to: 9, parts: await soundingParts(next), file: next }], total);
      const graph = scoreGraph([], total, secs, []);
      const inputs = secs.flatMap((s) => Array.from({ length: bedPlan(s.parts, sectionSpan(s, secs, total).len).length }, () => ['-i', s.file]).flat());
      const out = path.join(dir, 'mix.m4a');
      await ffmpeg([...inputs, '-filter_complex', graph, '-map', '[a]', '-t', String(total), '-c:a', 'aac', out]);
      for (let t = 4.6; t < 5.4; t += 0.1) expect(await level(out, t, t + 0.1)).toBeGreaterThan(-42);
      expect(await level(out, 4.6, 5.4)).toBeLessThan(await level(out, 2, 3) - 10); // still a clear pause
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
});

describe('a voice line that runs on into the next one', () => {
  it('is cut where its own speech ends; a real final consonant after a closure is kept', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-vo-'));
    try {
      // "call." then 0.1s of silence, then the start of "Nobody" chopped off at the end of the file (still loud)
      const runon = path.join(dir, 'runon.wav');
      await ffmpeg(['-f', 'lavfi', '-i', 'sine=f=220:d=1.0', '-f', 'lavfi', '-i', 'anullsrc=r=44100:cl=mono:d=0.1', '-f', 'lavfi', '-i', 'sine=f=260:d=0.15', '-filter_complex', '[0]volume=3[a];[2]volume=3[c];[a][1][c]concat=n=3:v=0:a=1[o]', '-map', '[o]', runon]);
      const r = await speechEnd(runon, 0.4);
      // a longer run-on (0.55s of the next line, measured on 'No claim without a transcript line.') is cut too
      const long = path.join(dir, 'long.wav');
      await ffmpeg(['-f', 'lavfi', '-i', 'sine=f=220:d=1.0', '-f', 'lavfi', '-i', 'anullsrc=r=44100:cl=mono:d=0.1', '-f', 'lavfi', '-i', 'sine=f=260:d=0.55', '-filter_complex', '[0]volume=3[a];[2]volume=3[c];[a][1][c]concat=n=3:v=0:a=1[o]', '-map', '[o]', long]);
      expect((await speechEnd(long, 0.4)).keep).toBeLessThan(1.06);
      expect(r.keep).toBeGreaterThan(1.0); expect(r.keep).toBeLessThan(1.06); expect(r.dur).toBeGreaterThan(1.2);
      // "checked": a closure, then the "t" release that fades away before the file ends
      const word = path.join(dir, 'checked.wav');
      await ffmpeg(['-f', 'lavfi', '-i', 'sine=f=220:d=0.6', '-f', 'lavfi', '-i', 'anullsrc=r=44100:cl=mono:d=0.08', '-f', 'lavfi', '-i', 'anoisesrc=d=0.12:a=0.3', '-f', 'lavfi', '-i', 'anullsrc=r=44100:cl=mono:d=0.2',
        '-filter_complex', '[0]volume=3[a];[2]afade=t=out:d=0.1[c];[a][1][c][3]concat=n=4:v=0:a=1[o]', '-map', '[o]', word]);
      const w = await speechEnd(word, 0.2);
      expect(w.keep).toBe(w.dur);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
});

describe('a music clip that fades out', () => {
  it('is looped from its body, never its own fade', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-body-'));
    try {
      const clip = path.join(dir, 'fade.wav'); // 3s at full level, then falling 10 dB a second (like the Nick hook clip)
      await ffmpeg(['-f', 'lavfi', '-i', 'sine=f=110:d=7', '-af', "volume=4,volume='pow(10,-max(0,t-3)*10/20)':eval=frame", clip]);
      const parts = await soundingParts(clip);
      // where the fade is 18 dB under the body, measured on the clip itself; the old rule (-38 dBFS) looped far into the fade
      const pcm = await decodeAudio(clip, 8000); const at = (t: number) => { let q = 0; const i0 = Math.round(t * 8000); for (let i = i0; i < i0 + 400; i++) q += pcm[i] ** 2; return 20 * Math.log10(Math.sqrt(q / 400) + 1e-9); };
      const body = at(1); let cut = 3; while (cut < 7 && at(cut) > body - 18) cut += 0.05;
      let old = 3; while (old < 7 && at(old) > -38) old += 0.05;
      expect(parts.length).toBe(1); expect(Math.abs(parts[0][1] - cut)).toBeLessThan(0.15); expect(old - cut).toBeGreaterThan(0.4);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
});

describe('a soundtrack with no voice at all', () => {
  it('mixes music and effects alone, at full length', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-novo-'));
    try {
      const m = path.join(dir, 'm.wav'); await ffmpeg(['-f', 'lavfi', '-i', 'sine=f=220:d=10', '-af', 'volume=3', m]);
      const hit = path.join(dir, 'hit.wav'); await ffmpeg(['-f', 'lavfi', '-i', 'anoisesrc=d=0.3:a=0.8', hit]);
      const total = 8; const secs = await levelSections([{ from: 0, to: 8, file: m, parts: await soundingParts(m) }], total);
      const graph = scoreGraph([], total, secs, [{ start: 3, gain: 1 }]);
      const inputs = [...Array.from({ length: bedPlan(secs[0].parts, sectionSpan(secs[0], secs, total).len).length }, () => ['-i', m]).flat(), '-i', hit];
      const out = path.join(dir, 'mix.m4a');
      await ffmpeg([...inputs, '-filter_complex', graph, '-map', '[a]', '-t', String(total), '-c:a', 'aac', out]);
      expect((await decodeAudio(out, 8000)).length / 8000).toBeGreaterThan(total - 0.05);
      expect(await level(out, 1, 2)).toBeGreaterThan(-30);
      expect(await level(out, 3.02, 3.25)).toBeGreaterThan(await level(out, 1, 2));
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
});

describe('sparse music under a voice', () => {
  it('dips under the voice but never falls away in the short gaps between lines', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-floor-'));
    try {
      // "ticking tension": a soft drone with short ticks, the kind of section that ducked to nothing between lines
      const music = path.join(dir, 'm.wav'); await ffmpeg(['-f', 'lavfi', '-i', 'sine=f=70:d=12', '-f', 'lavfi', '-i', "aevalsrc='0.6*sin(2*PI*900*t)*lt(mod(t,0.5),0.04)':d=12", '-filter_complex', '[0]volume=0.25[a];[a][1]amix=inputs=2:normalize=0[o]', '-map', '[o]', music]);
      const vo = path.join(dir, 'v.wav'); await ffmpeg(['-f', 'lavfi', '-i', 'sine=f=300:d=1.6', '-af', 'volume=4', vo]);
      const total = 10; const starts = [0.5, 2.4, 4.3, 6.2];
      const secs = await levelSections([{ from: 0, to: 10, file: music, parts: await soundingParts(music) }], total);
      const inputs = [...starts.flatMap(() => ['-i', vo]), ...Array.from({ length: bedPlan(secs[0].parts, sectionSpan(secs[0], secs, total).len).length }, () => ['-i', music]).flat()];
      const out = path.join(dir, 'mix.wav'); await ffmpeg([...inputs, '-filter_complex', scoreGraph(starts, total, secs, []), '-map', '[a]', '-t', '10', out]);
      const minIn = async (a: number, b: number) => { let m = 0; for (let t = a; t < b - 0.1; t += 0.02) m = Math.min(m, await level(out, t, t + 0.1)); return m; };
      const alone = await minIn(8.5, 9.8); // the music after the last line: its own quietest moment
      for (const [a, b] of [[2.1, 2.4], [4.0, 4.3], [5.9, 6.2]]) expect(await minIn(a, b)).toBeGreaterThan(alone - 8); // 9 dB under without the floor
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  }, 60000);
});
