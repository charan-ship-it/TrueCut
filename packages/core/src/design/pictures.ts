import { ffmpeg } from '../render/media';

// Which of a project's pictures may go in the video. The library and the crawler can hand over captures of OTHER products (a Grab hero filed under
// "Scribe website"); the analysis says so in its description, and a picture it calls out that way must never reach a scene, whatever its `use` flag says.
export const wrongProduct = (description?: string) => /\b(different|another|other|wrong) (product|brand|company)\b|\bdo not use\b|\bmislabell?ed\b|\bnot relevant to (the|this)\b/i.test(String(description ?? ''));

/** Is a logo light (white or near it, made for a dark background), dark, or in between? Read from its opaque pixels. A white logo set on a white panel is invisible, which is what a scene did to a customer's own file. */
export async function logoTone(file: string): Promise<'light' | 'dark' | 'mixed'> {
  try {
    const raw = await ffmpeg(['-i', file, '-vf', 'scale=64:-1,format=rgba', '-frames:v', '1', '-f', 'rawvideo', '-']);
    let n = 0, sum = 0;
    for (let i = 0; i + 3 < raw.length; i += 4) { if (raw[i + 3] < 80) continue; n++; sum += (0.2126 * raw[i] + 0.7152 * raw[i + 1] + 0.0722 * raw[i + 2]) / 255; }
    if (n < 20) return 'mixed';
    const m = sum / n; return m > 0.8 ? 'light' : m < 0.25 ? 'dark' : 'mixed';
  } catch { return 'mixed'; }
}
export const toneNote = (t: 'light' | 'dark' | 'mixed') => t === 'light' ? ' THIS LOGO IS WHITE / NEAR-WHITE: it is invisible on a light or white surface. Put it only on a dark surface (a dark card, the dark ink colour, a dark scene), never on white, cream or a light card.' : t === 'dark' ? ' THIS LOGO IS DARK: it is invisible on a dark surface. Put it only on a light surface.' : '';
