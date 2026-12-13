import { createPrivateKey } from "node:crypto";

import { createAppAuth } from "@octokit/auth-app";
import { Octokit } from "@octokit/core";

export const appName = "liblaf-settings";

// Cloudflare handles retries. Octokit errors can contain headers and request bodies.
export const Client = Octokit.defaults({
  userAgent: appName,
  request: { redirect: "error" },
  log: { debug() {}, info() {}, warn() {}, error() {} },
});

export function appClient(clientId: string, privateKey: string): Octokit {
  const pem = createPrivateKey(privateKey.replaceAll("\\n", "\n"))
    .export({ type: "pkcs8", format: "pem" })
    .toString();
  return new Client({ authStrategy: createAppAuth, auth: { appId: clientId, privateKey: pem } });
}

// Only these two error types carry messages safe to store in a Workflow.
export class Problem extends Error {}
export class Pending extends Error {}

export function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Problem(message);
}

type Counted<T> = { items: readonly T[] | undefined; total: number | undefined };
type ReadPage<T> = (params: {
  page: number;
  per_page: number;
}) => Promise<readonly T[] | Counted<T>>;

// Read pages directly. Treating a 409 as an empty page could overwrite a secret.
export async function* pages<T>(read: ReadPage<T>) {
  const per_page = 100;
  let seen = 0;
  for (let page = 1; ; page++) {
    const result = await read({ page, per_page });
    if (!("items" in result)) {
      yield result;
      if (result.length < per_page) return;
      continue;
    }

    const { items, total } = result;
    check(items && total !== undefined, "Missing GitHub collection");
    seen += items.length;
    check(seen === total || (seen < total && items.length > 0), "Incomplete GitHub collection");
    yield items;
    if (seen === total) return;
  }
}

export async function list<T>(read: ReadPage<T>): Promise<T[]> {
  const all: T[] = [];
  for await (const page of pages(read)) all.push(...page);
  return all;
}
