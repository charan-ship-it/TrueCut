// Brief-first intake. The first message of a video can be a plain-language brief instead of a link:
//   "A 30-second vertical video announcing our new Slack and GitHub Loops feature to existing customers. Confident and
//    specific. Show it replacing the manual handoff. End on 'Try Loops'. Warm female voice. Don't mention pricing."
// readBrief() turns that ONE message into what the rest of the flow already runs on (Project.intake: length, formats, tone,
// audience, CTA, must-say / must-avoid) plus three things it did not have: the request itself, the voice asked for and the look
// asked for. Nothing downstream is new: the brief is stored as a source (so its claims are fact-checked like any source),
// the usual analysis and questions follow (asking only what the brief left open), and every later prompt (angles, art
// direction, the storyboard, voice casting) is shown the customer's own words through briefBlock().
import { config } from '@truecut/config';
import { getProject, updateProject } from '@truecut/db';
import { Intake as IntakeSchema, type Project, type Intake } from '@truecut/shared/types';
import { callTool } from '../system/claude';

export type Brief = {
  isBrief: boolean;
  understood: Partial<Pick<Intake, 'brandName' | 'productName' | 'oneLiner' | 'audience' | 'goal' | 'tone' | 'cta' | 'ctaUrl' | 'mustSay' | 'mustAvoid'>> & { length?: number; formats?: string[] };
  voiceNote: string; lookNote: string; idea: string;
};

const FORMATS = ['4x5', '9x16', '1x1'];

const BRIEF_TOOL = {
  name: 'record_brief', description: "What the person asked for, in their words.",
  input_schema: { type: 'object', required: ['isBrief', 'understood'], properties: {
    isBrief: { type: 'boolean', description: 'true when the message is a request to make a video (even a short one). false when it is source material instead: pasted notes, a call transcript, a document, a bare link.' },
    understood: { type: 'object', description: 'Only what the message actually says or clearly implies. Leave out anything it does not.', properties: {
      brandName: { type: 'string', description: 'the company or brand, if the message gives one' }, productName: { type: 'string', description: 'the PRODUCT the video is for, the name a viewer would know it by ("Fieldnote", "Linear"), NOT the feature being announced inside it. A launch of a feature belongs in oneLiner.' },
      oneLiner: { type: 'string', description: 'what the video announces or shows, in one plain sentence taken from the message (for a feature launch: the product and the new feature, e.g. "Fieldnote now saves notes offline and syncs them when signal returns")' },
      audience: { type: 'string', description: 'who the video is for' }, goal: { type: 'string', description: 'what the viewer should do or feel' },
      tone: { type: 'string', description: 'the tone they asked for, in their words' },
      length: { type: 'number', description: 'seconds, only if stated' },
      formats: { type: 'array', items: { type: 'string', enum: FORMATS }, description: 'vertical / Reels / Shorts / Stories / TikTok → 9x16; LinkedIn or Instagram feed → 4x5; square → 1x1. Leave empty if not stated.' },
      cta: { type: 'string', description: 'the call to action / closing line, exactly as they gave it' }, ctaUrl: { type: 'string' },
      mustSay: { type: 'string', description: 'words or claims they said must appear' }, mustAvoid: { type: 'string', description: 'what they said not to mention or show' },
    } },
    voiceNote: { type: 'string', description: 'the voice they asked for (gender, age, energy, accent, language), in their words. Empty if not stated.' },
    lookNote: { type: 'string', description: 'the look or mood they asked for (colours, feel, references), in their words. Empty if not stated.' },
    idea: { type: 'string', description: 'any creative idea they gave for what the video shows (a metaphor, a before/after, a scene), in their words. Empty if none.' },
  } },
};

/** Is this message the opening brief of a fresh video? Cheap checks first: no model call for a bare link, a transcript, a recording, a repo or a project already under way. */
export function briefCandidate(p: Project, text: string, found: { kind: string }[]): boolean {
  if (!config.anthropicKey) return false;
  if (p.kind === 'talk' || p.talk?.media?.length) return false;
  if (p.scenes.length || p.sources.length || p.intake.request) return false; // only the first message of a fresh video
  if (found.some((f) => f.kind === 'upload' || f.kind === 'path')) return false; // recordings and repos keep the existing flow
  const prose = text.replace(/\bhttps?:\/\/\S+|\b[\w.-]+\.[a-z]{2,}(\/\S*)?/gi, ' ').replace(/\s+/g, ' ').trim();
  if (prose.length < 25) return false;
  const lines = text.split('\n');
  const stamped = lines.filter((l) => /^\s*(\[?\d{1,2}:\d{2}|[A-Z][\w .]{1,24}:\s)/.test(l)).length;
  if (lines.length >= 6 && stamped >= 4) return false; // a pasted call transcript
  return true;
}

const clip = (v: unknown, n = 400) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, n);

