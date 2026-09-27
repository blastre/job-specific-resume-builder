import { confirm } from "@inquirer/prompts";
import pc from "picocolors";

import { WorkerStore } from "../store/client.js";
import { createClient } from "../llm/client.js";
import { parseEntry } from "../llm/parseEntry.js";
import {
  ENTRY_SCHEMAS,
  SECTION_KEYS,
  SectionKeySchema,
  entryLabel,
  type SectionKey,
} from "../types.js";
import { resolveConfig } from "../util/config.js";
import { log } from "../util/log.js";

export interface AddOptions {
  yes?: boolean;
  pin?: boolean;
  priority?: string;
  id?: string;
  model?: string;
  json?: boolean;
}

export async function addCommand(
  sectionInput: string,
  entryInput: string[],
  options: AddOptions,
): Promise<void> {
  const parsedSection = SectionKeySchema.safeParse(sectionInput);
  if (!parsedSection.success) {
    throw new Error(`Unknown section '${sectionInput}'. Expected one of: ${SECTION_KEYS.join(", ")}.`);
  }
  const section: SectionKey = parsedSection.data;
  const text = entryInput.join(" ").trim();
  if (!text) throw new Error(`Nothing to add. Try: resgen add ${section} "<your entry>"`);

  const config = resolveConfig({ model: options.model });
  const store = new WorkerStore(config);
  const base = await store.get();

  let draft: Record<string, unknown>;
  if (options.json) {
    draft = JSON.parse(text) as Record<string, unknown>;
  } else {
    const client = createClient(config);
    log.step(`Converting to your ${section} format with ${client.label}`);
    draft = (await parseEntry(client, base, section, text)) as Record<string, unknown>;
  }

  const warnings = Array.isArray(draft.warnings) ? (draft.warnings as string[]) : [];
  const suggestedId = typeof draft.suggestedId === "string" ? draft.suggestedId : undefined;
  delete draft.warnings;
  delete draft.suggestedId;

  const id = options.id ?? suggestedId ?? `${section.slice(0, 4)}-${Date.now().toString(36)}`;
  if ((base[section] as Array<{ id: string }>).some((e) => e.id === id)) {
    throw new Error(`An entry with id '${id}' already exists in ${section}. Pass --id to choose another.`);
  }

  const candidate = ENTRY_SCHEMAS[section].parse({
    ...draft,
    id,
    pinned: options.pin ?? false,
    priority: options.priority ? Number(options.priority) : 50,
  });

  log.blank();
  console.log(`  ${pc.bold(entryLabel(section, candidate))}  ${pc.dim(`(${id})`)}`);
  console.log(
    Object.entries(candidate)
      .filter(([k]) => !["id", "pinned", "priority"].includes(k))
      .map(([k, v]) => `    ${pc.dim(k.padEnd(12))} ${Array.isArray(v) ? v.map(String).join(" · ") : String(v)}`)
      .join("\n"),
  );
  log.blank();
  if (warnings.length > 0) {
    log.warn("Check these before saving:");
    for (const w of warnings) console.log(`    ${pc.dim("-")} ${w}`);
    log.blank();
  }

  if (!options.yes) {
    const proceed = await confirm({ message: `Add to ${section} in the worker store?`, default: warnings.length === 0 });
    if (!proceed) {
      log.info("Nothing was saved.");
      return;
    }
  }

  await store.addEntry(section, candidate, base.version);
  log.ok(`Added '${id}' to ${section}`);
}
