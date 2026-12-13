import type { Octokit } from "@octokit/core";

import { check, Pending } from "../github";
import { eligible, ownerId, source, sourceId } from "../jobs";
import type { Repository, RepositoryJob } from "../jobs";

// Read every switch with GraphQL. Only pull request settings need a REST write key.
const fields = [
  ["hasWikiEnabled"],
  ["hasSponsorshipsEnabled"],
  ["hasDiscussionsEnabled"],
  ["mergeCommitAllowed", "allow_merge_commit"],
  ["squashMergeAllowed", "allow_squash_merge"],
  ["rebaseMergeAllowed", "allow_rebase_merge"],
  ["allowUpdateBranch", "allow_update_branch"],
  ["autoMergeAllowed", "allow_auto_merge"],
  ["deleteBranchOnMerge", "delete_branch_on_merge"],
] as const;

type Settings = Repository &
  Record<(typeof fields)[number][0], boolean> & {
    isPrivate: boolean;
    owner: { login: string; id: number };
    defaultBranchRef: { name: string } | null;
  };

export type Context = {
  github: Octokit;
  job: RepositoryJob;
  template: Settings;
  repository: Settings;
  target: typeof source;
};

// Match the REST and webhook field names so every entry point uses the same eligibility check.
const query = `
  query Settings($id: ID!, $owner: String!, $repo: String!) {
    template: repository(owner: $owner, name: $repo) { ...Settings }
    repository: node(id: $id) { ...Settings }
  }
  fragment Settings on Repository {
    id: databaseId
    node_id: id
    name isPrivate
    archived: isArchived
    disabled: isDisabled
    fork: isFork
    owner { login ... on User { id: databaseId } }
    defaultBranchRef { name }
    ${fields.map(([field]) => field).join(" ")}
  }
`;

export async function loadRepository(github: Octokit, job: RepositoryJob): Promise<Context> {
  const { template, repository } = await github.graphql<{
    template: Settings | null;
    repository: Settings | null;
  }>(query, { id: job.nodeId, ...source });
  check(
    template?.id === sourceId && template.owner.id === ownerId,
    "Unexpected template repository",
  );
  check(
    repository?.id === job.repositoryId &&
      repository.owner.login === source.owner &&
      eligible(repository),
    "Target is no longer eligible",
  );
  return {
    github,
    job,
    template,
    repository,
    target: { owner: source.owner, repo: repository.name },
  };
}

export async function syncGeneral({
  github,
  template,
  repository,
  job,
  target,
}: Context): Promise<string[]> {
  const features: Record<string, boolean> = {};
  const pullRequests: Record<string, boolean> = {};
  for (const [field, rest] of fields) {
    const value = template[field];
    check(typeof value === "boolean" && typeof repository[field] === "boolean", `Missing ${field}`);
    if (value === repository[field]) continue;
    if (rest) pullRequests[rest] = value;
    else features[field] = value;
  }

  const changes = Object.entries({ ...features, ...pullRequests }).map(
    ([key, value]) => `${key}=${value}`,
  );
  if (job.dryRun || !changes.length) return changes;
  if (Object.keys(features).length) {
    await github.graphql(
      `mutation UpdateFeatures($input: UpdateRepositoryInput!) {
        updateRepository(input: $input) { repository { id } }
      }`,
      { input: { repositoryId: repository.node_id, ...features } },
    );
  }
  if (Object.keys(pullRequests).length)
    await github.request("PATCH /repos/{owner}/{repo}", { ...target, ...pullRequests });

  const updated = await loadRepository(github, job);
  if (fields.some(([field]) => updated.repository[field] !== template[field]))
    throw new Pending("General settings not yet applied");
  return changes;
}
