import { checkbox, confirm, editor, input, number, select } from "@inquirer/prompts";
import pc from "picocolors";

import { WorkerStore } from "../store/client.js";
import {
  SECTION_KEYS,
  entryLabel,
  type AnyEntry,
  type ResumeStore,
  type SectionKey,
} from "../types.js";
import { resolveConfig } from "../util/config.js";
import { log } from "../util/log.js";

export interface EditOptions {
  list?: boolean;
  pin?: string[];
  unpin?: string[];
  priority?: string[];
  delete?: string[];
  tag?: string[];
}

interface Located {
  section: SectionKey;
  entry: AnyEntry;
}

function locate(store: ResumeStore, id: string): Located {
  for (const section of SECTION_KEYS) {
    const entry = (store[section] as AnyEntry[]).find((e) => e.id === id);
    if (entry) return { section, entry };
  }
  throw new Error(`No entry with id '${id}'. Run \`resgen edit --list\` to see them all.`);
}

function printStore(store: ResumeStore): void {
  console.log(pc.bold(`Resume store`) + pc.dim(`  ·  version ${store.version}  ·  ${store.updatedAt}`));
  for (const section of store.layout) {
    const entries = store[section] as AnyEntry[];
    log.blank();
    console.log(`${pc.cyan(pc.bold(store.sectionTitles[section]))} ${pc.dim(`(${section})`)}`);
    if (entries.length === 0) {
      console.log(pc.dim("  (empty)"));
      continue;
    }
    for (const entry of entries) {
      const pin = entry.pinned ? pc.green("📌") : "  ";
      console.log(
        `  ${pin} ${pc.dim(entry.id.padEnd(26))} ${pc.dim(String(entry.priority).padStart(3))}  ${entryLabel(section, entry)}`,
      );
    }
  }
  log.blank();
  console.log(pc.dim("  📌 = pinned (always included)   the number is priority (higher ranks first)"));
}

// ---------------------------------------------------------------------------
// Non-interactive operations
// ---------------------------------------------------------------------------

async function applyFlags(store: WorkerStore, base: ResumeStore, options: EditOptions): Promise<boolean> {
  let touched = false;
  let version = base.version;

  const patch = async (id: string, body: Record<string, unknown>, describe: string) => {
    const { section } = locate(base, id);
    await store.patchEntry(section, id, body, version);
    version += 1;
    touched = true;
    log.ok(describe);
  };

  for (const id of options.pin ?? []) await patch(id, { pinned: true }, `Pinned ${id}`);
  for (const id of options.unpin ?? []) await patch(id, { pinned: false }, `Unpinned ${id}`);

  for (const spec of options.priority ?? []) {
    const [id, raw] = spec.split("=");
    const value = Number(raw);
    if (!id || !Number.isInteger(value) || value < 0 || value > 100) {
      throw new Error(`--priority expects <id>=<0-100>, got '${spec}'.`);
    }
    await patch(id, { priority: value }, `Priority of ${id} set to ${value}`);
  }

  for (const spec of options.tag ?? []) {
    const [id, raw] = spec.split("=");
    if (!id || raw === undefined) throw new Error(`--tag expects <id>=<comma,separated,tags>, got '${spec}'.`);
    const tags = raw.split(",").map((t) => t.trim().toLowerCase()).filter(Boolean);
    await patch(id, { tags }, `Tags of ${id} set to [${tags.join(", ")}]`);
  }

  for (const id of options.delete ?? []) {
    const { section } = locate(base, id);
    await store.deleteEntry(section, id, version);
    version += 1;
    touched = true;
    log.ok(`Deleted ${id} from ${section}`);
  }

  return touched;
}

// ---------------------------------------------------------------------------
// Interactive editor
// ---------------------------------------------------------------------------

async function editBullets(entry: AnyEntry & { bullets?: string[] }): Promise<string[] | null> {
  const current = entry.bullets ?? [];
  const text = await editor({
    message: "One bullet per line. Blank lines are dropped.",
    default: current.join("\n"),
    postfix: ".md",
  });
  const next = text
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  return next.join("\n") === current.join("\n") ? null : next;
}

