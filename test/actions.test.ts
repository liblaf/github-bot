import { expect, test } from "bun:test";
import { rejects } from "node:assert/strict";

import { Pending } from "../src/github";
import { syncActions, syncPages } from "../src/sync/actions";
import { context } from "./fixture";

const target = "/repos/liblaf/demo";
const policy = target + "/actions/permissions";

function fixture(
  isPrivate: boolean,
  respond: (path: string, method: string, body: unknown) => Response,
) {
  const fetch = async (url: string, init: { method: string; body?: string }) =>
    respond(new URL(url).pathname, init.method, init.body && JSON.parse(init.body));
  const ctx = context(fetch);
  ctx.repository.isPrivate = isPrivate;
  return ctx;
}

test("private repos disable Actions without touching workflow permissions", async () => {
  let enabled = true;
  const writes: unknown[] = [];
  const ctx = fixture(true, (path, method, body) => {
    expect(path).toBe(policy);
    if (method === "GET") return Response.json({ enabled });
    expect(method).toBe("PUT");
    writes.push(body);
    enabled = false;
    return new Response(null, { status: 204 });
  });
  ctx.job.dryRun = true;
  expect(await syncActions(ctx)).toEqual(["enabled=false"]);
  expect(writes).toEqual([]);
  ctx.job.dryRun = false;
  expect(await syncActions(ctx)).toEqual(["enabled=false"]);
  expect(await syncActions(ctx)).toEqual([]);
  expect(writes).toEqual([{ enabled: false }]);
});

test("an unconfirmed Actions disable is retried", async () => {
  const ctx = fixture(true, () => Response.json({ enabled: true }));
  await rejects(syncActions(ctx), Pending);
});

test("public repos copy the PR permission and preserve default token permissions", async () => {
  let approval = false;
  const ctx = fixture(false, (path, method, body) => {
    if (path === "/repos/liblaf/.github/actions/permissions/workflow") {
      expect(method).toBe("GET");
      return Response.json({
        can_approve_pull_request_reviews: true,
        default_workflow_permissions: "read",
      });
    }
    expect(path).toBe(policy + "/workflow");
    if (method === "PUT") {
      expect(body).toEqual({ can_approve_pull_request_reviews: true });
      approval = true;
      return new Response(null, { status: 204 });
    }
    return Response.json({
      can_approve_pull_request_reviews: approval,
      default_workflow_permissions: "write",
    });
  });
  expect(await syncActions(ctx)).toEqual(["can_approve_pull_request_reviews=true"]);
  expect(await syncActions(ctx)).toEqual([]);
});

test("private repos can create or update the Pages source without enabling Actions", async () => {
  for (const existing of [false, true]) {
    let configured = false;
    const ctx = fixture(true, (path, method, body) => {
      if (path === "/repos/liblaf/.github/pages") return Response.json({ build_type: "workflow" });
      expect(path).toBe(target + "/pages");
      if (method === "GET") {
        if (!existing && !configured) return Response.json({}, { status: 404 });
        return Response.json({ build_type: configured ? "workflow" : "legacy" });
      }
      expect(method).toBe(existing ? "PUT" : "POST");
      expect(body).toEqual({ build_type: "workflow" });
      configured = true;
      return new Response(null, { status: existing ? 204 : 201 });
    });
    ctx.job.dryRun = true;
    const plan = await syncPages(ctx);
    expect(configured).toBe(false);
    ctx.job.dryRun = false;
    expect(await syncPages(ctx)).toEqual(plan);
    expect(configured).toBe(true);
    expect(await syncPages(ctx)).toEqual([]);
  }
});
