import { expect, test } from "bun:test";
import { rejects } from "node:assert/strict";
import { Buffer } from "node:buffer";

import { cryptoBoxKeyPair, cryptoBoxSealOpen } from "@serenity-kit/noble-sodium";

import { syncEnvironments } from "../src/sync/environments";
import { context } from "./fixture";

function fixture(conflict = false) {
  const pair = cryptoBoxKeyPair();
  const writes: string[] = [];
  const source = { empty: {}, vars: { variables: { V: "new" } }, secrets: { secrets: ["TOKEN"] } };
  const target = { vars: { variables: { V: "old", EXTRA: "keep" } } };
  type Data = { variables?: Record<string, string>; secrets?: string[] };
  const fetch = async (url: string, init: RequestInit) => {
    const { pathname } = new URL(url);
    const [, repo, name, kind, key] =
      pathname.match(
        /^\/repos\/liblaf\/([^/]+)\/environments(?:\/([^/]+)(?:\/([^/]+)(?:\/([^/]+))?)?)?$/,
      ) ?? [];
    if (repo !== ".github" && repo !== "demo") throw Error("Unexpected URL");
    const envs: Record<string, Data> = repo === ".github" ? source : target;
    if (!name)
      return Response.json({
        total_count: Object.keys(envs).length,
        environments: Object.keys(envs).map((name) => ({ name })),
      });
    if (init.method !== "GET") {
      expect(repo).toBe("demo");
      writes.push(`${init.method} ${name}/${kind ?? ""}`);
      const body = JSON.parse(typeof init.body === "string" && init.body ? init.body : "{}");
      if (!kind) {
        expect(envs[name]).toBeUndefined();
        envs[name] = {};
      } else if (kind === "variables") {
        Object.assign(envs[name]?.variables ?? {}, { [key ?? body.name]: body.value });
      } else {
        expect(key).toBe("TOKEN");
        const bytes = cryptoBoxSealOpen({
          ...pair,
          ciphertext: Buffer.from(body.encrypted_value, "base64"),
        });
        expect(Buffer.from(bytes).toString()).toBe("synthetic-secret");
        envs[name] = { secrets: [key!] };
      }
      return Response.json({});
    }
    if (conflict && kind === "secrets") return Response.json({}, { status: 409 });
    if (key === "public-key")
      return Response.json({ key_id: "K", key: Buffer.from(pair.publicKey).toString("base64") });
    const env = envs[name];
    if (!env) return Response.json({}, { status: 404 });
    const values =
      kind === "variables"
        ? Object.entries(env.variables ?? {}).map(([name, value]) => ({ name, value }))
        : (env.secrets ?? []).map((name) => ({ name }));
    return Response.json({ total_count: values.length, [kind!]: values });
  };
  const ctx = context(fetch);
  const bindings = {
    settingsClientId: "Iv.settings",
    secrets: { "secrets/TOKEN": "synthetic-secret" },
  };
  return { ctx, bindings, writes, target, source };
}

test("only non-empty environments are populated and the second run is read-only", async () => {
  const { ctx, bindings, writes, target } = fixture();
  ctx.job.dryRun = true;
  const preview = await syncEnvironments(ctx, bindings);
  expect(writes).toEqual([]);
  expect(JSON.stringify(preview)).not.toContain("synthetic-secret");
  ctx.job.dryRun = false;
  expect(await syncEnvironments(ctx, bindings)).toEqual(preview);
  expect(await syncEnvironments(ctx, bindings)).toEqual([]);
  expect(writes).toEqual(["PATCH vars/variables", "PUT secrets/", "PUT secrets/secrets"]);
  expect(target.vars.variables).toEqual({ V: "new", EXTRA: "keep" });
});

test("every eligible repository gets missing secrets once the binding exists", async () => {
  const { ctx, bindings, writes, target } = fixture();
  target.vars.variables.V = "new";
  await rejects(syncEnvironments(ctx, { ...bindings, secrets: {} }), /Missing binding/);
  expect(writes).toEqual([]);
  await syncEnvironments(ctx, bindings);
  expect(writes).toEqual(["PUT secrets/", "PUT secrets/secrets"]);
});

test("an environment read conflict never looks like an empty source", async () => {
  const { ctx, bindings, writes } = fixture(true);
  await rejects(syncEnvironments(ctx, bindings), { status: 409 });
  expect(writes).toEqual([]);
});
