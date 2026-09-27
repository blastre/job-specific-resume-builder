import { confirm } from "@inquirer/prompts";
import pc from "picocolors";

import { WorkerStore } from "../store/client.js";
import { createClient } from "../llm/client.js";
import { projectIdForRepo, scanRepository } from "../llm/scan.js";
import { checkGrounding } from "../llm/tailor.js";
import { describeSnapshot, fetchRepoSnapshot, parseRepoRef } from "../github/fetch.js";
import { ProjectSchema, type Project } from "../types.js";
import { resolveConfig } from "../util/config.js";
import { log } from "../util/log.js";

export interface ScanOptions {
  yes?: boolean;
  pin?: boolean;
  priority?: string;
  id?: string;
  model?: string;
  dryRun?: boolean;
}

function previewProject(project: Project): string {
  const head = [
    pc.bold(project.name),
    pc.italic(project.tech.join(", ")),
    ...project.links.map((l) => pc.underline(l.label)),
  ].join(pc.dim(" | "));
  const bullets = project.bullets.map((b) => `    • ${b}`).join("\n");
  return `  ${head}\n${bullets}`;
}

export async function scanCommand(repoInput: string, options: ScanOptions): Promise<void> {
  const config = resolveConfig({ model: options.model });
  const ref = parseRepoRef(repoInput);
  const store = new WorkerStore(config);

  log.step(`Loading resume style from the worker`);
  const base = await store.get();

  log.step(`Reading github.com/${ref.owner}/${ref.repo}`);
  const snapshot = await fetchRepoSnapshot(ref, config.githubToken);
  log.info(
    `${snapshot.tree.length} files · ${Object.keys(snapshot.languages).join(", ") || "no language data"}` +
      `${snapshot.readme ? "" : " · no README"}`,
  );

  const client = createClient(config);
  log.step(`Analysing with ${client.label}`);
  const result = await scanRepository(client, base, snapshot);

  // Hold the model to the same grounding rule the tailor uses: every figure in a
  // bullet must be traceable to something the repository actually says.
  const evidenceText = describeSnapshot(snapshot);
  const ungrounded = result.bullets.flatMap((b) => {
    const { numbers } = checkGrounding(b, evidenceText);
    return numbers.map((n) => ({ bullet: b, token: n }));
  });

  const id = options.id ?? projectIdForRepo(ref.repo);
  const existing = base.projects.find((p) => p.id === id || p.sourceRepo === snapshot.fullName);

  const links = [{ label: "GitHub", url: snapshot.htmlUrl }];
  const demo = result.demoUrl ?? snapshot.homepage;
  if (demo) links.push({ label: "Demo", url: demo });

  const candidate: Project = ProjectSchema.parse({
    id: existing?.id ?? id,
    pinned: options.pin ?? existing?.pinned ?? false,
    priority: options.priority ? Number(options.priority) : (existing?.priority ?? 70),
    tags: result.tags.map((t) => t.toLowerCase()),
    name: result.name,
    tech: result.tech,
    links,
    bullets: result.bullets.slice(0, base.style.bulletsPerProject[1]),
    sourceRepo: snapshot.fullName,
  });

  log.blank();
  console.log(previewProject(candidate));
  log.blank();
  console.log(`  ${pc.dim("confidence")} ${result.confidence}`);
  console.log(`  ${pc.dim("tags")}       ${candidate.tags.join(", ")}`);
  if (result.evidence.length > 0) {
    console.log(`  ${pc.dim("evidence")}`);
    for (const e of result.evidence.slice(0, 6)) console.log(`    ${pc.dim("-")} ${e}`);
  }
  if (result.unverified.length > 0) {
    log.blank();
    log.warn("Left off the resume because the repository does not prove it:");
    for (const u of result.unverified.slice(0, 6)) console.log(`    ${pc.dim("-")} ${u}`);
  }
  if (ungrounded.length > 0) {
    log.blank();
    log.warn("Figures that could not be traced to the repository — verify before saving:");
    for (const u of ungrounded.slice(0, 6)) console.log(`    ${pc.yellow(u.token)} ${pc.dim(`in "${u.bullet.slice(0, 60)}…"`)}`);
  }
  if (result.confidence === "low") {
    log.warn("Low confidence: the repository gave thin evidence. Reword with `resgen edit` before relying on this.");
  }
  log.blank();

  if (options.dryRun) {
    log.info("--dry-run: nothing was saved.");
    return;
  }

  const action = existing ? `Replace '${existing.id}' in the worker store` : "Save to the worker store";
  if (!options.yes) {
    const proceed = await confirm({ message: `${action}?`, default: ungrounded.length === 0 });
    if (!proceed) {
      log.info("Nothing was saved.");
      return;
    }
  }

  if (existing) {
    await store.replaceEntry("projects", candidate, base.version);
    log.ok(`Updated project '${candidate.id}' from ${snapshot.fullName}`);
  } else {
    await store.addEntry("projects", candidate, base.version);
    log.ok(`Added project '${candidate.id}' from ${snapshot.fullName}`);
  }
}
