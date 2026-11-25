// Dev tool: (re)draw chosen scenes of an existing project with the scene-program authoring loop.
//   npx tsx tools/dev/author.ts <projectId> <sceneId[,sceneId…]|all> ["what to change"]
// "all" draws every program / reveal / end scene that has no drawing yet. Prints the time taken and each scene's critic note.
import { getProject, closeDb } from '@truecut/db';
import { loadEnv } from '@truecut/config';
import { authorPrograms } from '@truecut/core/design/program';
loadEnv();
const [, , id, which, instruction = ''] = process.argv;
if (!id || !which) { console.error('usage: author.ts <projectId> <sceneId,…|all> ["instruction"]'); process.exit(1); }
const t0 = Date.now();
await authorPrograms(id, (m, pct) => console.log(`${pct != null ? `[${Math.round(pct)}%] ` : '       '}${m}`), which === 'all' ? undefined : which.split(','), instruction);
const p = await getProject(id);
console.log(`\ndone in ${((Date.now() - t0) / 1000).toFixed(0)}s`);
for (const s of p.scenes) console.log(`${s.id} [${s.type}${s.props?.html ? ', drawn ' + String(s.props.html).length + ' chars' : ''}] ${s.notes || ''}`);
await closeDb();
