import { z } from "zod";

import type { ResumeStore } from "../types.js";
import { describeSnapshot, type RepoSnapshot } from "../github/fetch.js";
import type { LlmClient } from "./client.js";

export const ScanResultSchema = z.object({
  name: z
    .string()
    .describe("Project name as it should print on the resume. Prefer the repository's own product name."),
  tech: z
    .array(z.string())
    .describe("Technology list for the heading, language first, then frameworks and services. 3-5 items."),
  bullets: z
    .array(z.string())
    .describe("Resume bullets describing what was built and what it demonstrates. Evidence only."),
  tags: z
    .array(z.string())
    .describe("Lowercase keywords for matching future job descriptions. 6-12 items."),
  demoUrl: z
    .string()
    .nullable()
    .describe("A live demo or deployment URL if the repository clearly advertises one, else null."),
  confidence: z
    .enum(["low", "medium", "high"])
    .describe("How well the repository's contents support the bullets written."),
  evidence: z
    .array(z.string())
    .describe("For each bullet, the file path, README heading or manifest entry it was derived from."),
  unverified: z
    .array(z.string())
    .describe("Claims the repository hints at but does not prove. These are NOT put on the resume."),
  skills: z
    .array(
      z.object({
        category: z
          .string()
          .describe("An EXISTING skill group name from the list supplied, or a new one only if nothing fits."),
        items: z
          .array(z.string())
          .describe("Technologies this repository proves the author has used. Canonical names, e.g. 'FastAPI' not 'fastapi'."),
      }),
    )
    .describe(
      "Skills evidenced by this repository, grouped under the author's existing skill categories. Only what the repository proves.",
    ),
});
export type ScanResult = z.infer<typeof ScanResultSchema>;

const SYSTEM = `You convert a GitHub repository into one resume project entry, written in the owner's established resume voice.

You are reading the repository's metadata, file tree, dependency manifests and README. Everything you write must be supported by that material.

RULES.
- Describe what the project IS and what it DEMONSTRATES technically. A recruiter should understand the engineering, not the marketing.
- Only name a technology you can see: in the manifests, the language breakdown, the file tree, or an explicit README statement. A README badge for a service that appears nowhere else is not evidence.
- Never state a metric (accuracy, latency, dataset size, user count, speedup) unless the repository states that exact figure. If the README claims a figure, you may use it.
- Never claim production use, adoption, awards or team size.
- If the repository is thin — a tutorial fork, a stub, a few notebooks — say so through a low confidence rating and write modest bullets. Do not inflate.
- Put anything you suspect but cannot prove into 'unverified' instead of into a bullet.

SKILLS.
Also report the technologies this repository proves the author has used, grouped under their existing skill categories. Apply the same evidence rule: a dependency in a manifest, a language in the breakdown, or an explicit README statement counts; a mention in passing does not. Use the canonical spelling of each technology. Prefer an existing category over inventing one.

Write the bullets in the resume's own voice: one sentence each, past-tense action verb first, concrete tools named inline, no marketing adjectives.`;

export async function scanRepository(
  client: LlmClient,
  store: ResumeStore,
  snapshot: RepoSnapshot,
): Promise<ScanResult> {
  const [lo, hi] = store.style.bulletsPerProject;
  const [minChars, maxChars] = store.style.bulletCharBudget;

  const examples = store.projects
    .slice(0, 3)
    .map((p) => `${p.name} | ${p.tech.join(", ")}\n${p.bullets.map((b) => `  * ${b}`).join("\n")}`)
    .join("\n\n");

  const skillGroups = store.skills
    .map((g) => `- ${g.category}: ${g.items.join(", ")}`)
    .join("\n");

  const user = [
    "# EXISTING SKILL CATEGORIES (group new skills under these names)",
    skillGroups || "(none stored yet)",
    "",
    "# EXISTING RESUME PROJECT ENTRIES (match this voice and density exactly)",
    examples || "(none stored yet)",
    "",
    "# VOICE RULES",
    ...store.voice.map((v) => `- ${v}`),
    "",
    "# STRUCTURAL LIMITS",
    `- bullets: ${lo === hi ? `exactly ${lo}` : `${lo}-${hi}`}`,
    `- each bullet: ${minChars}-${maxChars} characters`,
    `- tech list: 3-5 items`,
    "",
    "# REPOSITORY",
    describeSnapshot(snapshot),
  ].join("\n");

  return client.ask({
    system: SYSTEM,
    user,
    schema: ScanResultSchema,
    schemaName: "scanned_project",
    effort: "high",
  });
}

/** Stable, readable id derived from the repo name so re-scans update in place. */
export function projectIdForRepo(repo: string): string {
  const slug = repo
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
  return `proj-${slug}`;
}
