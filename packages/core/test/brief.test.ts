import http from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { dbReady } from '../../../tools/test/db';
import { runWithContext } from '@truecut/config';
import { createProject, getProject, closeDb, DEFAULT_WORKSPACE_ID, ensureDefaultWorkspace } from '@truecut/db';
import { briefCandidate, briefPatch, briefBlock, briefSummary, readBrief, knownFromBrief, type Brief } from '../src/director/brief';
import { Intake } from '@truecut/shared/types';

const keyed = <T,>(fn: () => T) => runWithContext({ keys: { anthropic: 'sk-test', anthropicSource: 'workspace' } } as any, fn);
const fresh = (over: any = {}): any => ({ id: 'p1', kind: 'ad', talk: { media: [] }, scenes: [], sources: [], intake: { request: '' }, ...over });
const BRIEF = "A 30-second vertical video announcing our new Slack and GitHub Loops feature to existing customers. Confident and specific. End on 'Try Loops'. Warm female voice. Don't mention pricing.";

describe('what counts as a brief', () => {
  it('accepts a plain-language request as the first message of a fresh video', () => {
    expect(keyed(() => briefCandidate(fresh(), BRIEF, []))).toBe(true);
    expect(keyed(() => briefCandidate(fresh(), `${BRIEF} Changelog: https://example.com/changelog`, [{ kind: 'url' }]))).toBe(true);
  });
  it('leaves everything else to the source-first flow', () => {
    expect(keyed(() => briefCandidate(fresh(), 'https://example.com/pricing', [{ kind: 'url' }]))).toBe(false);          // a bare link
    expect(keyed(() => briefCandidate(fresh(), 'make it punchier', []))).toBe(false);                                     // too short to be a brief
    expect(keyed(() => briefCandidate(fresh({ scenes: [{ id: 's' }] }), BRIEF, []))).toBe(false);                         // a video already under way
    expect(keyed(() => briefCandidate(fresh({ sources: [{ id: 'x' }] }), BRIEF, []))).toBe(false);
    expect(keyed(() => briefCandidate(fresh({ intake: { request: 'already' } }), BRIEF, []))).toBe(false);
    expect(keyed(() => briefCandidate(fresh({ kind: 'talk' }), BRIEF, []))).toBe(false);                                  // founder talks
    expect(keyed(() => briefCandidate(fresh(), BRIEF, [{ kind: 'upload' }]))).toBe(false);                                // recordings
    expect(keyed(() => briefCandidate(fresh(), BRIEF, [{ kind: 'path' }]))).toBe(false);                                  // repos
    const transcript = ['[00:01] Sam: so what changed this quarter', '[00:09] Priya: we shipped loops', '[00:15] Sam: and customers', '[00:22] Priya: love it', '[00:30] Sam: great', '[00:41] Priya: yes'].join('\n');
    expect(keyed(() => briefCandidate(fresh(), transcript, []))).toBe(false);                                             // a pasted call transcript
  });
  it('needs an AI key (without one the usual flow runs)', () => { expect(runWithContext({ keys: { anthropic: '', anthropicSource: 'none' } } as any, () => briefCandidate(fresh(), BRIEF, []))).toBe(false); });
});

describe('what a brief sets', () => {
  const b: Brief = { isBrief: true, voiceNote: 'warm female', lookNote: ' calm, premium ', idea: '', understood: { productName: 'Loops', audience: 'existing customers', tone: 'confident and specific', cta: 'Try Loops', mustAvoid: 'pricing', length: 300, formats: ['9x16', 'bogus', '9x16'] } };
  it('keeps only what it said, validated', () => {
    const patch = briefPatch(b, BRIEF);
    expect(patch).toMatchObject({ productName: 'Loops', audience: 'existing customers', cta: 'Try Loops', mustAvoid: 'pricing', voiceNote: 'warm female', lookNote: 'calm, premium', request: BRIEF });
    expect(patch.length).toBe(60);               // a request for 300s is clamped to what ads allow
    expect(patch.formats).toEqual(['9x16']);     // real formats only, once each
    expect(patch).not.toHaveProperty('goal');    // nothing it did not say
  });
  it('shows the customer\'s own words to every prompt, and says what it understood', () => {
    const p = fresh({ intake: { ...briefPatch(b, BRIEF), length: 30, formats: ['9x16'], tone: 'confident and specific', cta: 'Try Loops' } });
    expect(briefBlock(p)).toContain(BRIEF);
    expect(briefBlock(p)).toContain('Voice they asked for: warm female');
    expect(briefBlock(fresh())).toBe('');
    const s = briefSummary(p);
    expect(s).toMatch(/30s · 9:16 · about Loops · for existing customers/);
    expect(s).toContain('ending on “Try Loops”');
    expect(s).toContain('avoiding: pricing');
  });
});

