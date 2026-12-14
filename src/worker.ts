import { verify } from "@octokit/webhooks-methods";

import { controller, eligible, ownerId, sourceId, submit } from "./jobs";
import type { Job, Repository } from "./jobs";

type Payload = {
  action: string;
  repository?: Repository & { id: number; created_at: string };
  installation?: { id: number };
  sender?: { id: number };
  client_payload?: { dry_run?: boolean } | null;
};

async function receive(
  request: Request,
  { WEBHOOK_SECRET, SYNC }: CloudflareBindings,
): Promise<number> {
  if (request.method !== "POST" || new URL(request.url).pathname !== "/api/github/webhooks")
    return 404;
  if (!WEBHOOK_SECRET || WEBHOOK_SECRET === "***") return 503;

  const { headers } = request;
  const signature = headers.get("X-Hub-Signature-256");
  if (!signature || !/^sha256=[a-f0-9]{64}$/.test(signature)) return 401;
  const body = await request.text();
  if (!body || !(await verify(WEBHOOK_SECRET, body, signature))) return 401;

  const event = headers.get("X-GitHub-Event");
  if (event !== "repository" && event !== "repository_dispatch") return 204;
  const delivery = headers.get("X-GitHub-Delivery");
  if (!delivery || !/^[a-z0-9-]{1,64}$/i.test(delivery)) return 400;

  let payload: Payload | null;
  try {
    payload = JSON.parse(body);
  } catch {
    return 400;
  }
  if (!payload) return 400;
  const repo = payload.repository;
  if (!repo || !Number.isSafeInteger(repo.id) || typeof repo.node_id !== "string" || !repo.node_id)
    return 400;
  const installationId = payload.installation?.id;
  if (!installationId || !Number.isSafeInteger(installationId) || installationId < 1) return 400;
  if (repo.owner?.id !== ownerId) return 403;

  let mode: Job["mode"];
  let dryRun = false;
  if (event === "repository") {
    if (payload.action !== "created" || repo.id === sourceId) return 204;
    // Ignore stale creation events that can outlive Cloudflare's deduplication window.
    const age = Date.now() - Date.parse(repo.created_at);
    if (!Number.isFinite(age) || age > 86_400_000) return 204;
    mode = "init";
  } else {
    if (payload.action !== "reconcile" && payload.action !== "reconcile-all") return 204;
    if (payload.sender?.id !== ownerId) return 403;
    mode = payload.action === "reconcile-all" ? "all" : "reconcile";
    if (mode === "all" && (repo.id !== controller.id || repo.name !== controller.name)) return 403;
    const flag = payload.client_payload?.dry_run;
    if (flag !== undefined && typeof flag !== "boolean") return 400;
    dryRun = flag !== false;
  }

  if (mode !== "all" && !eligible(repo)) return 204;
  await submit(SYNC, [
    { installationId, repositoryId: repo.id, nodeId: repo.node_id, delivery, mode, dryRun },
  ]);
  return 202;
}

export default {
  scheduled({ scheduledTime }: ScheduledController, { SYNC }: CloudflareBindings): Promise<void> {
    const date = new Date(scheduledTime).toISOString().slice(0, 10);
    return submit(SYNC, [
      { mode: "weekly", delivery: `weekly-${date}`, repositoryId: controller.id, dryRun: false },
    ]);
  },

  async fetch(request: Request, env: CloudflareBindings): Promise<Response> {
    try {
      return new Response(null, { status: await receive(request, env) });
    } catch {
      return new Response("Webhook processing failed", { status: 500 });
    }
  },
} satisfies ExportedHandler<CloudflareBindings>;
