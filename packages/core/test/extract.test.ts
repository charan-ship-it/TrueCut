import { describe, expect, it } from 'vitest';
import { chromium } from 'playwright';
import { EXTRACT_JS } from '../src/sources/ingest';

// The crawler's in-page script is a string, so the type checker cannot see it: a broken regular expression in it
// once made every link crawl fail. Run it on a real page.
describe('the crawler page script', () => {
  it('returns the text, the links to follow, the brand colours by use and the type scale', async () => {
    const b = await chromium.launch();
    try {
      const pg = await b.newPage();
      const html = `<html><body style="background:#0f1c41;color:#fff;font-family:serif"><header><a href="/"><img alt="Acme logo" src="data:image/gif;base64,R0lGODlhAQABAAAAACw="></a></header>
        <main><h1 style="font-size:80px;font-weight:300">Pilots don't scale</h1><p>Only 21% of leaders report enterprise-wide AI.</p>
        <a href="/insights/report">Read the report</a><div style="background:#0c62fb;width:600px;height:300px">x</div></main></body></html>`;
      await pg.route('https://acme.test/**', (r) => r.fulfill({ contentType: 'text/html', body: html }));
      await pg.goto('https://acme.test/');
      const ex: any = await pg.evaluate(EXTRACT_JS);
      expect(ex.text).toMatch(/21% of leaders/);
      expect(ex.links.map((l: any) => l.text)).toContain('Read the report');
      expect(ex.palette.slice(0, 3)).toEqual(expect.arrayContaining(['#0f1c41', '#0c62fb']));
      expect(ex.look.h1).toBe('80px 300');
    } finally { await b.close(); }
  });
});
