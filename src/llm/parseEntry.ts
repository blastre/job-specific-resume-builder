import { z } from "zod";

import type { ResumeStore, SectionKey } from "../types.js";
import type { LlmClient } from "./client.js";

const Common = {
  suggestedId: z
    .string()
    .describe("kebab-case id prefixed by section, e.g. 'edu-mit', 'exp-acme', 'proj-widget'."),
  tags: z.array(z.string()).describe("6-12 lowercase keywords for future job matching."),
  warnings: z
    .array(z.string())
    .describe("Anything ambiguous or missing in the user's input that they should confirm."),
};

const DRAFT_SCHEMAS = {
  education: z.object({
    ...Common,
    institution: z.string().describe("Full institution line, including any affiliated university."),
    dates: z.string().describe("Date range in the resume's style, e.g. 'Sep. 2023 - July 2027'."),
    degree: z.string(),
    location: z.string().describe("City. Empty string if not given."),
  }),
  experience: z.object({
    ...Common,
    title: z.string().describe("Job title only."),
    dates: z.string(),
    org: z.string().describe("Company and city as one line, e.g. 'Acme Corp, Berlin'."),
    location: z.string().describe("Usually empty — the city already sits in `org`."),
    bullets: z.array(z.string()),
  }),
  awards: z.object({
    ...Common,
    title: z.string(),
    dates: z.string(),
    subtitle: z.string().describe("Placement and scale line, e.g. '1st place, X Hackathon (Host) - Beat 200+ teams.'"),
    location: z.string(),
    bullets: z.array(z.string()),
  }),
  projects: z.object({
    ...Common,
    name: z.string(),
    tech: z.array(z.string()).describe("3-5 items, language first."),
    links: z.array(z.object({ label: z.string(), url: z.string() })).describe("Only URLs the user supplied."),
    bullets: z.array(z.string()),
  }),
  skills: z.object({
    ...Common,
    category: z.string().describe("Group name, e.g. 'Languages', 'AI/ML', 'Tools/Cloud'."),
    items: z.array(z.string()),
  }),
} as const;

export type DraftFor<K extends SectionKey> = z.infer<(typeof DRAFT_SCHEMAS)[K]>;

const SYSTEM = `You convert a line of free text into one structured resume entry, matching an existing resume's conventions exactly.

RULES.
- Use only what the user wrote. Never add a technology, a metric, a date, an employer or an outcome they did not supply.
- Normalise formatting to match the existing entries: date style, punctuation, capitalisation, and how a company and city are joined.
- Reword into the resume's voice only as far as the user's own facts allow. If their text is already a clean bullet, keep it.
- If something required is missing (a date, a degree name), leave the field as an empty string and list it in 'warnings'. Do not guess.`;

function sectionExamples(store: ResumeStore, section: SectionKey): string {
  const sample = (store[section] as Array<Record<string, unknown>>).slice(0, 2);
  if (sample.length === 0) return "(no existing entries in this section)";
  return sample
    .map((e) => JSON.stringify(withoutControls(e), null, 2))
    .join("\n\n");
}

function withoutControls(entry: Record<string, unknown>): Record<string, unknown> {
  const { id: _id, pinned: _pinned, priority: _priority, sourceRepo: _repo, ...rest } = entry;
  return rest;
}

export async function parseEntry<K extends SectionKey>(
  client: LlmClient,
  store: ResumeStore,
  section: K,
  input: string,
): Promise<DraftFor<K>> {
  const user = [
    `# TARGET SECTION: ${section}`,
    "",
    "# EXISTING ENTRIES IN THIS SECTION (match their conventions exactly)",
    sectionExamples(store, section),
    "",
    "# VOICE RULES",
    ...store.voice.map((v) => `- ${v}`),
    "",
    "# USER INPUT TO CONVERT",
    input.trim(),
  ].join("\n");

  return client.ask({
    system: SYSTEM,
    user,
    schema: DRAFT_SCHEMAS[section],
    schemaName: `${section}_entry`,
    effort: "medium",
  }) as Promise<DraftFor<K>>;
}
