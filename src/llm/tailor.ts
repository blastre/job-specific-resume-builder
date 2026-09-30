import { z } from "zod";

import type { Award, Experience, Project, ResumeStore, SkillGroup } from "../types.js";
import { LlmError, type LlmClient } from "./client.js";

const PickSchema = z.object({
  id: z.string().describe("The exact id of a stored entry. Never invent one."),
  bullets: z
    .array(z.string())
    .describe("Reworded bullets for this entry, in render order. Facts must come from the stored bullets."),
});

const ProjectPickSchema = PickSchema.extend({
  tech: z
    .array(z.string())
    .describe("Subset of the stored technology list for this project, reordered for relevance. No additions."),
});

const SkillPickSchema = z.object({
  id: z.string().describe("The exact id of a stored skill group."),
  items: z
    .array(z.string())
    .describe("Subset of the stored items for this group, reordered most-relevant-first. No additions."),
});

export const TailorResultSchema = z.object({
  roleLabel: z
    .string()
    .describe("Two-to-four word role name from the job description, e.g. 'Machine Learning Engineer'."),
  rationale: z
    .string()
    .describe("Two or three sentences explaining what was prioritised for this role and why."),
  education: z.array(z.object({ id: z.string() })),
  experience: z.array(PickSchema),
  awards: z.array(PickSchema),
  projects: z.array(ProjectPickSchema),
  skills: z.array(SkillPickSchema),
  omitted: z
    .array(z.string())
    .describe("Ids of stored entries deliberately left out, so the user can see what was dropped."),
});
export type TailorResult = z.infer<typeof TailorResultSchema>;

const SYSTEM = `You tailor one person's resume to a specific job description.

You are working inside a fixed LaTeX template. You do not control layout, section order, fonts or headings. You control exactly three things:
  1. which stored entries appear,
  2. what order they appear in,
  3. how each bullet is worded.

TRUTHFULNESS IS ABSOLUTE.
Every fact in your output must already exist in the stored entry you are rewording. You may re-emphasise, compress, reorder and re-front a bullet. You may not:
  - introduce a number, percentage, duration, team size or money figure that is not in the source entry,
  - introduce a tool, library, model, cloud service, language or framework that is not in the source entry,
  - introduce a claim of scale, seniority, ownership or outcome that is not in the source entry,
  - merge two entries into one.
If the job description asks for something the stored data does not support, leave it out. An honest gap is correct output.

FORMAT FIDELITY.
Respect the supplied structural limits exactly: entry counts per section, bullet counts per entry, and the character budget per bullet. Match the voice rules given. Bullets are single sentences ending in a period, opening with a past-tense action verb.

SELECTION.
Pinned entries must always appear. Beyond those, rank by genuine evidence of the job's requirements, then by the stored priority. Fill each section up to its limit when enough relevant material exists; do not pad with weak matches just to reach the cap.

Never select two entries that describe substantially the same work — two takes on one problem, or a project and the award it won. Pick the strongest and spend the slot on something that shows a different capability.

Return every stored id you used, exactly as given.`;

interface Catalogue {
  text: string;
  byId: Map<string, { section: string; sourceText: string }>;
}

