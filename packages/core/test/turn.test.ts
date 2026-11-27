import { afterAll, describe, expect, it } from 'vitest';
import { dbReady } from '../../../tools/test/db';
import { createProject, getProject, closeDb } from '@truecut/db';
import { startTurn, BusyError } from '../src/director/agent';

describe.skipIf(!dbReady)('Nick turns', () => {
  afterAll(() => closeDb());
  it('starts only one turn when a message is sent twice at once', async () => {
    const p = await createProject('Double submit');
    const r = await Promise.allSettled([startTurn(p.id, { type: 'message', text: 'hi' }), startTurn(p.id, { type: 'message', text: 'hi' })]);
    expect(r.filter((x) => x.status === 'fulfilled')).toHaveLength(1);
    expect((r.find((x) => x.status === 'rejected') as PromiseRejectedResult).reason).toBeInstanceOf(BusyError);
    expect((await getProject(p.id)).chat.filter((m) => m.role === 'user')).toHaveLength(1);
  });
});

describe.skipIf(!dbReady)('no Claude key', () => {
  afterAll(() => closeDb());
  it('stops and says so instead of making a template video, and remembers where it stopped', async () => {
    const { config } = await import('@truecut/config');
    const saved = process.env.ANTHROPIC_API_KEY; process.env.ANTHROPIC_API_KEY = '';
    try {
      expect(config.anthropicKey).toBe('');
      const p = await createProject('No key');
      await startTurn(p.id, { type: 'message', text: 'https://example.com' });
      const until = Date.now() + 15000; let q = await getProject(p.id);
      while (q.agentBusy && Date.now() < until) { await new Promise((r) => setTimeout(r, 100)); q = await getProject(p.id); }
      const last = q.chat[q.chat.length - 1];
      expect(last.role).toBe('nick');
      expect(last.text).toMatch(/without a Claude key/);
      expect(q.blockedAction).toMatchObject({ type: 'message', text: 'https://example.com' });
      expect(q.sources).toHaveLength(0); // nothing was read or made with templates
      expect(q.scenes).toHaveLength(0);
    } finally { process.env.ANTHROPIC_API_KEY = saved; }
  });
});
