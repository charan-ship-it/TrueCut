// Dev tool: re-measure the scene programs of an existing project and set their vertical shift again (no model calls).
//   npx tsx tools/dev/recenter.ts <projectId>
import { closeDb } from '@truecut/db';
import { loadEnv } from '@truecut/config';
import { recenterPrograms } from '@truecut/core/design/program';
loadEnv();
const id = process.argv[2];
if (!id) { console.error('usage: recenter.ts <projectId>'); process.exit(1); }
await recenterPrograms(id, (m) => console.log(m));
await closeDb();
