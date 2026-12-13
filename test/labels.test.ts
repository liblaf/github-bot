import { expect, test } from "bun:test";

import { labelChanges, parseLabels } from "../src/sync/labels";

test("aliases rename in place, retaining extra labels and rejecting ambiguous matches", () => {
  const desired = parseLabels('- {name: bug, color: "#d73a4a", aliases: [fix, defect]}');
  const label = { name: "fix", node_id: "L", color: "abcd00" };
  expect(labelChanges(desired, [label, { ...label, name: "other" }])).toEqual([
    { name: "bug", description: "", color: "d73a4a", id: "L", previous: "fix" },
  ]);
  expect(() => labelChanges(desired, [label, { ...label, name: "defect" }])).toThrow(
    "Multiple aliases",
  );
  expect(labelChanges(desired, [{ ...label, name: "bug", color: "D73A4A" }])).toEqual([]);
});

test("a missing color identifies the offending label before any writes", () => {
  expect(() => parseLabels("- name: autorelease\n  color:")).toThrow(/color.*autorelease/);
});
