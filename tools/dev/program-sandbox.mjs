// Dev check: load a composition with a hostile scene program and report what the sandbox let it do.
// node tools/dev/program-sandbox.mjs <comp.json>   (the scene's seek() writes its findings to window.__r)
import { chromium } from 'playwright'; import fs from 'fs'; import path from 'path'; import http from 'http';
const comp = JSON.parse(fs.readFileSync(process.argv[2],'utf8'));
const root = path.resolve('packages/engine/src');
const srv = http.createServer((q,s)=>{const f=path.join(root,decodeURIComponent(q.url.split('?')[0]).replace('/engine/',''));if(!fs.existsSync(f)||fs.statSync(f).isDirectory()){s.writeHead(404);return s.end()}s.writeHead(200,{'content-type':f.endsWith('.js')?'text/javascript':f.endsWith('.html')?'text/html':'application/octet-stream'});fs.createReadStream(f).pipe(s)});
await new Promise(r=>srv.listen(0,'127.0.0.1',r)); const port=srv.address().port;
const b=await chromium.launch(); const pg=await b.newPage({viewport:{width:1080,height:1350}});
const reqs=[]; pg.on('request',r=>{ if(!r.url().startsWith('http://127.0.0.1')&&!r.url().startsWith('data:')&&!r.url().startsWith('about:')) reqs.push(r.url()) });
const outcome=[]; pg.on('requestfinished',r=>{ if(/^https?:\/\/(?!127\.0\.0\.1)/.test(r.url())) outcome.push('FINISHED '+r.url()) }); pg.on('requestfailed',r=>{ if(/^https?:\/\/(?!127\.0\.0\.1)/.test(r.url())) outcome.push('failed '+r.url()+' '+(r.failure()&&r.failure().errorText)) });
await pg.addInitScript(c=>{window.__COMP__=c},comp);
await pg.goto(`http://127.0.0.1:${port}/engine/player.html?render=1&format=4x5`);
await pg.waitForFunction(()=>window.ready); await pg.evaluate(()=>window.ready);
await pg.evaluate(()=>window.render(1)); await pg.waitForTimeout(800); await pg.evaluate(()=>window.render(1.2));
const fr = pg.frames().find(f=>f!==pg.mainFrame());
console.log('result', await fr.evaluate(()=>JSON.stringify(window.__r)).catch(e=>'evalerr '+e.message));
console.log('outbound requests (attempted)', JSON.stringify(reqs)); console.log('outcome', JSON.stringify(outcome));
await b.close(); srv.close();
