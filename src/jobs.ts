import type { Octokit } from "@octokit/core";

import { appClient, check, Client, pages } from "./github";

export const ownerId = 30631553;
export const source = { owner: "liblaf", repo: ".github" };
export const sourceId = 760281660;
export const controller = { id: 1030949161, name: "github-bot" };

export type Repository = {
  id: number | bigint;
  node_id: string;
  name: string;
  owner?: { id: number | bigint };
  archived: boolean;
  fork: boolean;
  disabled?: boolean;
};

export function eligible(repo: Repository): boolean {
  const id = Number(repo.id);
  return (
    Number(repo.owner?.id) === ownerId &&
    Number.isSafeInteger(id) &&
    id > 0 &&
    id !== sourceId &&
    id !== controller.id &&
    repo.name !== source.repo &&
    repo.name !== controller.name &&
    repo.archived === false &&
    repo.fork === false &&
    !repo.disabled
  );
}

type JobBase = {
  repositoryId: number;
  delivery: string;
  dryRun: boolean;
};

export type RepositoryJob = JobBase & {
  mode: "init" | "reconcile";
  installationId: number;
  nodeId: string;
  delaySeconds?: number;
};

type BulkJob = JobBase & ({ mode: "all"; installationId: number } | { mode: "weekly" });
export type Job = RepositoryJob | BulkJob;

export async function installation(
  env: CloudflareBindings,
  job: Job,
): Promise<{ github: Octokit; installationId: number }> {
  const app = appClient(env.APP_CLIENT_ID, env.APP_PRIVATE_KEY);
  let installationId: number;
  if (job.mode === "weekly") {
    // Cron events have no signed webhook payload.
    const { data } = await app.request("GET /repos/{owner}/{repo}/installation", source);
    check(data.target_id === ownerId, "Unexpected installation owner");
    installationId = data.id;
  } else {
    installationId = job.installationId;
  }
  const scope =
    job.mode === "all" || job.mode === "weekly"
      ? { permissions: { metadata: "read" as const } }
      : { repository_ids: [sourceId, job.repositoryId] };
  const { data } = await app.request("POST /app/installations/{installation_id}/access_tokens", {
    installation_id: installationId,
    ...scope,
  });
  return { github: new Client({ auth: data.token }), installationId };
}

export async function submit(binding: Workflow<Job>, jobs: Job[]): Promise<void> {
  if (!jobs.length) return;
  const instances = jobs.map((params) => ({
    id:
      params.mode === "init"
        ? `init-${params.repositoryId}`
        : `${params.delivery}-${params.repositoryId}`,
    params,
  }));
  const { errors } = await binding.createBatch({ instances });
  // GitHub redelivery and partial batch retries reuse existing instance IDs.
  if (errors.some((error) => error.code !== 10405)) throw new Error("Workflow submission failed");
}

export async function dispatchAll(env: CloudflareBindings, job: BulkJob): Promise<number> {
  check(job.repositoryId === controller.id, "Invalid controller");
  const { github, installationId } = await installation(env, job);
  const repositories = pages(async (page) => {
    const { data } = await github.request("GET /installation/repositories", page);
    return { items: data.repositories, total: data.total_count };
  });

  // One GitHub page fits in one Workflow batch.
  let count = 0;
  for await (const batch of repositories) {
    const jobs = batch.filter(eligible).map((repo, index): RepositoryJob => ({
      ...job,
      mode: "reconcile",
      installationId,
      repositoryId: Number(repo.id),
      nodeId: repo.node_id,
      delaySeconds: job.mode === "weekly" ? (count + index) * 10 : 0,
    }));
    await submit(env.SYNC, jobs);
    count += jobs.length;
  }
  return count;
}