/** The intake fields a parsed brief sets: only what it said, validated (a length is 10-60s, formats are real formats). */
export function briefPatch(b: Brief, text: string): Partial<Intake> {
  const u = b.understood || {}; const out: Partial<Intake> = {};
  for (const k of ['brandName', 'productName', 'oneLiner', 'audience', 'goal', 'tone', 'cta', 'ctaUrl', 'mustSay', 'mustAvoid'] as const) { const v = clip(u[k]); if (v) out[k] = v; }
  const len = Number(u.length); if (Number.isFinite(len) && len > 0) out.length = Math.max(10, Math.min(60, Math.round(len)));
  const fm = (u.formats || []).filter((f) => FORMATS.includes(f)); if (fm.length) out.formats = [...new Set(fm)] as Intake['formats'];
  out.request = String(text).slice(0, 4000).trim();
  const vn = clip(b.voiceNote), ln = clip(b.lookNote); if (vn) out.voiceNote = vn; if (ln) out.lookNote = ln;
  return out;
}

/** Read the first message as a brief. Returns null when it is not one (the usual source-first flow then runs unchanged). */
export async function readBrief(pid: string, text: string): Promise<Brief | null> {
  const out = await callTool<Brief>({
    model: config.model, maxTokens: 2000, operation: 'brief', what: 'Reading your brief',
    system: `You read a marketer's plain-language request for a video and record what they asked for. Record only what they said or clearly implied, in their own words: never invent a number, a claim, a name, a tone or a deadline they did not give, and never fill a gap with a guess (the rest of the process asks about gaps). If the message is not a request to make a video (pasted notes, a transcript, a document, a bare link), set isBrief to false.`,
    tool: BRIEF_TOOL, content: [{ type: 'text', text }],
  });
  if (!out?.isBrief) return null;
  await updateProject(pid, (pp) => { Object.assign(pp.intake, briefPatch(out, text)); });
  return out;
}

/** The customer's own words, for every prompt that decides something about the video. '' when there is no brief. */
export function briefBlock(p: Project): string {
  const i = p.intake; if (!i.request) return '';
  return `\n\nTHE CUSTOMER'S BRIEF, in their own words. It outranks every default, and satisfying it comes first:\n"""${i.request.slice(0, 2500)}"""\n${i.voiceNote ? `Voice they asked for: ${i.voiceNote}\n` : ''}${i.lookNote ? `Look they asked for: ${i.lookNote}\n` : ''}`;
}

/** One short message that says what was understood, so a wrong reading is caught before anything is made. */
export function briefSummary(p: Project): string {
  const i = p.intake; const parts: string[] = [];
  parts.push(`${i.length}s`); parts.push((i.formats || []).map((f) => f.replace('x', ':')).join(' + '));
  if (i.productName) parts.push(`about ${i.productName}`);
  if (i.audience) parts.push(`for ${i.audience}`);
  if (i.tone && i.tone !== 'Confident, specific, a little bold') parts.push(`tone: ${i.tone}`);
  if (i.cta && i.cta !== 'Book a demo') parts.push(`ending on “${i.cta}”`);
  if (i.mustAvoid) parts.push(`avoiding: ${i.mustAvoid}`);
  if (i.voiceNote) parts.push(`voice: ${i.voiceNote}`);
  if (i.lookNote) parts.push(`look: ${i.lookNote}`);
  return `Here's your brief as I read it: ${parts.filter(Boolean).join(' · ')}. If anything is off, tell me and I'll change it.`;
}

/** What the customer has actually said, for "do not ask again": the intake fields that differ from TrueCut's own defaults. A default ("Book demos", "Book a demo") is not an answer, and showing it as one made the questions argue with the customer about a goal they never gave. */
export function knownFromBrief(p: Project): Record<string, unknown> {
  const d = IntakeSchema.parse({}) as Record<string, unknown>; const i = p.intake as Record<string, unknown>; const out: Record<string, unknown> = {};
  for (const k of ['productName', 'audience', 'goal', 'tone', 'length', 'formats', 'cta', 'mustSay', 'mustAvoid']) {
    if (JSON.stringify(i[k]) !== JSON.stringify(d[k]) && i[k] != null && i[k] !== '') out[k] = i[k];
  }
  return out;
}