/** Flattens the store into the prompt catalogue and an id -> source-text index. */
function buildCatalogue(store: ResumeStore): Catalogue {
  const byId = new Map<string, { section: string; sourceText: string }>();
  const lines: string[] = [];

  const control = (e: { pinned: boolean; priority: number; tags: string[] }) =>
    `pinned=${e.pinned} priority=${e.priority} tags=[${e.tags.join(", ")}]`;

  lines.push("## education");
  for (const e of store.education) {
    byId.set(e.id, { section: "education", sourceText: `${e.institution} ${e.degree} ${e.location}` });
    lines.push(`- id=${e.id} ${control(e)}\n  ${e.institution} — ${e.degree} (${e.dates})`);
  }

  lines.push("\n## experience");
  for (const e of store.experience) {
    byId.set(e.id, {
      section: "experience",
      sourceText: [e.title, e.org, e.location, ...e.bullets, ...e.tags].join(" "),
    });
    lines.push(
      `- id=${e.id} ${control(e)}\n  ${e.title} @ ${e.org} (${e.dates})\n` +
        e.bullets.map((b) => `    * ${b}`).join("\n"),
    );
  }

  lines.push("\n## awards");
  for (const a of store.awards) {
    byId.set(a.id, {
      section: "awards",
      sourceText: [a.title, a.subtitle, ...a.bullets, ...a.tags].join(" "),
    });
    lines.push(
      `- id=${a.id} ${control(a)}\n  ${a.title} (${a.dates})\n  ${a.subtitle}\n` +
        a.bullets.map((b) => `    * ${b}`).join("\n"),
    );
  }

  lines.push("\n## projects");
  for (const p of store.projects) {
    byId.set(p.id, {
      section: "projects",
      sourceText: [p.name, ...p.tech, ...p.bullets, ...p.tags].join(" "),
    });
    lines.push(
      `- id=${p.id} ${control(p)}\n  ${p.name} | tech: ${p.tech.join(", ")}\n` +
        p.bullets.map((b) => `    * ${b}`).join("\n"),
    );
  }

  lines.push("\n## skills");
  for (const s of store.skills) {
    byId.set(s.id, { section: "skills", sourceText: [s.category, ...s.items].join(" ") });
    lines.push(`- id=${s.id} ${control(s)}\n  ${s.category}: ${s.items.join(", ")}`);
  }

  return { text: lines.join("\n"), byId };
}

function styleBrief(store: ResumeStore): string {
  const s = store.style;
  const range = ([lo, hi]: [number, number]) => (lo === hi ? `exactly ${lo}` : `${lo}-${hi}`);
  return [
    "STRUCTURAL LIMITS (from the base resume — do not exceed):",
    `- education entries: all pinned entries, unchanged`,
    `- experience entries: at most ${s.maxExperience}, ${range(s.bulletsPerExperience)} bullets each`,
    `- award entries: at most ${s.maxAwards}, ${range(s.bulletsPerAward)} bullets each`,
    `- project entries: at most ${s.maxProjects}, ${range(s.bulletsPerProject)} bullets each`,
    `- skill groups: at most ${s.maxSkillGroups}, most relevant first, ${range(s.skillItemsPerGroup)} items each`,
    `- each skills line rendered as "Category: a, b, c" must stay under ${s.skillLineChars} characters, so pick the items that earn the space`,
    `- every bullet: ${s.bulletCharBudget[0]}-${s.bulletCharBudget[1]} characters`,
    `- the compiled resume must stay within ${s.maxPages} page(s)`,
    "",
    "VOICE RULES:",
    ...store.voice.map((v) => `- ${v}`),
  ].join("\n");
}

export async function tailor(
  client: LlmClient,
  store: ResumeStore,
  jobDescription: string,
): Promise<{ result: TailorResult; catalogue: Catalogue }> {
  const catalogue = buildCatalogue(store);
  const user = [
    "# JOB DESCRIPTION",
    jobDescription.trim(),
    "",
    "# STORED RESUME CONTENT (the only facts you may use)",
    catalogue.text,
    "",
    `# ${styleBrief(store)}`,
  ].join("\n");

  const result = await client.ask({
    system: SYSTEM,
    user,
    schema: TailorResultSchema,
    schemaName: "tailored_resume",
    effort: "high",
  });

  return { result, catalogue };
}

// ---------------------------------------------------------------------------
// Grounding checks
// ---------------------------------------------------------------------------

export interface GroundingIssue {
  entryId: string;
  bullet: string;
  kind: "number" | "term";
  token: string;
}