describe('what counts as already answered', () => {
  it('is only what the customer said, never a TrueCut default', () => {
    const base = Intake.parse({});
    expect(knownFromBrief({ intake: base } as any)).toEqual({});                                   // an empty brief answers nothing (the default goal is not an answer)
    const said = knownFromBrief({ intake: { ...base, cta: 'Try Scribe', length: 25, audience: 'sales leaders' } } as any);
    expect(said).toEqual({ cta: 'Try Scribe', length: 25, audience: 'sales leaders' });
    expect(said).not.toHaveProperty('goal');                                                       // "Book demos" was never said
  });
});

describe.skipIf(!dbReady)('reading a brief', () => {
  let server: http.Server; let reply: any = null;
  beforeAll(async () => {
    server = http.createServer((req, res) => { req.on('data', () => {}); req.on('end', () => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ id: 'm', type: 'message', role: 'assistant', model: 'claude-opus-5-5', stop_reason: 'tool_use', usage: { input_tokens: 100, output_tokens: 50 }, content: [{ type: 'tool_use', id: 'tu1', name: 'record_brief', input: reply }] })); }); });
    await new Promise<void>((r) => server.listen(0, r));
    process.env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${(server.address() as any).port}`;
    process.env.TRUECUT_ENCRYPTION_KEY = 'test-encryption-key-0123456789abcdef-xyz';
    await ensureDefaultWorkspace();
  });
  afterAll(async () => { server.close(); delete process.env.ANTHROPIC_BASE_URL; await closeDb(); });
  const ctx = (pid: string) => ({ workspaceId: DEFAULT_WORKSPACE_ID, projectId: pid, keys: { anthropic: 'sk-test', anthropicSource: 'workspace' as const } }) as any;

  it('puts the brief into the intake the rest of the flow runs on', async () => {
    const p = await createProject('Brief test');
    reply = { isBrief: true, voiceNote: 'warm female', understood: { productName: 'Loops', cta: 'Try Loops', length: 30, formats: ['9x16'], mustAvoid: 'pricing' } };
    const b = await runWithContext(ctx(p.id), () => readBrief(p.id, BRIEF));
    expect(b?.isBrief).toBe(true);
    const q = await getProject(p.id);
    expect(q.intake).toMatchObject({ productName: 'Loops', cta: 'Try Loops', length: 30, formats: ['9x16'], mustAvoid: 'pricing', voiceNote: 'warm female', request: BRIEF });
  });
  it('returns null and changes nothing when the message is source material, not a brief', async () => {
    const p = await createProject('Not a brief');
    reply = { isBrief: false, understood: {} };
    expect(await runWithContext(ctx(p.id), () => readBrief(p.id, 'Here are my notes from the call: we shipped loops and customers love it, more detail below.'))).toBeNull();
    expect((await getProject(p.id)).intake.request).toBe('');
  });
});

import { wrongProduct } from '../src/design/pictures';
describe('pictures that must not reach a scene', () => {
  it('flags a capture the analysis called another product, and keeps the right ones', () => {
    expect(wrongProduct('The Grab hero (\'Grab the bug\'), a different product. Do not use.')).toBe(true);
    expect(wrongProduct("An Agent Wiki 'four screens' demo, a different product that is mislabelled as Scribe")).toBe(true);
    expect(wrongProduct('Scribe product hero. It is not relevant to the Grab ad.')).toBe(true);
    expect(wrongProduct('The Scribe hero. Headline: One notetaker for every meeting.')).toBe(false);
    expect(wrongProduct(undefined)).toBe(false);
  });
});

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { logoTone, toneNote } from '../src/design/pictures';
import { ffmpeg } from '../src/render/media';
describe('logo tone', () => {
  it('knows a white logo from a dark one, so a scene never puts it on a surface it vanishes on', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-tone-'));
    try {
      for (const [name, colour, want] of [['w.png', 'white', 'light'], ['k.png', 'black', 'dark'], ['o.png', '0xF47920', 'mixed']] as const) {
        await ffmpeg(['-f', 'lavfi', '-i', `color=c=${colour}:s=64x32`, '-frames:v', '1', path.join(dir, name)]);
        expect(await logoTone(path.join(dir, name))).toBe(want);
      }
      expect(toneNote('light')).toMatch(/only on a dark surface/);
      expect(toneNote('mixed')).toBe('');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
});

import { shortName } from '../src/ads/ai';
describe('names', () => {
  it('keeps a name to what people say, not a description', () => {
    expect(shortName('Slalom (AI transformation, legacy modernization & digital product building services)')).toBe('Slalom');
    expect(shortName('Scribe — the AI notetaker')).toBe('Scribe');
    expect(shortName('Agent Nick')).toBe('Agent Nick');
    expect(shortName('Coca-Cola')).toBe('Coca-Cola');
  });
});
