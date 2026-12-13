import { isDeepStrictEqual } from "node:util";

import type { Octokit } from "@octokit/core";

import { check, list, Pending } from "../github";
import { source } from "../jobs";
import type { Context } from "./repository";

const rulesets = "/repos/{owner}/{repo}/rulesets";

// Keep only writable fields, sorting unordered lists for comparison.
async function read(github: Octokit, repo: typeof source, ruleset_id: number) {
  const { data } = await github.request(`GET ${rulesets}/{ruleset_id}`, {
    ...repo,
    ruleset_id,
    includes_parents: false,
  });
  const { name, target, enforcement, conditions, rules, bypass_actors } = data;
  check(
    target && target !== "repository" && data.source_type === "Repository",
    "Unsupported ruleset target",
  );
  check(rules && bypass_actors, "Incomplete ruleset or missing bypass actors");
  return {
    name,
    target,
    enforcement,
    conditions: conditions ?? undefined,
    rules: rules.toSorted((a, b) => a.type.localeCompare(b.type)),
    bypass_actors: bypass_actors.toSorted(
      (a, b) => a.actor_type.localeCompare(b.actor_type) || (a.actor_id ?? 0) - (b.actor_id ?? 0),
    ),
  };
}

export async function syncRulesets({
  github,
  job,
  repository,
  target,
}: Context): Promise<string[]> {
  const ownRules = async (repo: typeof source) => {
    const sets = await list(async (page) => {
      const { data } = await github.request(`GET ${rulesets}`, {
        ...repo,
        ...page,
        includes_parents: false,
      });
      return data;
    });
    return sets.filter((rule) => rule.source_type === "Repository");
  };
  const templates = await ownRules(source);
  if (!templates.length) return [];
  const current = await ownRules(target);
  const changes: string[] = [];
  for (const rule of templates) {
    const desired = await read(github, source, rule.id);
    const matches = current.filter(
      (item) => item.name === desired.name && item.target === desired.target,
    );
    check(matches.length <= 1, "Ambiguous target ruleset");
    const existing = matches[0];
    if (existing && isDeepStrictEqual(desired, await read(github, target, existing.id))) continue;

    changes.push(`${existing ? "update" : "create"} ${desired.target} ruleset ${desired.name}`);
    if (job.dryRun) continue;
    check(
      !existing || job.mode === "reconcile",
      "Initialization cannot overwrite an existing ruleset",
    );
    if (
      !repository.defaultBranchRef &&
      desired.target === "branch" &&
      desired.enforcement === "active" &&
      desired.rules.some((item) => item.type === "creation")
    )
      throw new Pending("Waiting for the first push");

    const params = { ...target, ...desired };
    const { data } = existing
      ? await github.request(`PUT ${rulesets}/{ruleset_id}`, { ...params, ruleset_id: existing.id })
      : await github.request(`POST ${rulesets}`, params);
    if (!isDeepStrictEqual(desired, await read(github, target, data.id)))
      throw new Pending("Ruleset differs after update");
  }
  return changes;
}
