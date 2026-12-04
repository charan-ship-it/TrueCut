// Voice-over via ElevenLabs (with character timestamps → exact word timings for captions).
import { elevenFetch } from '../system/eleven';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { config } from '@truecut/config';
import { getProject, updateProject } from '@truecut/db';
import { projectPath } from '@truecut/storage';
import { probeDuration } from '../render/media';

type Log = (msg: string, pct?: number) => void;
const SETTINGS = { stability: 0.42, similarity_boost: 0.8, style: 0.3, use_speaker_boost: true };
/** Delivery per energy: calm = steady and warm, energetic = more expressive and a touch faster. */
export const DELIVERY: Record<string, { stability: number; similarity_boost: number; style: number; use_speaker_boost: boolean; speed: number }> = {
  calm: { stability: 0.62, similarity_boost: 0.8, style: 0.12, use_speaker_boost: true, speed: 0.96 },
  balanced: { stability: 0.45, similarity_boost: 0.8, style: 0.28, use_speaker_boost: true, speed: 1.0 },
  energetic: { stability: 0.3, similarity_boost: 0.78, style: 0.55, use_speaker_boost: true, speed: 1.06 },
};
const MODEL = 'eleven_multilingual_v2';

// voice libraries differ per account, so the cache is per key
const voiceCache = new Map<string, { at: number; list: any[] }>();
export async function listVoices(): Promise<{ id: string; name: string; labels: Record<string, string>; preview?: string; description?: string }[]> {
  if (!config.elevenKey) return [];
  const ck = crypto.createHash('sha256').update(config.elevenKey).digest('hex').slice(0, 16);
  const hit = voiceCache.get(ck);
  if (hit && Date.now() - hit.at < 30 * 60_000) return hit.list;
  const r = await elevenFetch('/voices', { operation: 'voices', what: 'Listing voices' });
  const j: any = await r.json();
  const list = (j.voices || []).map((v: any) => ({ id: v.voice_id, name: v.name, labels: v.labels || {}, preview: v.preview_url, description: v.description || '' }));
  voiceCache.set(ck, { at: Date.now(), list }); return list;
}

function wordsFromAlignment(text: string, al: any) {
  const chars: string[] = al?.characters || []; const st: number[] = al?.character_start_times_seconds || []; const en: number[] = al?.character_end_times_seconds || [];
  const out: { w: string; s: number; e: number }[] = []; let cur = ''; let s = 0; let e = 0;
  chars.forEach((c, i) => {
    if (/\s/.test(c)) { if (cur) out.push({ w: cur, s, e }); cur = ''; return; }
    if (!cur) s = st[i] ?? 0; cur += c; e = en[i] ?? s;
  });
  if (cur) out.push({ w: cur, s, e });
  return out;
}

/** `take`: a new take of the same words (anything that differs from earlier takes gives a fresh recording instead of the cached one). */
export async function synthLine(pid: string, text: string, voiceId: string, opts: { energy?: string; prev?: string; next?: string; take?: string } = {}) {
  const settings = DELIVERY[opts.energy || ''] || SETTINGS;
  const hash = crypto.createHash('sha1').update([voiceId, MODEL, JSON.stringify(settings), opts.prev || '', opts.next || '', text, ...(opts.take ? [opts.take] : [])].join('|')).digest('hex').slice(0, 16);
  const file = `vo/${hash}.mp3`; const meta = projectPath(pid, `vo/${hash}.json`);
  if (fs.existsSync(projectPath(pid, file)) && fs.existsSync(meta)) return { ...JSON.parse(fs.readFileSync(meta, 'utf8')), file, hash };
  const r = await elevenFetch(`/text-to-speech/${encodeURIComponent(voiceId)}/with-timestamps?output_format=mp3_44100_128`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, operation: 'tts', what: 'Recording the voice-over', units: text.length, unitKind: 'characters', model: MODEL,
    body: JSON.stringify({ text, model_id: MODEL, voice_settings: settings, ...(opts.prev ? { previous_text: opts.prev } : {}), ...(opts.next ? { next_text: opts.next } : {}) }),
  });
  const j: any = await r.json();
  fs.writeFileSync(projectPath(pid, file), Buffer.from(j.audio_base64, 'base64'));
  const duration = await probeDuration(projectPath(pid, file));
  const words = wordsFromAlignment(text, j.alignment || j.normalized_alignment);
  fs.writeFileSync(meta, JSON.stringify({ duration, words }));
  return { duration, words, file, hash };
}

