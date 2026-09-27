import pc from "picocolors";

import { WorkerStore } from "../store/client.js";
import {
  SECTION_KEYS,
  SectionKeySchema,
  entryLabel,
  type AnyEntry,
  type ResumeStore,
  type SectionKey,
} from "../types.js";
import { resolveConfig } from "../util/config.js";
import { log } from "../util/log.js";

export interface ShowOptions {
  json?: boolean;
  ids?: boolean;
}

function head(store: ResumeStore): void {
  const p = store.profile;
  console.log(
    `${pc.bold(p.name)}  ${pc.dim(`· store v${store.version} · updated ${store.updatedAt}`)}`,
  );
  const contact = [p.email, p.phone, p.linkedin?.url, p.github?.url].filter(Boolean);
  console.log(pc.dim(`  ${contact.join("  ·  ")}`));
}

/** One entry, with everything that actually drives generation. */
function entry(section: SectionKey, e: AnyEntry, indent = "  "): void {
  const pin = e.pinned ? pc.green(" [pinned]") : "";
  console.log(
    `${indent}${pc.bold(entryLabel(section, e))}${pin}  ${pc.dim(`${e.id} · p${e.priority}`)}`,
  );

  const field = (k: string, v: string | undefined) => {
    if (v) console.log(`${indent}  ${pc.dim(k.padEnd(9))} ${v}`);
  };

  const any = e as unknown as Record<string, unknown>;
  field("dates", any.dates as string | undefined);
  if (section === "education") field("degree", any.degree as string | undefined);
  if (section === "experience") field("org", any.org as string | undefined);
  if (section === "awards") field("subtitle", any.subtitle as string | undefined);
  if (section === "projects") {
    field("tech", (any.tech as string[] | undefined)?.join(", "));
    const links = any.links as Array<{ label: string; url: string }> | undefined;
    field("links", links?.map((l) => `${l.label} → ${l.url}`).join("  "));
    field("repo", (any.sourceRepo as string | null) ?? undefined);
  }
  if (section === "skills") field("items", (any.items as string[] | undefined)?.join(", "));

  for (const b of (any.bullets as string[] | undefined) ?? []) {
    console.log(`${indent}  ${pc.dim("•")} ${b}`);
  }
  if (e.tags.length > 0) console.log(`${indent}  ${pc.dim("tags")}      ${pc.dim(e.tags.join(", "))}`);
}

function section(store: ResumeStore, key: SectionKey): void {
  const entries = store[key] as AnyEntry[];
  console.log("");
  console.log(`${pc.cyan(pc.bold(store.sectionTitles[key]))} ${pc.dim(`(${key}, ${entries.length})`)}`);
  if (entries.length === 0) {
    console.log(pc.dim("  (empty)"));
    return;
  }
  for (const e of entries) entry(key, e);
}

function rules(store: ResumeStore): void {
  const s = store.style;
  const range = ([lo, hi]: [number, number]) => (lo === hi ? `${lo}` : `${lo}-${hi}`);
  console.log("");
  console.log(pc.cyan(pc.bold("Style limits")) + pc.dim("  (what generation is held to)"));
  console.log(
    pc.dim(
      `  max ${s.maxExperience} experience · ${s.maxProjects} projects · ${s.maxAwards} awards · ` +
        `${s.maxPages} page(s)`,
    ),
  );
  console.log(
    pc.dim(
      `  bullets: ${range(s.bulletsPerExperience)} per role, ${range(s.bulletsPerProject)} per project, ` +
        `${range(s.bulletsPerAward)} per award, ${s.bulletCharBudget[0]}-${s.bulletCharBudget[1]} chars each`,
    ),
  );
  console.log("");
  console.log(pc.cyan(pc.bold("Voice rules")) + pc.dim(`  (${store.voice.length})`));
  for (const v of store.voice) console.log(pc.dim(`  - ${v}`));
}

/**
 * Prints what the worker is holding. With no target it shows the whole store;
 * a section name narrows it, and an entry id shows just that entry.
 */
export async function showCommand(target: string | undefined, options: ShowOptions): Promise<void> {
  const config = resolveConfig();
  const store = await new WorkerStore(config).get();

  if (options.json) {
    const asSection = target ? SectionKeySchema.safeParse(target) : null;
    if (asSection?.success) {
      console.log(JSON.stringify(store[asSection.data], null, 2));
      return;
    }
    if (target) {
      for (const key of SECTION_KEYS) {
        const found = (store[key] as AnyEntry[]).find((e) => e.id === target);
        if (found) {
          console.log(JSON.stringify(found, null, 2));
          return;
        }
      }
      throw new Error(`No section or entry matching '${target}'.`);
    }
    console.log(JSON.stringify(store, null, 2));
    return;
  }

  if (options.ids) {
    head(store);
    for (const key of store.layout) {
      const entries = store[key] as AnyEntry[];
      console.log("");
      console.log(`${pc.cyan(store.sectionTitles[key])} ${pc.dim(`(${entries.length})`)}`);
      for (const e of entries) {
        console.log(
          `  ${e.pinned ? pc.green("*") : " "} ${pc.dim(e.id.padEnd(26))} ${pc.dim(String(e.priority).padStart(3))}  ${entryLabel(key, e)}`,
        );
      }
    }
    return;
  }

  if (target) {
    const asSection = SectionKeySchema.safeParse(target);
    if (asSection.success) {
      head(store);
      section(store, asSection.data);
      return;
    }
    for (const key of SECTION_KEYS) {
      const found = (store[key] as AnyEntry[]).find((e) => e.id === target);
      if (found) {
        head(store);
        console.log("");
        console.log(`${pc.cyan(pc.bold(store.sectionTitles[key]))} ${pc.dim(`(${key})`)}`);
        entry(key, found);
        return;
      }
    }
    throw new Error(
      `No section or entry matching '${target}'.\n` +
        `Sections: ${SECTION_KEYS.join(", ")}. Run \`resgen show --ids\` to list entry ids.`,
    );
  }

  head(store);
  for (const key of store.layout) section(store, key);
  rules(store);
  console.log("");
  log.info(`${store.education.length + store.experience.length + store.awards.length + store.projects.length + store.skills.length} entries total`);
}