const NUMBER_RE = /\d[\d,]*(?:\.\d+)?/g;
/** A word, with internal dots kept (node.js, scikit-learn) but trailing punctuation dropped. */
const TERM_RE = /[A-Za-z][A-Za-z0-9+#_-]*(?:\.[A-Za-z0-9+#_-]+)*/g;

/** True at the very start of the bullet or just after sentence-ending punctuation. */
function atSentenceStart(text: string, index: number): boolean {
  const before = text.slice(0, index).trimEnd();
  return before.length === 0 || /[.!?:;]$/.test(before);
}

function normalise(text: string): string {
  return text.toLowerCase().replace(/,/g, "");
}

/**
 * Flags any figure or tool name in a reworded bullet that does not appear in the
 * stored source for that entry. Numbers are hard violations; unfamiliar terms are
 * reported separately because prose words legitimately vary.
 */
export function checkGrounding(
  bullet: string,
  sourceText: string,
): { numbers: string[]; terms: string[] } {
  const haystack = normalise(sourceText);
  const numbers: string[] = [];
  for (const match of bullet.match(NUMBER_RE) ?? []) {
    if (!haystack.includes(normalise(match))) numbers.push(match);
  }

  const terms: string[] = [];
  for (const match of bullet.matchAll(TERM_RE)) {
    const token = match[0];
    if (token.length < 3) continue;
    // A token reads as a tool or product name when it carries an internal capital
    // (PyTorch), is an acronym (AWS), carries a digit or dot (D1, node.js), or is
    // capitalised somewhere other than the start of a sentence (Kubernetes).
    const innerCaps = /[a-z][A-Z]|[A-Z]{2,}/.test(token);
    const hasDigitOrDot = /[\d.]/.test(token);
    const properNoun = /^[A-Z]/.test(token) && !atSentenceStart(bullet, match.index ?? 0);
    if (!innerCaps && !hasDigitOrDot && !properNoun) continue;
    if (!haystack.includes(normalise(token))) terms.push(token);
  }
  return { numbers, terms: [...new Set(terms)] };
}

export interface AppliedTailoring {
  store: ResumeStore;
  issues: GroundingIssue[];
  /** Bullets restored to their stored wording because a figure could not be verified. */
  repaired: number;
}

function requireEntry<T extends { id: string }>(list: T[], id: string, section: string): T {
  const found = list.find((e) => e.id === id);
  if (!found) {
    throw new LlmError(
      `The model selected '${id}' for ${section}, which is not in the store. Nothing was written.`,
    );
  }
  return found;
}

/**
 * Drops trailing items until the rendered line fits. A wrapped skills line costs
 * a whole row, which is the difference between a one- and two-page resume.
 */
function fitLine(category: string, items: string[], budget: number): string[] {
  const rendered = (list: string[]) => `${category}: ${list.join(", ")}`.length;
  const kept = [...items];
  while (kept.length > 1 && rendered(kept) > budget) kept.pop();
  return kept;
}

function clamp(values: string[], [lo, hi]: [number, number], fallback: string[]): string[] {
  const trimmed = values.map((v) => v.trim()).filter(Boolean);
  if (trimmed.length >= lo) return trimmed.slice(0, hi);
  // Top up from the stored wording rather than emitting a thin section.
  const merged = [...trimmed];
  for (const f of fallback) {
    if (merged.length >= lo) break;
    if (!merged.includes(f)) merged.push(f);
  }
  return merged.slice(0, hi);
}

/**
 * Turns a TailorResult back into a full ResumeStore ready for rendering, and
 * repairs any bullet whose figures cannot be traced to stored content.
 */
export function applyTailoring(
  store: ResumeStore,
  result: TailorResult,
  catalogue: Catalogue,
  strict: boolean,
): AppliedTailoring {
  const issues: GroundingIssue[] = [];
  let repaired = 0;

  const vet = (id: string, bullets: string[], fallback: string[]): string[] =>
    bullets.map((bullet, i) => {
      const source = catalogue.byId.get(id);
      if (!source) return bullet;
      const { numbers, terms } = checkGrounding(bullet, source.sourceText);
      for (const t of terms) issues.push({ entryId: id, bullet, kind: "term", token: t });
      if (numbers.length === 0) return bullet;
      for (const n of numbers) issues.push({ entryId: id, bullet, kind: "number", token: n });
      if (strict) {
        throw new LlmError(
          `Ungrounded figure ${numbers.join(", ")} in a bullet for '${id}'. Refusing to write (--strict).\n  ${bullet}`,
        );
      }
      repaired += 1;
      return fallback[i] ?? fallback[0] ?? bullet;
    });

  const education = result.education.map((p) => requireEntry(store.education, p.id, "education"));

  const experience: Experience[] = result.experience
    .slice(0, store.style.maxExperience)
    .map((pick) => {
      const src = requireEntry(store.experience, pick.id, "experience");
      const bullets = clamp(vet(pick.id, pick.bullets, src.bullets), store.style.bulletsPerExperience, src.bullets);
      return { ...src, bullets };
    });

  const awards: Award[] = result.awards.slice(0, store.style.maxAwards).map((pick) => {
    const src = requireEntry(store.awards, pick.id, "awards");
    const bullets = clamp(vet(pick.id, pick.bullets, src.bullets), store.style.bulletsPerAward, src.bullets);
    return { ...src, bullets };
  });

  const projects: Project[] = result.projects.slice(0, store.style.maxProjects).map((pick) => {
    const src = requireEntry(store.projects, pick.id, "projects");
    const bullets = clamp(vet(pick.id, pick.bullets, src.bullets), store.style.bulletsPerProject, src.bullets);
    // Technology lists may only be reordered or narrowed, never extended.
    const allowed = new Set(src.tech.map((t) => t.toLowerCase()));
    const tech = pick.tech.filter((t) => allowed.has(t.toLowerCase()));
    return { ...src, bullets, tech: tech.length > 0 ? tech : src.tech };
  });

  const skills: SkillGroup[] = result.skills.map((pick) => {
    const src = requireEntry(store.skills, pick.id, "skills");
    const allowed = new Map(src.items.map((i) => [i.toLowerCase(), i] as const));
    const items = pick.items
      .map((i) => allowed.get(i.toLowerCase()))
      .filter((i): i is string => Boolean(i));
    const chosen = items.length > 0 ? items.slice(0, store.style.skillItemsPerGroup[1]) : src.items;
    return { ...src, items: fitLine(src.category, chosen, store.style.skillLineChars) };
  });

  /**
   * Holds the rendered skill groups to the style ceiling. Pinned groups are user
   * policy so they survive even past the cap; the rest keep the model's relevance
   * order. Scanning can mint more groups than fit on one page.
   */
  const capGroups = (selected: SkillGroup[], base: ResumeStore): SkillGroup[] => {
    if (selected.length === 0) return base.skills.slice(0, base.style.maxSkillGroups);
    const pinned = selected.filter((g) => g.pinned);
    const rest = selected.filter((g) => !g.pinned);
    const room = Math.max(0, base.style.maxSkillGroups - pinned.length);
    return [...pinned, ...rest.slice(0, room)];
  };

  // Any pinned entry the model dropped is put back — pins are user policy, not advice.
  const restorePinned = <T extends { id: string; pinned: boolean }>(selected: T[], all: T[]): T[] => {
    const have = new Set(selected.map((e) => e.id));
    const missing = all.filter((e) => e.pinned && !have.has(e.id));
    return [...selected, ...missing];
  };

  return {
    store: {
      ...store,
      education: education.length > 0 ? education : store.education,
      experience: restorePinned(experience, store.experience),
      awards: restorePinned(awards, store.awards),
      projects: restorePinned(projects, store.projects),
      skills: capGroups(restorePinned(skills, store.skills), store),
    },
    issues,
    repaired,
  };
}