/** Field names a user may sensibly retype, per section. */
const TEXT_FIELDS: Record<SectionKey, string[]> = {
  education: ["institution", "degree", "dates", "location"],
  experience: ["title", "org", "dates", "location"],
  awards: ["title", "subtitle", "dates", "location"],
  projects: ["name"],
  skills: ["category"],
};

async function entryMenu(
  store: WorkerStore,
  base: ResumeStore,
  section: SectionKey,
  id: string,
): Promise<ResumeStore> {
  let current = base;
  for (;;) {
    const entry = (current[section] as AnyEntry[]).find((e) => e.id === id);
    if (!entry) return current;

    log.blank();
    console.log(`  ${pc.bold(entryLabel(section, entry))} ${pc.dim(`(${entry.id})`)}`);
    const bullets = (entry as { bullets?: string[] }).bullets ?? [];
    for (const b of bullets) console.log(`    ${pc.dim("•")} ${b}`);
    if ("items" in entry) console.log(`    ${pc.dim("items")} ${(entry as { items: string[] }).items.join(", ")}`);
    if ("tech" in entry) console.log(`    ${pc.dim("tech")}  ${(entry as { tech: string[] }).tech.join(", ")}`);
    console.log(`    ${pc.dim("tags")}  ${entry.tags.join(", ") || pc.dim("(none)")}`);
    log.blank();

    const action = await select({
      message: "Edit what?",
      choices: [
        { name: `${entry.pinned ? "Unpin" : "Pin"} (always include)`, value: "pin" },
        { name: `Priority (currently ${entry.priority})`, value: "priority" },
        ...(bullets.length > 0 || "bullets" in entry ? [{ name: "Bullets", value: "bullets" }] : []),
        ...("items" in entry ? [{ name: "Skill items", value: "items" }] : []),
        ...("tech" in entry ? [{ name: "Technology list", value: "tech" }] : []),
        { name: "Tags", value: "tags" },
        { name: "Text fields", value: "fields" },
        { name: pc.red("Delete this entry"), value: "delete" },
        { name: pc.dim("← back"), value: "back" },
      ],
    });

    if (action === "back") return current;

    if (action === "delete") {
      const sure = await confirm({ message: `Delete '${entry.id}' for good?`, default: false });
      if (!sure) continue;
      await store.deleteEntry(section, entry.id, current.version);
      log.ok(`Deleted ${entry.id}`);
      return store.get();
    }

    const patch: Record<string, unknown> = {};
    if (action === "pin") patch.pinned = !entry.pinned;
    if (action === "priority") {
      const value = await number({ message: "Priority (0-100)", default: entry.priority, min: 0, max: 100 });
      if (value === undefined) continue;
      patch.priority = value;
    }
    if (action === "bullets") {
      const next = await editBullets(entry as AnyEntry & { bullets?: string[] });
      if (!next) continue;
      patch.bullets = next;
    }
    if (action === "items" || action === "tech") {
      const key = action;
      const currentList = (entry as unknown as Record<string, string[]>)[key] ?? [];
      const raw = await input({ message: `${key} (comma separated)`, default: currentList.join(", ") });
      patch[key] = raw.split(",").map((s) => s.trim()).filter(Boolean);
    }
    if (action === "tags") {
      const raw = await input({ message: "tags (comma separated)", default: entry.tags.join(", ") });
      patch.tags = raw.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
    }
    if (action === "fields") {
      const fields = TEXT_FIELDS[section];
      const chosen = await checkbox({
        message: "Which fields?",
        choices: fields.map((f) => ({ name: f, value: f })),
      });
      for (const field of chosen) {
        const value = await input({
          message: field,
          default: String((entry as unknown as Record<string, unknown>)[field] ?? ""),
        });
        patch[field] = value;
      }
      if (Object.keys(patch).length === 0) continue;
    }

    await store.patchEntry(section, entry.id, patch, current.version);
    log.ok(`Updated ${entry.id}`);
    current = await store.get();
  }
}

