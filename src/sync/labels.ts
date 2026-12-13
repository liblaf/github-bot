import { Buffer } from "node:buffer";

import { parse } from "yaml";

import { check, list, Pending } from "../github";
import { source } from "../jobs";
import type { Context } from "./repository";

type Label = { name: string; color: string; description?: string | null };
type CurrentLabel = Label & { node_id: string };
type Definition = Label & { aliases: string[] };
type Change = Label & { id?: string; previous?: string };

export function parseLabels(text: string): Definition[] {
  const data: unknown = parse(text, { maxAliasCount: 0 });
  check(Array.isArray(data) && data.length, "Empty or invalid labels.yaml");
  const names = new Set<string>();
  return data.map((entry, index) => {
    check(
      typeof entry?.name === "string" && entry.name.trim(),
      `Invalid label at item ${index + 1}`,
    );
    check(
      typeof entry.color === "string" && /^#?[a-f0-9]{6}$/i.test(entry.color),
      `Invalid color for label "${entry.name}" in labels.yaml`,
    );
    check(
      entry.description == null || typeof entry.description === "string",
      "Invalid label description",
    );
    const aliases = entry.aliases ?? [];
    check(Array.isArray(aliases), "Invalid label aliases");
    for (const name of [entry.name, ...aliases]) {
      check(
        typeof name === "string" && name.trim() && !names.has(name.toLowerCase()),
        "Invalid or ambiguous label name",
      );
      names.add(name.toLowerCase());
    }
    return {
      name: entry.name,
      color: entry.color.replace(/^#/, "").toLowerCase(),
      description: entry.description ?? "",
      aliases,
    };
  });
}

export function labelChanges(desired: Definition[], existing: CurrentLabel[]): Change[] {
  const byName = new Map(existing.map((label) => [label.name.toLowerCase(), label]));
  const changes: Change[] = [];
  for (const { aliases, ...label } of desired) {
    let match = byName.get(label.name.toLowerCase());
    if (!match) {
      const old = aliases
        .map((alias) => byName.get(alias.toLowerCase()))
        .filter((item) => item !== undefined);
      check(old.length <= 1, "Multiple aliases match the same label");
      match = old[0];
    }
    if (!match) changes.push(label);
    else if (
      match.name !== label.name ||
      match.color.toLowerCase() !== label.color ||
      (match.description ?? "") !== label.description
    ) {
      changes.push({ ...label, id: match.node_id, previous: match.name });
    }
  }
  return changes;
}

// Only generated aliases appear in the document. All label text travels in variables.
async function writeBatch({ github, repository }: Context, changes: Change[]): Promise<void> {
  const types: string[] = [];
  const fields: string[] = [];
  const variables: Record<string, unknown> = {};
  for (const [i, { previous: _, ...label }] of changes.entries()) {
    const key = `label${i}`;
    const method = label.id ? "updateLabel" : "createLabel";
    types.push(`$${key}: ${label.id ? "Update" : "Create"}LabelInput!`);
    fields.push(`${key}: ${method}(input: $${key}) { label { id } }`);
    variables[key] = label.id ? label : { ...label, repositoryId: repository.node_id };
  }
  await github.graphql(
    `mutation SyncLabels(${types.join(",")}) { ${fields.join("\n")} }`,
    variables,
  );
}

export async function syncLabels(ctx: Context): Promise<string[]> {
  const { github, target, job } = ctx;
  const { data } = await github.request("GET /repos/{owner}/{repo}/contents/{path}", {
    ...source,
    path: ".github/labels.yaml",
  });
  check(
    !Array.isArray(data) && data.type === "file" && data.encoding === "base64",
    "Missing labels.yaml",
  );
  const desired = parseLabels(Buffer.from(data.content, "base64").toString());
  const read = async () => {
    const current = await list(async (page) => {
      const { data } = await github.request("GET /repos/{owner}/{repo}/labels", {
        ...target,
        ...page,
      });
      return data;
    });
    return labelChanges(desired, current);
  };
  const changes = await read();
  if (!job.dryRun && changes.length) {
    for (let i = 0; i < changes.length; i += 25) await writeBatch(ctx, changes.slice(i, i + 25));
    if ((await read()).length) throw new Pending("Labels differ after update");
  }
  return changes.map(({ name, previous }) => {
    if (!previous) return `create ${name}`;
    if (previous === name) return `update ${name}`;
    return `rename ${previous} to ${name}`;
  });
}
