import { Buffer } from "node:buffer";

import type { Octokit } from "@octokit/core";
import { cryptoBoxSeal } from "@serenity-kit/noble-sodium";

import { appClient, appName, check, list, Pending } from "../github";
import { source } from "../jobs";
import type { Context } from "./repository";

const environments = "/repos/{owner}/{repo}/environments";
const environment = `${environments}/{environment_name}`;
const variables = `${environment}/variables`;
const secrets = `${environment}/secrets`;

type Bindings = {
  settingsClientId: string;
  secrets: Record<string, string | undefined>;
};
type Environment = typeof source & { environment_name: string };

async function contents(github: Octokit, env: Environment) {
  const [vars, keys] = await Promise.all([
    list(async (page) => {
      const { data } = await github.request(`GET ${variables}`, { ...env, ...page });
      return { items: data.variables, total: data.total_count };
    }),
    list(async (page) => {
      const { data } = await github.request(`GET ${secrets}`, { ...env, ...page });
      return { items: data.secrets, total: data.total_count };
    }),
  ]);
  return {
    variables: new Map(vars.map(({ name, value }) => [name, value])),
    secrets: new Set(keys.map(({ name }) => name)),
  };
}

async function secretValue(
  bindings: Bindings,
  environmentName: string,
  name: string,
  clientId: string | undefined,
): Promise<string> {
  const key = bindings.secrets[`${environmentName.toLowerCase()}/${name}`];
  check(key, `Missing binding for ${environmentName}/${name}`);
  if (name !== "APP_PRIVATE_KEY") return key;
  check(clientId, "Missing APP_CLIENT_ID for private key verification");
  const { data: app } = await appClient(clientId, key).request("GET /app");
  check(
    app?.client_id === clientId && clientId !== bindings.settingsClientId && app.slug !== appName,
    "Unexpected bot identity",
  );
  return key;
}

async function writeSecrets(github: Octokit, env: Environment, values: Map<string, string>) {
  const { data } = await github.request(`GET ${secrets}/public-key`, env);
  const publicKey = Buffer.from(data.key, "base64");
  for (const [secret_name, value] of values) {
    const sealed = cryptoBoxSeal({ message: Buffer.from(value), publicKey });
    await github.request(`PUT ${secrets}/{secret_name}`, {
      ...env,
      secret_name,
      key_id: data.key_id,
      encrypted_value: Buffer.from(sealed).toString("base64"),
    });
  }
}

export async function syncEnvironments(
  { github, job, target }: Context,
  bindings: Bindings,
): Promise<string[]> {
  const names = (repo: typeof source) =>
    list(async (page) => {
      const { data } = await github.request(`GET ${environments}`, { ...repo, ...page });
      return { items: data.environments, total: data.total_count };
    });
  const templates = await names(source);
  const changes: string[] = [];
  let known: Set<string> | undefined;
  for (const { name: environment_name } of templates) {
    const desired = await contents(github, { ...source, environment_name });
    if (!desired.variables.size && !desired.secrets.size) continue;

    known ??= new Set((await names(target)).map((env) => env.name.toLowerCase()));
    const env = { ...target, environment_name };
    const current = known.has(environment_name.toLowerCase())
      ? await contents(github, env)
      : undefined;
    const changed = [...desired.variables].filter(
      ([name, value]) => current?.variables.get(name) !== value,
    );
    const missing = [...desired.secrets].filter((name) => !current?.secrets.has(name));
    if (!changed.length && !missing.length) continue;
    check(
      !current?.secrets.has("APP_PRIVATE_KEY") ||
        !changed.some(([name]) => name === "APP_CLIENT_ID"),
      "Refusing to change client ID for an existing private key",
    );

    if (!current) changes.push(`create environment ${environment_name}`);
    for (const [name] of changed) changes.push(`set ${environment_name}/vars/${name}`);
    for (const name of missing) changes.push(`add ${environment_name}/secrets/${name}`);
    if (job.dryRun) continue;

    // Verify every missing credential before creating the environment or changing its client ID.
    const values = new Map<string, string>();
    const clientId = desired.variables.get("APP_CLIENT_ID");
    for (const name of missing) {
      values.set(name, await secretValue(bindings, environment_name, name, clientId));
    }
    if (!current) await github.request(`PUT ${environment}`, env);
    for (const [name, value] of changed) {
      const params = { ...env, name, value };
      if (current?.variables.has(name)) await github.request(`PATCH ${variables}/{name}`, params);
      else await github.request(`POST ${variables}`, params);
    }
    if (values.size) await writeSecrets(github, env, values);

    const after = await contents(github, env);
    if (
      changed.some(([name, value]) => after.variables.get(name) !== value) ||
      missing.some((name) => !after.secrets.has(name))
    )
      throw new Pending("Environment data differs after update");
  }
  return changes;
}
