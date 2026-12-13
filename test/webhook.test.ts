import { expect, test } from "bun:test";
import { createHmac } from "node:crypto";

import { controller, ownerId, sourceId } from "../src/jobs";
import type { Job } from "../src/jobs";
import app from "../src/webhook";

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

async function send(event: string, fields: object, code?: number, tamper = false) {
  const instances: WorkflowInstanceCreateOptions<Job>[] = [];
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
  const env = {
    WEBHOOK_SECRET: "test-secret",
    SYNC: {
      createBatch(batch: { instances: WorkflowInstanceCreateOptions<Job>[] }) {
        instances.push(...batch.instances);
        return { errors: code ? [{ code }] : [] };
      },
    },
  };
  const response = await app.fetch(request, env as unknown as CloudflareBindings);
  return { status: response.status, instances };
}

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
  expect((await call({ id: 99 })).instances[0]?.params?.installationId).toBe(99);
  for (const value of [undefined, { id: 0 }, { id: -1 }, { id: "17" }, { id: 1.5 }]) {
    expect(await call(value)).toEqual({ status: 400, instances: [] });
  }
});

test("never initializes the source, controller, stale, archived or forked repos", async () => {
  for (const overrides of [
    { id: sourceId },
    { id: controller.id },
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
      mode: "manual",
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
  const all = await call({
    action: "reconcile-all",
    repository: { ...repo, id: controller.id, name: "github-bot" },
  });
  expect(all.instances[0]?.params?.mode).toBe("all");
  expect(all.instances[0]?.params?.installationId).toBe(17);
});
