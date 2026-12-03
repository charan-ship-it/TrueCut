import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { programDoc } from '@truecut/engine/program.js';
import { launchBrowser } from '../src/render/browser';

// A film can ask for three.js (3D scenes and characters). The library is shipped with the player and inlined into
// the offline sandbox; this renders a real composition through the same document and the same headless browser the
// renderer and the director's review use, and checks the 3D actually draws and follows t.
describe('3D in a film', () => {
  it('draws a three.js scene inside the sandbox, frame-exact from t', async () => {
    const three = fs.readFileSync(path.resolve(__dirname, '../../engine/src/lib/three-r149.min.js'), 'utf8');
    const html = `<canvas id="c" width="400" height="400"></canvas><script>
      const r = new THREE.WebGLRenderer({ canvas: document.getElementById('c'), antialias: true, preserveDrawingBuffer: true });
      r.setClearColor(0x101010); const scene = new THREE.Scene(); const cam = new THREE.PerspectiveCamera(40, 1, 0.1, 100); cam.position.z = 6;
      const cube = new THREE.Mesh(new THREE.BoxGeometry(2, 2, 2), new THREE.MeshBasicMaterial({ color: 0xff6a00 })); scene.add(cube);
      window.seek = function (t) { cube.position.x = t < 1 ? -1.5 : 1.5; cube.rotation.y = t; r.render(scene, cam); };
    </script>`;
    const P = { W: 400, H: 400, CC: 200, dur: 2, seed: 7, words: [], lines: [], scenes: [], assets: {}, ids: {}, safe: {}, fonts: [] };
    const theme = { accent: '#000', accent2: '#000', ink: '#fff', muted: '#888', bg: '#000', bg2: '#000', card: '#000', line: '#333', accentInk: '#fff', fonts: { body: 'Inter', display: 'Inter', mono: 'Inter' } };
    const b = await launchBrowser();
    try {
      const pg = await b.newPage({ viewport: { width: 400, height: 400 } });
      const errs: string[] = []; pg.on('pageerror', (e) => errs.push(e.message));
      await pg.setContent(programDoc(html, P, theme, {}, 200000, three));
      await pg.waitForFunction(() => typeof (window as any).seek === 'function');
      const orangeAt = async (t: number) => {
        await pg.evaluate((x) => (window as any).seek(x), t);
        const png = await pg.screenshot({ type: 'png' });
        return pg.evaluate(async (b64) => { const img = new Image(); img.src = 'data:image/png;base64,' + b64; await img.decode(); const c = document.createElement('canvas'); c.width = 400; c.height = 400; const g = c.getContext('2d')!; g.drawImage(img, 0, 0);
          const side = (x0: number) => { const d = g.getImageData(x0, 150, 100, 100).data; let n = 0; for (let i = 0; i < d.length; i += 4) if (d[i] > 200 && d[i + 1] > 70 && d[i + 1] < 140 && d[i + 2] < 60) n++; return n; };
          return { left: side(40), right: side(260) }; }, png.toString('base64'));
      };
      const a = await orangeAt(0.2); const c = await orangeAt(1.6);
      expect(errs).toEqual([]);
      expect(a.left).toBeGreaterThan(2000); expect(a.right).toBeLessThan(200);   // at t=0.2 the cube is on the left
      expect(c.right).toBeGreaterThan(2000); expect(c.left).toBeLessThan(200);   // at t=1.6 it has moved right
      expect(await orangeAt(0.2)).toEqual(a);                                    // the same t draws the same frame
    } finally { await b.close(); }
  }, 60000);
});
