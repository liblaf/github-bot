import type { Octokit } from "@octokit/core";

import { appClient, appName, check, Client, list, pages } from "./github";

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
  const sourceById = id === sourceId;
  const sourceByName = repo.name === source.repo;
  return (
    Number(repo.owner?.id) === ownerId &&
    Number.isSafeInteger(id) &&
    id > 0 &&
    sourceById === sourceByName &&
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
  const { data: identity } = await app.request("GET /app");
  check(identity?.slug, "Missing GitHub App identity");
  check(identity.slug === appName, `Expected ${appName}, authenticated as ${identity.slug}`);
  const installs = await list(
    async (page) => (await app.request("GET /app/installations", page)).data,
  );
  const match = installs.find((item) => item.target_id === ownerId);
  check(match, `No installation of ${appName} found on ${source.owner}`);
  check(!match.suspended_at, "GitHub App installation suspended");
  return match.id;
}

export async function installation(
  env: CloudflareBindings,
  installationId: number,
  repositoryId?: number,
): Promise<Octokit> {
  const app = appClient(env.APP_CLIENT_ID, env.APP_PRIVATE_KEY);
  let scope;
  if (repositoryId === undefined) {
    scope = { permissions: { metadata: "read" } as const };
  } else if (repositoryId === sourceId) {
    scope = {
      repository_ids: [sourceId],
      permissions: { contents: "read", issues: "write" } as const,
    };
  } else {
    scope = { repository_ids: [sourceId, repositoryId] };
  }
  const { data } = await app.request("POST /app/installations/{installation_id}/access_tokens", {
    installation_id: installationId,
    ...scope,
  });
  return new Client({ auth: data.token });
}

export async function submit(binding: Workflow<Job>, jobs: Job[]): Promise<void> {
  if (!jobs.length) return;
  const instances = jobs.map((params) => {
    const { mode, delivery, repositoryId } = params;
    switch (mode) {
      case "init":
        return { id: `init-${repositoryId}`, params };
      case "reconcile":
        return { id: `${delivery}-${repositoryId}`, params };
      case "all":
      case "weekly":
        return { id: `bulk-${delivery}`, params };
    }
  });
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
