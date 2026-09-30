import { confirm } from "@inquirer/prompts";
import pc from "picocolors";

import { WorkerStore } from "../store/client.js";
import { createClient } from "../llm/client.js";
import { projectIdForRepo, scanRepository } from "../llm/scan.js";
import { checkGrounding } from "../llm/tailor.js";
import { describeSnapshot, fetchRepoSnapshot, parseRepoRef } from "../github/fetch.js";
import { ProjectSchema, SkillGroupSchema, type Project, type ResumeStore } from "../types.js";
import { resolveConfig } from "../util/config.js";
import { log } from "../util/log.js";

export interface ScanOptions {
  yes?: boolean;
  skills?: boolean;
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

/**
 * Folds the technologies a scan evidenced into the stored skill groups. Only
 * genuinely new items are added, each one is checked against the repository
 * text so a skill cannot appear that the repo does not support, and groups are
 * held to the style rules' per-group ceiling.
 */
async function poolSkills(
  store: WorkerStore,
  base: ResumeStore,
  proposed: Array<{ category: string; items: string[] }>,
  evidence: string,
  autoYes: boolean,
): Promise<void> {
  const haystack = evidence.toLowerCase();
  const known = new Set(
    base.skills.flatMap((g) => g.items.map((i) => i.toLowerCase())),
  );

  const additions = new Map<string, string[]>();
  const rejected: string[] = [];
  for (const group of proposed) {
    for (const raw of group.items) {
      const item = raw.trim();
      if (!item || known.has(item.toLowerCase())) continue;
      if (!haystack.includes(item.toLowerCase())) {
        rejected.push(item);
        continue;
      }
      known.add(item.toLowerCase());
      const list = additions.get(group.category) ?? [];
      if (!list.includes(item)) list.push(item);
      additions.set(group.category, list);
    }
  }

  if (rejected.length > 0) {
    log.warn(`Skills dropped — not found anywhere in the repository: ${rejected.join(", ")}`);
  }
  if (additions.size === 0) {
    log.info("No new skills to add — everything this repo evidences is already stored.");
    return;
  }

  log.blank();
  console.log(`  ${pc.bold("New skills evidenced by this repository")}`);
  const [, maxItems] = base.style.skillItemsPerGroup;
  for (const [category, items] of additions) {
    const existing = base.skills.find((g) => g.category.toLowerCase() === category.toLowerCase());
    const total = (existing?.items.length ?? 0) + items.length;
    const over = total > maxItems ? pc.yellow(`  (would be ${total}, style cap is ${maxItems})`) : "";
    const tag = existing ? "" : pc.green(" [new group]");
    console.log(`    ${pc.cyan(category)}${tag}  ${items.join(", ")}${over}`);
  }
  log.blank();

  if (!autoYes) {
    const proceed = await confirm({ message: "Add these to your skills?", default: true });
    if (!proceed) {
      log.info("Skills unchanged.");
      return;
    }
  }

  // Re-read so the writes carry the version the project save produced.
  let current = await store.get();
  for (const [category, items] of additions) {
    const existing = current.skills.find((g) => g.category.toLowerCase() === category.toLowerCase());
    if (existing) {
      await store.patchEntry("skills", existing.id, { items: [...existing.items, ...items] }, current.version);
      log.ok(`${existing.category} += ${items.join(", ")}`);
    } else {
      const group = SkillGroupSchema.parse({
        id: `skill-${category.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "")}`,
        category,
        items,
        pinned: false,
        priority: 50,
        tags: [category.toLowerCase()],
      });
      await store.addEntry("skills", group, current.version);
      log.ok(`new skill group '${category}' with ${items.join(", ")}`);
    }
    current = await store.get();
  }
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
  if (result.skills.length > 0) {
    const known = new Set(base.skills.flatMap((g) => g.items.map((i) => i.toLowerCase())));
    const fresh = result.skills
      .map((g) => ({ category: g.category, items: g.items.filter((i) => !known.has(i.trim().toLowerCase())) }))
      .filter((g) => g.items.length > 0);
    if (fresh.length > 0) {
      console.log(`  ${pc.dim("new skills")}`);
      for (const g of fresh) console.log(`    ${pc.cyan(g.category)}  ${g.items.join(", ")}`);
    }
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

  if (options.skills !== false && result.skills.length > 0) {
    await poolSkills(store, base, result.skills, evidenceText, options.yes ?? false);
  }
}
