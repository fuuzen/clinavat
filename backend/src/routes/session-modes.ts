import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { sessionFor, type Context } from '../context.js';
import type { Orchestrator } from '../orchestration/service.js';

const sessionParam = z.object({ id: z.uuid() });
const boostParam = z.object({ id: z.uuid(), boostId: z.uuid() });
const swarmParam = z.object({ id: z.uuid(), swarmId: z.uuid() });
const teamworkParam = z.object({ id: z.uuid(), runId: z.uuid() });

/** Routes for Clinavat's native high-level orchestration modes (`/boost`, `/swarm`, `/teamwork`). */
export function sessionModeRoutes(app: FastifyInstance, context: Context, orchestrator: Orchestrator): void {
  app.post('/api/sessions/:id/boost', async (request, reply) => {
    const { id } = sessionParam.parse(request.params);
    const input = z.object({
      problem: z.string().trim().min(1, '请输入要攻关的问题描述').max(20_000),
      maxRounds: z.number().int().min(1).max(3).optional(),
    }).strict().parse(request.body ?? {});
    const master = sessionFor(context, id, request.user.id);
    const run = await orchestrator.boost.start(request.user, master, input);
    return reply.code(201).send({ boost: run, view: orchestrator.view(id) });
  });

  app.post('/api/sessions/:id/boost/:boostId/stop', async request => {
    const { id, boostId } = boostParam.parse(request.params);
    sessionFor(context, id, request.user.id);
    z.object({}).strict().parse(request.body ?? {});
    const run = await orchestrator.boost.stop(request.user, id, boostId);
    return { boost: run, view: orchestrator.view(id) };
  });

  app.post('/api/sessions/:id/boost/:boostId/resume', async request => {
    const { id, boostId } = boostParam.parse(request.params);
    sessionFor(context, id, request.user.id);
    z.object({}).strict().parse(request.body ?? {});
    const run = await orchestrator.boost.resume(request.user, id, boostId);
    return { boost: run, view: orchestrator.view(id) };
  });

  app.post('/api/sessions/:id/swarm', async (request, reply) => {
    const { id } = sessionParam.parse(request.params);
    const input = z.object({
      goal: z.string().trim().min(1, '请输入蜂群任务目标').max(20_000),
      title: z.string().trim().min(1).max(80).optional(),
    }).strict().parse(request.body ?? {});
    const master = sessionFor(context, id, request.user.id);
    const swarm = await orchestrator.swarm.startFromUser(request.user, master, input);
    return reply.code(201).send({ swarm, view: orchestrator.view(id) });
  });

  app.post('/api/sessions/:id/swarm/:swarmId/posts', async (request, reply) => {
    const { id, swarmId } = swarmParam.parse(request.params);
    const { content } = z.object({
      content: z.string().trim().min(1, '消息内容不能为空').max(12_000),
    }).strict().parse(request.body ?? {});
    const master = sessionFor(context, id, request.user.id);
    const swarm = await orchestrator.swarm.postFromUser(request.user, master, swarmId, content);
    return reply.code(201).send({ swarm, view: orchestrator.view(id) });
  });

  app.post('/api/sessions/:id/swarm/:swarmId/stop', async request => {
    const { id, swarmId } = swarmParam.parse(request.params);
    sessionFor(context, id, request.user.id);
    z.object({}).strict().parse(request.body ?? {});
    const swarm = await orchestrator.swarm.stop(request.user, id, swarmId);
    return { swarm, view: orchestrator.view(id) };
  });

  app.post('/api/sessions/:id/teamwork', async (request, reply) => {
    const { id } = sessionParam.parse(request.params);
    const input = z.object({
      objective: z.string().trim().min(1, '请输入团队任务目标').max(20_000),
      skipInterview: z.boolean().optional(),
    }).strict().parse(request.body ?? {});
    const master = sessionFor(context, id, request.user.id);
    const teamwork = await orchestrator.teamwork.start(request.user, master, input);
    return reply.code(201).send({ teamwork, view: orchestrator.view(id) });
  });

  app.post('/api/sessions/:id/teamwork/:runId/interview', async request => {
    const { id, runId } = teamworkParam.parse(request.params);
    const { answers } = z.object({
      answers: z.record(z.string().min(1).max(64), z.string().max(4000)),
    }).strict().parse(request.body ?? {});
    sessionFor(context, id, request.user.id);
    const teamwork = await orchestrator.teamwork.submitInterview(request.user, id, runId, answers);
    return { teamwork, view: orchestrator.view(id) };
  });

  app.post('/api/sessions/:id/teamwork/:runId/approve', async request => {
    const { id, runId } = teamworkParam.parse(request.params);
    const input = z.object({
      action: z.enum(['approve', 'revise']),
      feedback: z.string().trim().max(8000).optional(),
      specMarkdown: z.string().trim().max(30_000).optional(),
    }).strict().parse(request.body ?? {});
    sessionFor(context, id, request.user.id);
    const teamwork = await orchestrator.teamwork.reviewPlan(request.user, id, runId, input);
    return { teamwork, view: orchestrator.view(id) };
  });

  app.post('/api/sessions/:id/teamwork/:runId/pause', async request => {
    const { id, runId } = teamworkParam.parse(request.params);
    sessionFor(context, id, request.user.id);
    z.object({}).strict().parse(request.body ?? {});
    const teamwork = await orchestrator.teamwork.pause(request.user, id, runId);
    return { teamwork, view: orchestrator.view(id) };
  });

  app.post('/api/sessions/:id/teamwork/:runId/resume', async request => {
    const { id, runId } = teamworkParam.parse(request.params);
    sessionFor(context, id, request.user.id);
    z.object({}).strict().parse(request.body ?? {});
    const teamwork = await orchestrator.teamwork.resume(request.user, id, runId);
    return { teamwork, view: orchestrator.view(id) };
  });

  app.post('/api/sessions/:id/teamwork/:runId/stop', async request => {
    const { id, runId } = teamworkParam.parse(request.params);
    sessionFor(context, id, request.user.id);
    z.object({}).strict().parse(request.body ?? {});
    const teamwork = await orchestrator.teamwork.stop(request.user, id, runId);
    return { teamwork, view: orchestrator.view(id) };
  });
}
