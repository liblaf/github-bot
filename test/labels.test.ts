import { expect, test } from "bun:test";

import { labelChanges, parseLabels, syncLabels } from "../src/sync/labels";
import { context } from "./fixture";

const unused = { issues: { totalCount: 0 }, pullRequests: { totalCount: 0 } };

test("aliases rename in place, and ambiguous matches stop the sync", () => {
  const desired = parseLabels('- {name: bug, color: "#d73a4a", aliases: [fix, defect]}');
  const label = { name: "fix", id: "L", color: "abcd00", ...unused };
  expect(labelChanges(desired, [label])).toEqual([
    { name: "bug", description: "", color: "d73a4a", id: "L", previous: "fix" },
  ]);
  expect(() => labelChanges(desired, [label, { ...label, name: "defect" }])).toThrow(
    "Multiple aliases",
  );
  expect(labelChanges(desired, [{ ...label, name: "bug", color: "D73A4A" }])).toEqual([]);
});

test("only unused extras are deleted, after reading all pages and all issue and PR states", async () => {
  const extra = { id: "EXTRA", name: "obsolete", color: "ffffff", ...unused };
  const keep = [
    { ...extra, id: "I", name: "issue", issues: { totalCount: 1 } },
    { ...extra, id: "P", name: "pr", pullRequests: { totalCount: 1 } },
  ];
  const bug = { ...extra, id: "B", name: "bug" };
  const writes: object[] = [];
  const ctx = context(async (url, init) => {
    if (url.endsWith("labels.yaml")) {
      const content = btoa('- {name: bug, color: "ffffff", aliases: [obsolete]}');
      return Response.json({ type: "file", encoding: "base64", content });
    }
    const { query, variables } = JSON.parse(init.body!);
    if (query.includes("mutation")) {
      expect(query).toContain("deleteLabel");
      writes.push(variables);
      return Response.json({ data: {} });
    }
    expect(query).toContain("issues(first: 1, states: [OPEN, CLOSED])");
    expect(query).toContain("pullRequests(first: 1, states: [OPEN, CLOSED, MERGED])");
    const last = variables.cursor === "next";
    const nodes = last ? [bug] : writes.length ? keep : [...keep, extra];
    const pageInfo = { hasNextPage: !last, endCursor: last ? null : "next" };
    return Response.json({ data: { node: { labels: { nodes, pageInfo } } } });
  });
  ctx.job.dryRun = true;
  expect(await syncLabels(ctx)).toEqual(["delete obsolete"]);
  expect(writes).toEqual([]);
  ctx.job.dryRun = false;
  expect(await syncLabels(ctx)).toEqual(["delete obsolete"]);
  expect(await syncLabels(ctx)).toEqual([]);
  expect(writes).toEqual([{ label0: { id: "EXTRA" } }]);
});

test("a missing color identifies the offending label before any writes", () => {
  expect(() => parseLabels("- name: autorelease\n  color:")).toThrow(/color.*autorelease/);
});