const esc = (w: string) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** The line as the voice engine should hear it: each word with a fixed pronunciation is swapped for its respelling ("Slalom" → "SLAH-lum"). */
export function spokenText(text: string, pronounce?: Record<string, string>) {
  let t = text;
  for (const [w, say] of Object.entries(pronounce || {})) if (w.trim() && say.trim()) t = t.replace(new RegExp(`(?<![\\p{L}\\p{N}])${esc(w.trim())}(?![\\p{L}\\p{N}])`, 'giu'), say.trim().replace(/\s+/g, '-'));
  return t;
}
/** Word timings come back for the respelled line; put the real words back so the captions read "Slalom", not "SLAH-lum". */
export function realWords(words: { w: string; s: number; e: number }[], pronounce?: Record<string, string>) {
  const back = new Map(Object.entries(pronounce || {}).map(([w, say]) => [say.trim().replace(/\s+/g, '-').toLowerCase(), w.trim()]));
  if (!back.size) return words;
  return words.map((x) => {
    const m = x.w.match(/^([^\p{L}\p{N}]*)(.*?)((?:['’]s)?[^\p{L}\p{N}]*)$/u)!; // "SLAH-lum's," → "Slalom's,"
    const real = back.get(m[2].toLowerCase()); return real ? { ...x, w: m[1] + real + m[3] } : x;
  });
}

export async function voiceAll(pid: string, log: Log) {
  const p = await getProject(pid);
  // Founder talks keep the founder's own recorded voice. Nothing is ever synthesised for them.
  if (p.kind === 'talk') { log("Founder talk: keeping the speaker's original voice (no synthetic voice-over)", 100); return; }
  const lines = p.scenes.filter((s) => s.vo?.text);
  if (!lines.length) throw new Error('No voice lines in the storyboard.');
  const fallback = p.intake.voiceId || config.defaultVoice;
  const member = (sid: string) => { const role = p.cast.assign[sid]; return p.cast.members.find((m) => m.role === role) || p.cast.members[0]; };
  let k = 0;
  for (const [i, s] of lines.entries()) {
    k++;
    const m = member(s.id);
    // continuity: neighbouring lines read by the SAME voice shape the prosody of this one
    const prev = lines.slice(0, i).reverse().find((x) => member(x.id)?.voiceId === m?.voiceId)?.vo?.text;
    const next = lines.slice(i + 1).find((x) => member(x.id)?.voiceId === m?.voiceId)?.vo?.text;
    log(`Voicing scene ${k}/${lines.length}${m ? ` (${m.name || m.role})` : ''}: “${s.vo!.text.slice(0, 50)}”`, (k / lines.length) * 95);
    const say = p.intake.pronounce; const spoken = (t?: string) => (t ? spokenText(t, say) : t);
    const r = await synthLine(pid, spoken(s.vo!.text)!, m?.voiceId || fallback, { energy: m?.energy, prev: spoken(prev), next: spoken(next) });
    const words = realWords(r.words, say);
    await updateProject(pid, (pp) => { const sc = pp.scenes.find((x) => x.id === s.id); if (sc && sc.vo && sc.vo.text === s.vo!.text) Object.assign(sc.vo, { duration: r.duration, words, file: r.file, hash: r.hash }); });
  }
  await updateProject(pid, (pp) => { pp.audioFile = undefined; pp.audioHash = undefined; if (pp.stage === 'storyboard') pp.stage = 'voice'; });
  const voices = new Set(lines.map((s) => member(s.id)?.voiceId || fallback));
  log(`Voiced ${lines.length} lines with ${voices.size} voice${voices.size > 1 ? 's' : ''}`, 100);
}
