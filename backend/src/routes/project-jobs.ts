import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { ProjectJobs } from '../jobs/service.js';

const jobParams = z.object({ id: z.uuid(), name: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/) });

export function projectJobRoutes(app: FastifyInstance, jobs: ProjectJobs) {
  app.get('/api/projects/:id/jobs', async request => {
    const { id } = z.object({ id: z.uuid() }).parse(request.params);
    return jobs.list(request.user.id, id);
  });

  app.get('/api/projects/:id/jobs/:name/logs', async request => {
    const { id, name } = jobParams.parse(request.params);
    const { lines } = z.object({ lines: z.coerce.number().int().min(1).max(5000).default(200) }).parse(request.query);
    return { log: await jobs.logs(request.user.id, id, name, lines) };
  });

  app.post('/api/projects/:id/jobs/:name/stop', async request => {
    const { id, name } = jobParams.parse(request.params);
    await jobs.stop(request.user.id, id, name);
    return { ok: true };
  });
}
