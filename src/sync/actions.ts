import { RequestError } from "@octokit/request-error";

import { check, Pending } from "../github";
import { source } from "../jobs";
import type { Context } from "./repository";

const permissions = "/repos/{owner}/{repo}/actions/permissions";

export async function syncActions({ github, target, job, repository }: Context): Promise<string[]> {
  if (repository.isPrivate) {
    const enabled = async () => (await github.request(`GET ${permissions}`, target)).data.enabled;
    if ((await enabled()) === false) return [];
    if (!job.dryRun) {
      await github.request(`PUT ${permissions}`, { ...target, enabled: false });
      if ((await enabled()) !== false) throw new Pending("GitHub Actions is still enabled");
    }
    return ["enabled=false"];
  }

  const read = async (repo: typeof source) =>
    (await github.request(`GET ${permissions}/workflow`, repo)).data;
  const desired = (await read(source)).can_approve_pull_request_reviews;
  check(typeof desired === "boolean", "Missing Actions permission");
  const before = await read(target);
  if (before.can_approve_pull_request_reviews === desired) return [];
  if (!job.dryRun) {
    await github.request(`PUT ${permissions}/workflow`, {
      ...target,
      can_approve_pull_request_reviews: desired,
    });
    const after = await read(target);
    if (
      after.can_approve_pull_request_reviews !== desired ||
      after.default_workflow_permissions !== before.default_workflow_permissions
    )
      throw new Pending("Actions permissions differ");
  }
  return [`can_approve_pull_request_reviews=${desired}`];
}

export async function syncPages({ github, target, job }: Context): Promise<string[]> {
  const read = async (repo: typeof source) =>
    (await github.request("GET /repos/{owner}/{repo}/pages", repo)).data.build_type;
  check((await read(source)) === "workflow", "Unexpected source Pages build type");

  let exists = true;
  try {
    if ((await read(target)) === "workflow") return [];
  } catch (error) {
    if (!(error instanceof RequestError) || error.status !== 404) throw error;
    exists = false;
  }
  if (!job.dryRun) {
    const config = { ...target, build_type: "workflow" as const };
    if (exists) await github.request("PUT /repos/{owner}/{repo}/pages", config);
    else await github.request("POST /repos/{owner}/{repo}/pages", config);
    if ((await read(target)) !== "workflow") throw new Pending("Pages not yet configured");
  }
  return [exists ? "update Pages to workflow" : "create Pages using workflow"];
}
