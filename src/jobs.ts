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

export type Job = {
  installationId: number;
  repositoryId: number;
  nodeId: string;
  delivery: string;
  mode: "init" | "manual" | "all";
  dryRun: boolean;
};

export async function installation(env: CloudflareBindings, job: Job): Promise<Octokit> {
  const app = appClient(env.APP_CLIENT_ID, env.APP_PRIVATE_KEY);
  const scope =
    job.mode === "all"
      ? { permissions: { metadata: "read" as const } }
      : { repository_ids: [sourceId, job.repositoryId] };
  const { data } = await app.request("POST /app/installations/{installation_id}/access_tokens", {
    installation_id: job.installationId,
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

export async function dispatchAll(env: CloudflareBindings, job: Job): Promise<number> {
  check(job.repositoryId === controller.id, "Invalid controller");
  const github = await installation(env, job);
  const repositories = pages(async (page) => {
    const { data } = await github.request("GET /installation/repositories", page);
    return { items: data.repositories, total: data.total_count };
  });

  // One GitHub page fits in one Workflow batch.
  let count = 0;
  for await (const batch of repositories) {
    const jobs = batch.filter(eligible).map((repo): Job => ({
      ...job,
      mode: "manual",
      repositoryId: Number(repo.id),
      nodeId: repo.node_id,
    }));
    await submit(env.SYNC, jobs);
    count += jobs.length;
  }
  return count;
}
