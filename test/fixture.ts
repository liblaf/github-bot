import { Client } from "../src/github";
import { ownerId, source, sourceId } from "../src/jobs";
import type { Context } from "../src/sync/repository";

export function context(
  fetch: (url: string, init: { method: string; body?: string }) => Promise<Response>,
): Context {
  const template = {
    node_id: "T",
    id: sourceId,
    name: source.repo,
    owner: { login: source.owner, id: ownerId },
    archived: false,
    disabled: false,
    fork: false,
    isPrivate: false,
    defaultBranchRef: { name: "main" },
    hasWikiEnabled: false,
    hasSponsorshipsEnabled: true,
    hasDiscussionsEnabled: false,
    mergeCommitAllowed: false,
    squashMergeAllowed: true,
    rebaseMergeAllowed: false,
    allowUpdateBranch: true,
    autoMergeAllowed: true,
    deleteBranchOnMerge: true,
  };
  const repository = { ...template, node_id: "R_42", id: 42, name: "demo" };
  return {
    github: new Client({ request: { fetch } }),
    job: {
      installationId: 17,
      repositoryId: repository.id,
      nodeId: repository.node_id,
      delivery: "abc-123",
      mode: "init",
      dryRun: false,
    },
    template,
    repository,
    target: { owner: source.owner, repo: repository.name },
  };
}
