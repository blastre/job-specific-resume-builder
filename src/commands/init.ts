import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { ResumeStoreSchema } from "../types.js";
import { WorkerStore } from "../store/client.js";
import { resolveConfig } from "../util/config.js";
import { log } from "../util/log.js";

export const DEFAULT_SEED_PATH = path.join(os.homedir(), ".resgen", "seed.json");

export interface InitOptions {
  file?: string;
  force?: boolean;
}

/**
 * Uploads the local seed to the worker. This is the only path that writes a
 * whole store at once; afterwards the worker is authoritative and the seed file
 * is just a local backup.
 */
export async function initCommand(options: InitOptions): Promise<void> {
  const config = resolveConfig();
  const store = new WorkerStore(config);

  const seedPath = path.resolve(options.file ?? DEFAULT_SEED_PATH);
  if (!fs.existsSync(seedPath)) {
    throw new Error(
      [
        `No seed file at ${seedPath}.`,
        "",
        "Copy the template and fill it in with your own content:",
        "  cp data/seed.example.json ~/.resgen/seed.json",
        "",
        "Keep it outside the repository — resume content belongs in the worker, not in git.",
      ].join("\n"),
    );
  }

  log.step(`Reading seed from ${seedPath}`);
  const parsed = ResumeStoreSchema.safeParse(JSON.parse(fs.readFileSync(seedPath, "utf8")));
  if (!parsed.success) {
    const issues = parsed.error.issues
      .slice(0, 12)
      .map((i) => `  - ${i.path.map(String).join(".") || "(root)"}: ${i.message}`)
      .join("\n");
    throw new Error(`The seed file does not match the resume schema:\n${issues}`);
  }

  log.step(`Checking worker at ${config.workerUrl}`);
  const health = await store.health();
  if (health.seeded && !options.force) {
    throw new Error(
      `The worker already holds a store at version ${health.version} (updated ${health.updatedAt}).\n` +
        "Re-seeding would replace it. Pass --force if that is what you want; the previous version is snapshotted either way.",
    );
  }

  const committed = await store.put(parsed.data);
  log.ok(`Store seeded — version ${committed.version}`);
  log.info(
    `${committed.experience.length} experience · ${committed.projects.length} projects · ` +
      `${committed.awards.length} awards · ${committed.skills.length} skill groups`,
  );
}
