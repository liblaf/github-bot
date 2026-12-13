import { expect, test } from "bun:test";
import { rejects } from "node:assert/strict";

import { Pending, Problem } from "../src/github";
import { syncRulesets } from "../src/sync/rulesets";
import { context } from "./fixture";

const bypass = [{ actor_type: "RepositoryRole", actor_id: 5, bypass_mode: "always" }];
const review = {
  type: "pull_request",
  parameters: {
    required_approving_review_count: 0,
    require_last_push_approval: true,
    require_code_owner_review: false,
  },
};

function fixture() {
  const source = {
    id: 1,
    name: "main",
    source_type: "Repository",
    target: "branch",
    enforcement: "active",
    conditions: { ref_name: { include: ["~DEFAULT_BRANCH"], exclude: [] } },
    bypass_actors: bypass as typeof bypass | undefined,
    rules: [review, { type: "creation" }],
  };
  const writes: object[] = [];
  const fetch = async (url: string, init: { method: string; body?: string }) => {
    const { pathname } = new URL(url);
    if (pathname.includes("/.github/"))
      return Response.json(pathname.endsWith("/1") ? source : [source]);
    if (init.method === "POST") writes.push(JSON.parse(init.body!));
    const created = { ...writes[0], id: 99, source_type: "Repository" };
    if (init.method === "POST" || pathname.endsWith("/99")) return Response.json(created);
    return Response.json(writes.length ? [created] : []);
  };
  const ctx = context(fetch);
  ctx.repository.defaultBranchRef = null;
  return { ctx, writes, source };
}

test("rulesets wait for first push, retain bypass, zeroes and false, then converge", async () => {
  const { ctx, writes } = fixture();
  await rejects(syncRulesets(ctx), Pending);
  expect(writes).toEqual([]);
  ctx.repository.defaultBranchRef = { name: "main" };
  expect(await syncRulesets(ctx)).toEqual(["create branch ruleset main"]);
  expect(await syncRulesets(ctx)).toEqual([]);
  expect(writes).toHaveLength(1);
  expect(writes[0]).toMatchObject({ bypass_actors: bypass, rules: [{ type: "creation" }, review] });
  expect(writes[0]).not.toHaveProperty("id");
});

test("missing bypass permissions cannot silently become an empty bypass list", async () => {
  const { ctx, writes, source } = fixture();
  source.bypass_actors = undefined;
  await rejects(syncRulesets(ctx), Problem);
  expect(writes).toEqual([]);
});
