import { expect, mock, test } from "bun:test";
import { createHmac } from "node:crypto";

import type { WorkflowStep } from "cloudflare:workers";

import { controller, ownerId, source, sourceId } from "../src/jobs";
import type { Job } from "../src/jobs";
import app from "../src/worker";

const repo = {
  id: 42,
  node_id: "R_42",
  name: "demo",
  owner: { id: ownerId },
  fork: false,
  archived: false,
  created_at: new Date().toISOString(),
};
const payload = { installation: { id: 17 }, sender: { id: ownerId }, repository: repo };

function workerEnv(code?: number) {
  const instances: WorkflowInstanceCreateOptions<Job>[] = [];
  const env = {
    WEBHOOK_SECRET: "test-secret",
    SYNC: {
      createBatch(batch: { instances: WorkflowInstanceCreateOptions<Job>[] }) {
        instances.push(...batch.instances);
        return { errors: code ? [{ code }] : [] };
      },
    },
  };
  return { instances, env: env as unknown as CloudflareBindings };
}

async function send(event: string, fields: object, code?: number, tamper = false) {
  const { instances, env } = workerEnv(code);
  const body = JSON.stringify({ ...payload, ...fields });
  const signature = createHmac("sha256", "test-secret").update(body).digest("hex");
  const request = new Request("https://worker.test/api/github/webhooks", {
    method: "POST",
    body: tamper ? body + " " : body,
    headers: {
      "X-Hub-Signature-256": `sha256=${signature}`,
      "X-GitHub-Event": event,
      "X-GitHub-Delivery": "abc-123",
    },
  });
  const response = await app.fetch(request, env);
  return { status: response.status, instances };
}

test("weekly sync applies changes once per scheduled UTC date", async () => {
  const { instances, env } = workerEnv();
  const tick = { scheduledTime: Date.UTC(2026, 11, 20), cron: "0 0 * * SUN", noRetry() {} };
  await app.scheduled(tick, env);
  await app.scheduled(tick, env);
  await app.scheduled({ ...tick, scheduledTime: Date.UTC(2026, 11, 27) }, env);
  expect(instances[0]).toEqual({
    id: "bulk-weekly-2026-12-20",
    params: {
      mode: "weekly",
      delivery: "weekly-2026-12-20",
      repositoryId: controller.id,
      dryRun: false,
    },
  });
  expect(instances[1]).toEqual(instances[0]);
  expect(instances[2]?.id).toBe("bulk-weekly-2026-12-27");
});

test("accepts a new repo only after durable submission, including redelivery", async () => {
  const created = { action: "created" };
  const accepted = await send("repository", created);
  expect(accepted.status).toBe(202);
  expect(accepted.instances).toEqual([
    {
      id: "init-42",
      params: {
        installationId: 17,
        mode: "init",
        dryRun: false,
        repositoryId: 42,
        nodeId: "R_42",
        delivery: "abc-123",
      },
    },
  ]);
  expect((await send("repository", created, 10405)).status).toBe(202);
  expect((await send("repository", created, 10002)).status).toBe(500);
  expect((await send("repository", created, undefined, true)).status).toBe(401);
  expect(
    (await send("repository", { ...created, repository: { ...repo, owner: { id: 99 } } })).status,
  ).toBe(403);
});

test("uses the signed installation ID and rejects invalid or missing IDs", async () => {
  const call = (installation: unknown) => send("repository", { action: "created", installation });
  expect((await call({ id: 99 })).instances[0]?.params).toMatchObject({ installationId: 99 });
  for (const value of [undefined, { id: 0 }, { id: -1 }, { id: "17" }, { id: 1.5 }]) {
    expect(await call(value)).toEqual({ status: 400, instances: [] });
  }
});

test("skips the source, stale events, archived, forked and disabled repositories", async () => {
  for (const overrides of [
    { id: sourceId, name: source.repo },
    { id: sourceId },
    { name: source.repo },
    { created_at: "2020-01-01" },
    { archived: true },
    { fork: true },
    { disabled: true },
  ]) {
    const result = await send("repository", {
      action: "created",
      repository: { ...repo, ...overrides },
    });
    expect(result).toEqual({ status: 204, instances: [] });
  }
});

test("reconcile accepts the source only when both its ID and name match", async () => {
  const repository = { ...repo, id: sourceId, name: source.repo, node_id: "S" };
  const call = (target: typeof repo) =>
    send("repository_dispatch", { action: "reconcile", repository: target });
  const { instances } = await call(repository);
  expect(instances[0]).toMatchObject({
    id: `abc-123-${sourceId}`,
    params: { mode: "reconcile", repositoryId: sourceId, nodeId: "S", dryRun: true },
  });
  for (const target of [
    { ...repository, name: "renamed" },
    { ...repository, id: 123 },
    { ...repository, archived: true },
  ]) {
    expect(await call(target)).toEqual({ status: 204, instances: [] });
  }
});

test("the source workflow runs only the labels step", async () => {
  await mock.module("cloudflare:workers", () => ({ WorkflowEntrypoint: class {} }));
  await mock.module("cloudflare:workflows", () => ({ NonRetryableError: Error }));
  const { SettingsWorkflow } = await import("../src/index");
  const workflow = new SettingsWorkflow({} as ExecutionContext, workerEnv().env);
  const { instances } = await send("repository_dispatch", {
    action: "reconcile",
    repository: { ...repo, id: sourceId, name: source.repo, node_id: "S" },
    client_payload: { dry_run: false },
  });
  const run = await workflow.run(
    {
      payload: instances[0]!.params!,
      instanceId: instances[0]!.id!,
      workflowName: "github-bot",
      timestamp: new Date(),
    },
    { do: async () => [] } as unknown as WorkflowStep,
  );
  expect(run).toEqual({ repositoryId: sourceId, dryRun: false, results: { labels: [] } });
});

test("dispatch is owner-only, takes its target from GitHub and defaults to dry-run", async () => {
  const call = (fields: object) => send("repository_dispatch", { action: "reconcile", ...fields });
  const dry = await call({
    client_payload: { repositoryId: 123, installationId: 999, dest: "liblaf/other" },
  });
  expect(dry.instances[0]).toEqual({
    id: "abc-123-42",
    params: {
      installationId: 17,
      repositoryId: 42,
      nodeId: "R_42",
      mode: "reconcile",
      dryRun: true,
      delivery: "abc-123",
    },
  });
  expect((await call({ client_payload: { dry_run: false } })).instances[0]?.params?.dryRun).toBe(
    false,
  );
  expect((await call({ client_payload: { dry_run: "false" } })).status).toBe(400);
  expect((await call({ sender: { id: 99 } })).status).toBe(403);
  expect((await call({ action: "reconcile-all" })).status).toBe(403);
});

test("the controller can sync itself under a different ID from the bulk job", async () => {
  const repository = { ...repo, ...controller };
  const single = await send("repository_dispatch", { action: "reconcile", repository });
  const all = await send("repository_dispatch", { action: "reconcile-all", repository });
  expect(single.instances[0]).toMatchObject({
    id: `abc-123-${controller.id}`,
    params: { mode: "reconcile", repositoryId: controller.id, dryRun: true },
  });
  expect(all.instances[0]).toMatchObject({
    id: "bulk-abc-123",
    params: { mode: "all", installationId: 17, repositoryId: controller.id, dryRun: true },
  });
});
