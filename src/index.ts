import { RequestError } from "@octokit/request-error";
import { WorkflowEntrypoint } from "cloudflare:workers";
import type { WorkflowEvent, WorkflowStep } from "cloudflare:workers";
import { NonRetryableError } from "cloudflare:workflows";

import { Pending, Problem } from "./github";
import { dispatchAll, findInstallation, installation, sourceId } from "./jobs";
import type { Job } from "./jobs";
import { syncActions, syncPages } from "./sync/actions";
import { syncEnvironments } from "./sync/environments";
import { syncLabels } from "./sync/labels";
import { loadRepository, syncGeneral } from "./sync/repository";
import type { Context } from "./sync/repository";
import { syncRulesets } from "./sync/rulesets";

export { default } from "./worker";

const retries = { limit: 3, delay: "10 seconds", backoff: "exponential" } as const;
// An empty repository needs time for the first push before we restrict branch creation.
const branchRetries = { ...retries, limit: 10, delay: "1 minute" } as const;

// Never persist request bodies, authorization headers or raw GitHub errors.
async function guarded<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    if (error instanceof Problem) throw new NonRetryableError(error.message);
    if (error instanceof Pending) throw new Error(error.message);
    if (error instanceof RequestError) {
      const id = error.response?.headers["x-github-request-id"];
      const message = `GitHub ${error.request.method} HTTP ${error.status}${id ? ` (${id})` : ""}`;
      if ([400, 401, 404, 422].includes(error.status)) throw new NonRetryableError(message);
      throw new Error(message);
    }
    throw new Error("Unexpected sync failure");
  }
}

type SyncResult = {
  repositoryId: number;
  dryRun: boolean;
  results: Record<string, string[]>;
};

export class SettingsWorkflow extends WorkflowEntrypoint<CloudflareBindings, Job> {
  override async run(
    { payload: job }: WorkflowEvent<Job>,
    step: WorkflowStep,
  ): Promise<number | SyncResult> {
    if (job.mode === "all" || job.mode === "weekly") {
      const installationId =
        job.mode === "weekly"
          ? await step.do("find installation", { retries }, () =>
              guarded(() => findInstallation(this.env)),
            )
          : job.installationId;
      return step.do("dispatch", { retries }, () =>
        guarded(() => dispatchAll(this.env, { ...job, installationId })),
      );
    }

    if (job.delaySeconds) await step.sleep("stagger sync", `${job.delaySeconds} seconds`);

    const sections = {
      actions: syncActions,
      general: syncGeneral,
      labels: syncLabels,
      environments: (ctx: Context) =>
        syncEnvironments(ctx, {
          settingsClientId: this.env.APP_CLIENT_ID,
          // The template can select only these bindings, never the settings App's key.
          secrets: { "bot/APP_PRIVATE_KEY": this.env.BOT_APP_PRIVATE_KEY },
        }),
      pages: syncPages,
      rulesets: syncRulesets,
    };

    const results: Record<string, string[]> = {};
    const failed: string[] = [];
    let ctx: Context | undefined;
    for (const [name, sync] of Object.entries(sections)) {
      if (job.repositoryId === sourceId && name !== "labels") continue;
      const policy = name === "rulesets" ? branchRetries : retries;
      try {
        results[name] = await step.do(name, { retries: policy }, ({ attempt }) =>
          guarded(async () => {
            // Reuse the scoped token in memory only. Recheck eligibility on retry or replay.
            if (!ctx || attempt > 1) {
              const github = await installation(this.env, job.installationId, job.repositoryId);
              ctx = await loadRepository(github, job);
            }
            return sync(ctx);
          }),
        );
      } catch (error) {
        ctx = undefined;
        failed.push(error instanceof Error ? `${name} (${error.message})` : name);
      }
    }
    if (failed.length) throw new Error(`Failed steps: ${failed.join(", ")}`);
    return { repositoryId: job.repositoryId, dryRun: job.dryRun, results };
  }
}
