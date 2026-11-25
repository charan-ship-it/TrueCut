// Dev tool: drive the real chat flow from one message to a finished video, the way the app does (startTurn), and print what Nick says.
//   npx tsx tools/dev/chat.ts "<the brief>" [--render] [--formats 9x16]
// It accepts what the chat proposes (pre-filled answers, the first angle) so the run is hands-off; --render finishes with the render.
import { createProject, getProject, closeDb } from '@truecut/db';
import { loadEnv } from '@truecut/config';
import { startTurn, type Action } from '@truecut/core/director/agent';
import { projectPath } from '@truecut/storage';
loadEnv();
const argv = process.argv.slice(2); const text = argv.find((a) => !a.startsWith('--')) || '';
if (!text) { console.error('usage: chat.ts "<brief>" [--render] [--formats 9x16]'); process.exit(1); }
const fmt = argv.includes('--formats') ? argv[argv.indexOf('--formats') + 1] : '';
const t0 = Date.now(); const stamp = () => `[${String(Math.round((Date.now() - t0) / 1000)).padStart(4)}s]`;
const p0 = await createProject('ZZ brief-first test'); const pid = p0.id;
let seen = 0;
const show = async () => { const p = await getProject(pid); for (const m of p.chat.slice(seen)) { if (m.role === 'nick' && m.text) console.log(`${stamp()} NICK: ${m.text.replace(/\s+/g, ' ').slice(0, 420)}`); else if (m.role === 'user') console.log(`${stamp()} YOU:  ${m.text.slice(0, 200)}`); for (const c of m.cards || []) console.log(`${stamp()}   card: ${c.kind}${c.title ? ' · ' + c.title : ''}`); } seen = p.chat.length; return p; };
const turn = async (a: Action) => {
  await startTurn(pid, a);
  for (;;) { await new Promise((r) => setTimeout(r, 3000)); const p = await getProject(pid); if (!p.agentBusy) break; if (Date.now() - t0 > 40 * 60_000) throw new Error('timed out'); }
  return show();
};
let p = await turn({ type: 'message', text });
console.log(`${stamp()} intake: ${JSON.stringify({ length: p.intake.length, formats: p.intake.formats, cta: p.intake.cta, audience: p.intake.audience, tone: p.intake.tone, mustAvoid: p.intake.mustAvoid, voiceNote: p.intake.voiceNote, lookNote: p.intake.lookNote })}`);
console.log(`${stamp()} stage=${p.stage} facts=${p.facts.length} questions=${p.questions.length}`);
if (!p.angles.length && p.stage === 'questions') { // the questions card was shown: accept the pre-filled answers
  const answers: Record<string, string> = {}; for (const q of p.questions) answers[q.id] = q.suggested || '';
  p = await turn({ type: 'answers', answers });
}
if (p.angles.length && !p.scenes.length) { console.log(`${stamp()} angles: ${p.angles.map((a) => a.title).join(' | ')}`); p = await turn({ type: 'angle', id: p.angles[0].id }); }
console.log(`${stamp()} scenes: ${p.scenes.map((s) => `${s.type}`).join(', ')}`);
console.log(`${stamp()} voice: ${p.cast.members.map((m) => `${m.role}=${m.voiceId.slice(0, 6)} (${m.why})`).join(' ; ')}`);
if (argv.includes('--render')) { p = await turn({ type: 'render', formats: (fmt ? [fmt] : p.intake.formats) as any }); const r = p.renders[p.renders.length - 1]; if (r) console.log(`${stamp()} DONE ${projectPath(pid, r.file)}`); }
console.log(`${stamp()} project ${pid}`);
await closeDb();
