import { expect, test } from "bun:test";
import { rejects } from "node:assert/strict";

import { loadRepository, syncGeneral } from "../src/sync/repository";
import { context } from "./fixture";

test("General applies just the differing GraphQL and REST switches and verifies all nine", async () => {
  const writes: unknown[] = [];
  const ctx = context(async (url, init) => {
    const body = JSON.parse(init.body!);
    if (init.method === "PATCH") {
      expect(new URL(url).pathname).toBe("/repos/liblaf/demo");
      writes.push(body);
      ctx.repository.rebaseMergeAllowed = body.allow_rebase_merge;
    } else if (body.query.includes("mutation")) {
      writes.push(body.variables.input);
      ctx.repository.hasSponsorshipsEnabled = body.variables.input.hasSponsorshipsEnabled;
    } else {
      return Response.json({ data: { template: ctx.template, repository: ctx.repository } });
    }
    return Response.json({ data: {} });
  });
  ctx.repository.hasSponsorshipsEnabled = false;
  ctx.repository.rebaseMergeAllowed = true;
  ctx.job.dryRun = true;
  const preview = await syncGeneral(ctx);
  expect(writes).toEqual([]);
  ctx.job.dryRun = false;
  expect(await syncGeneral(ctx)).toEqual(preview);
  expect(await syncGeneral(ctx)).toEqual([]);
  expect(writes).toEqual([
    { repositoryId: "R_42", hasSponsorshipsEnabled: true },
    { allow_rebase_merge: false },
  ]);
});

test("a renamed target is resolved by ID and a transferred or replaced repo is rejected", async () => {
  const ctx = context(async () =>
    Response.json({ data: { template: ctx.template, repository: ctx.repository } }),
  );
  ctx.repository.name = "renamed";
  expect((await loadRepository(ctx.github, ctx.job)).target.repo).toBe("renamed");
  ctx.repository.owner = { ...ctx.repository.owner, id: 1 };
  await rejects(loadRepository(ctx.github, ctx.job), /no longer eligible/);
  ctx.repository.owner = ctx.template.owner;
  ctx.template.id = 1;
  await rejects(loadRepository(ctx.github, ctx.job), /Unexpected template/);
});
