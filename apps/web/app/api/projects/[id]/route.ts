import { ok, projectRoute } from '@/lib/http';
import { deleteProject, getProject, updateProject, projectSpend } from '@truecut/db';
import { removeProject } from '@truecut/storage';
import { checkScenes } from '@truecut/shared/facts';
import { projectJobs, isBusy } from '@truecut/queue';
import { Project } from '@truecut/shared/types';
import { MIX_VERSION } from '@truecut/core/film/audio';
import { startAudio } from '@truecut/core/director/actions';
export const dynamic = 'force-dynamic';
type C = { params: { id: string } };
const EDITABLE = ['name', 'intake', 'facts', 'questions', 'visuals', 'scenes', 'music', 'brief', 'stage', 'style', 'favorite', 'kind', 'angleId', 'talk', 'cast'] as const;
const view = async (id: string) => {
  const [p, busy, jobs, spend] = await Promise.all([getProject(id), isBusy(id), projectJobs(id), projectSpend(id)]);
  p.agentBusy = busy;
  // a film mixed the old way is re-mixed once in the background, so its preview and next render get the current soundtrack
  if (p.film?.html && p.film.lines?.length && p.film.mixVersion !== MIX_VERSION && p.film.mixQueued !== MIX_VERSION && !busy) {
    await updateProject(id, (pp) => { if (pp.film) pp.film.mixQueued = MIX_VERSION; });
    await startAudio(id).catch(() => {});
  }
  return { project: p, issues: checkScenes(p), jobs: jobs.slice(0, 12), spend };
};
export const GET = projectRoute(async (_r: Request, { params }: C) => ok(await view(params.id)));
export const PATCH = projectRoute(async (req: Request, { params }: C) => {
  const b = await req.json();
  await updateProject(params.id, (p) => {
    const next: any = { ...p };
    for (const k of EDITABLE) if (b[k] !== undefined) next[k] = b[k];
    // scenes edited → voice for changed lines and the soundtrack are stale
    if (b.scenes) {
      next.scenes = b.scenes.map((s: any) => { const old = p.scenes.find((o) => o.id === s.id); if (s.vo && old?.vo && old.vo.text === s.vo.text) return { ...s, vo: { ...old.vo, ...s.vo } }; if (s.vo) return { ...s, vo: { text: s.vo.text } }; return s; });
      next.audioHash = undefined;
    }
    if (b.music || b.cast) next.audioHash = undefined;
    return Project.parse(next);
  });
  return ok(await view(params.id));
});
export const DELETE = projectRoute(async (_r: Request, { params }: C) => { await deleteProject(params.id); await removeProject(params.id); return ok({ deleted: true }); });
