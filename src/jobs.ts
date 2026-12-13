import type { Octokit } from "@octokit/core";

import { appClient, appName, check, Client, pages } from "./github";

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

export async function findInstallation(env: CloudflareBindings): Promise<number> {
  const app = appClient(env.APP_CLIENT_ID, env.APP_PRIVATE_KEY);
  const { data } = await app.request("GET /users/{username}/installation", {
    username: source.owner,
  });
  check(data.app_slug === appName, "Unexpected GitHub App");
  check(data.target_id === ownerId, "Unexpected installation owner");
  check(!data.suspended_at, "GitHub App installation suspended");
  return data.id;
}

export async function installation(
  env: CloudflareBindings,
  installationId: number,
  repositoryId?: number,
): Promise<Octokit> {
  const app = appClient(env.APP_CLIENT_ID, env.APP_PRIVATE_KEY);
  const scope =
    repositoryId === undefined
      ? { permissions: { metadata: "read" as const } }
      : { repository_ids: [sourceId, repositoryId] };
  const { data } = await app.request("POST /app/installations/{installation_id}/access_tokens", {
    installation_id: installationId,
    ...scope,
  });
  return new Client({ auth: data.token });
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

export async function dispatchAll(
  env: CloudflareBindings,
  job: BulkJob & { installationId: number },
): Promise<number> {
  check(job.repositoryId === controller.id, "Invalid controller");
  const github = await installation(env, job.installationId);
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
      repositoryId: Number(repo.id),
      nodeId: repo.node_id,
      delaySeconds: job.mode === "weekly" ? (count + index) * 10 : 0,
    }));
    await submit(env.SYNC, jobs);
    count += jobs.length;
  }
  return count;
}