async function voiceMenu(store: WorkerStore, base: ResumeStore): Promise<ResumeStore> {
  const text = await editor({
    message: "Voice rules — one per line. These constrain every reword.",
    default: base.voice.join("\n"),
    postfix: ".md",
  });
  const voice = text.split("\n").map((l) => l.trim()).filter(Boolean);
  if (voice.join("\n") === base.voice.join("\n")) return base;
  const next = await store.put({ ...base, voice }, base.version);
  log.ok(`Voice rules updated (${voice.length} rules)`);
  return next;
}

async function styleMenu(store: WorkerStore, base: ResumeStore): Promise<ResumeStore> {
  const s = { ...base.style };
  s.maxExperience = (await number({ message: "Max experience entries", default: s.maxExperience, min: 1 })) ?? s.maxExperience;
  s.maxProjects = (await number({ message: "Max project entries", default: s.maxProjects, min: 1 })) ?? s.maxProjects;
  s.maxAwards = (await number({ message: "Max award entries", default: s.maxAwards, min: 0 })) ?? s.maxAwards;
  s.maxPages = (await number({ message: "Max pages", default: s.maxPages, min: 1 })) ?? s.maxPages;
  const next = await store.put({ ...base, style: s }, base.version);
  log.ok("Structural limits updated");
  return next;
}

async function restoreMenu(store: WorkerStore): Promise<ResumeStore> {
  const versions = await store.snapshots();
  if (versions.length === 0) {
    log.info("No snapshots yet — they are taken automatically before each write.");
    return store.get();
  }
  const choice = await select({
    message: "Restore which version?",
    choices: [
      ...versions.slice(0, 20).map((v) => ({ name: `version ${v}`, value: v })),
      { name: pc.dim("← cancel"), value: -1 },
    ],
  });
  if (choice < 0) return store.get();
  const sure = await confirm({ message: `Roll the store back to version ${choice}?`, default: false });
  if (!sure) return store.get();
  const res = await store.restore(choice);
  log.ok(`Restored from version ${choice} — store is now version ${res.version}`);
  return store.get();
}

export async function editCommand(options: EditOptions): Promise<void> {
  const config = resolveConfig();
  const store = new WorkerStore(config);
  let base = await store.get();

  const hasFlags = Boolean(
    options.pin?.length || options.unpin?.length || options.priority?.length || options.delete?.length || options.tag?.length,
  );

  if (hasFlags) {
    const touched = await applyFlags(store, base, options);
    if (touched && options.list) printStore(await store.get());
    return;
  }

  if (options.list) {
    printStore(base);
    return;
  }

  for (;;) {
    printStore(base);
    log.blank();
    const target = await select({
      message: "What would you like to change?",
      choices: [
        ...SECTION_KEYS.map((s) => ({
          name: `${base.sectionTitles[s]} ${pc.dim(`(${(base[s] as AnyEntry[]).length})`)}`,
          value: `section:${s}`,
        })),
        { name: "Voice rules", value: "voice" },
        { name: "Structural limits", value: "style" },
        { name: "Restore an earlier version", value: "restore" },
        { name: pc.dim("Done"), value: "done" },
      ],
      pageSize: 12,
    });

    if (target === "done") return;
    if (target === "voice") {
      base = await voiceMenu(store, base);
      continue;
    }
    if (target === "style") {
      base = await styleMenu(store, base);
      continue;
    }
    if (target === "restore") {
      base = await restoreMenu(store);
      continue;
    }

    const section = target.slice("section:".length) as SectionKey;
    const entries = base[section] as AnyEntry[];
    if (entries.length === 0) {
      log.info(`${base.sectionTitles[section]} is empty. Add one with: resgen add ${section} "..."`);
      continue;
    }
    const id = await select({
      message: base.sectionTitles[section],
      choices: [
        ...entries.map((e) => ({
          name: `${e.pinned ? "📌 " : "   "}${entryLabel(section, e)} ${pc.dim(`· p${e.priority}`)}`,
          value: e.id,
        })),
        { name: pc.dim("← back"), value: "" },
      ],
      pageSize: 12,
    });
    if (!id) continue;
    base = await entryMenu(store, base, section, id);
  }
}
