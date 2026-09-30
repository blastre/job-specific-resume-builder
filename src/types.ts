import { z } from "zod";

/**
 * The ResGen data model mirrors the resume's own section structure one-to-one.
 * Every entry carries the same three control fields so `edit` can treat them
 * uniformly: `pinned` (always include), `priority` (manual rank, higher first)
 * and `tags` (free-text keywords the tailor matches against a job description).
 */

export const ControlFields = {
  id: z.string().min(1),
  pinned: z.boolean().default(false),
  priority: z.number().int().min(0).max(100).default(50),
  tags: z.array(z.string()).default([]),
};

export const LinkSchema = z.object({
  label: z.string().min(1),
  url: z.string().url(),
});
export type Link = z.infer<typeof LinkSchema>;

export const ProfileSchema = z.object({
  name: z.string().min(1),
  email: z.string().email(),
  phone: z.string().default(""),
  linkedin: LinkSchema.nullable().default(null),
  github: LinkSchema.nullable().default(null),
});
export type Profile = z.infer<typeof ProfileSchema>;

export const EducationSchema = z.object({
  ...ControlFields,
  institution: z.string().min(1),
  dates: z.string().min(1),
  degree: z.string().min(1),
  location: z.string().default(""),
});
export type Education = z.infer<typeof EducationSchema>;

export const ExperienceSchema = z.object({
  ...ControlFields,
  title: z.string().min(1),
  dates: z.string().min(1),
  /** Rendered on the subheading's second row, e.g. "Acme Corp, Berlin". */
  org: z.string().min(1),
  /** Right-hand side of the second row. Empty in the base resume. */
  location: z.string().default(""),
  bullets: z.array(z.string()).default([]),
});
export type Experience = z.infer<typeof ExperienceSchema>;

export const AwardSchema = z.object({
  ...ControlFields,
  title: z.string().min(1),
  dates: z.string().min(1),
  /** Second row, e.g. "1st place, Example Hackathon (Host University) - Beat 200+ teams." */
  subtitle: z.string().default(""),
  location: z.string().default(""),
  bullets: z.array(z.string()).default([]),
});
export type Award = z.infer<typeof AwardSchema>;

export const ProjectSchema = z.object({
  ...ControlFields,
  name: z.string().min(1),
  tech: z.array(z.string()).default([]),
  links: z.array(LinkSchema).default([]),
  bullets: z.array(z.string()).default([]),
  /** Set by `resgen scan`; kept so re-scans update instead of duplicating. */
  sourceRepo: z.string().nullable().default(null),
});
export type Project = z.infer<typeof ProjectSchema>;

export const SkillGroupSchema = z.object({
  ...ControlFields,
  /** e.g. "Languages", "AI/ML", "Tools/Cloud" */
  category: z.string().min(1),
  items: z.array(z.string()).default([]),
});
export type SkillGroup = z.infer<typeof SkillGroupSchema>;

/**
 * Section order is data, not code: the renderer walks `layout` so the resume's
 * section flow can never drift from what is stored.
 */
export const SectionKeySchema = z.enum([
  "education",
  "experience",
  "awards",
  "projects",
  "skills",
]);
export type SectionKey = z.infer<typeof SectionKeySchema>;

export const SECTION_KEYS = SectionKeySchema.options;

/**
 * Structural limits lifted from the base resume. The tailor is held to these so
 * generated output keeps the same shape (bullet counts, entry counts, density).
 */
export const StyleRulesSchema = z.object({
  maxProjects: z.number().int().min(1).default(4),
  maxExperience: z.number().int().min(1).default(3),
  maxAwards: z.number().int().min(0).default(2),
  bulletsPerProject: z.tuple([z.number().int(), z.number().int()]).default([2, 2]),
  bulletsPerExperience: z.tuple([z.number().int(), z.number().int()]).default([1, 3]),
  bulletsPerAward: z.tuple([z.number().int(), z.number().int()]).default([1, 1]),
  /** Soft character budget per bullet, derived from the base resume's longest lines. */
  bulletCharBudget: z.tuple([z.number().int(), z.number().int()]).default([90, 160]),
  skillItemsPerGroup: z.tuple([z.number().int(), z.number().int()]).default([4, 10]),
  /** How many skill groups may render. Scanning can create more than fit on the page. */
  maxSkillGroups: z.number().int().min(1).default(3),
  /**
   * Character ceiling for one rendered skills line ("Category: a, b, c"). This,
   * not the item count, is what decides whether the line wraps and costs a row.
   */
  skillLineChars: z.number().int().min(20).default(100),
  /** Hard page ceiling. The renderer warns when the compiled PDF exceeds this. */
  maxPages: z.number().int().min(1).default(1),
});
export type StyleRules = z.infer<typeof StyleRulesSchema>;

export const ResumeStoreSchema = z.object({
  version: z.number().int().min(0).default(0),
  updatedAt: z.string().default(() => new Date().toISOString()),
  profile: ProfileSchema,
  layout: z.array(SectionKeySchema).default([...SECTION_KEYS]),
  sectionTitles: z.object({
    education: z.string().default("Education"),
    experience: z.string().default("Experience"),
    awards: z.string().default("Awards and Achievements"),
    projects: z.string().default("Projects"),
    skills: z.string().default("Technical Skills"),
  }),
  style: StyleRulesSchema,
  /** Free-text voice notes the tailor must honour when rewording. */
  voice: z.array(z.string()).default([]),
  education: z.array(EducationSchema).default([]),
  experience: z.array(ExperienceSchema).default([]),
  awards: z.array(AwardSchema).default([]),
  projects: z.array(ProjectSchema).default([]),
  skills: z.array(SkillGroupSchema).default([]),
});
export type ResumeStore = z.infer<typeof ResumeStoreSchema>;

/** Union of every entry shape, for the section-generic edit/add paths. */
export type AnyEntry = Education | Experience | Award | Project | SkillGroup;

export const ENTRY_SCHEMAS = {
  education: EducationSchema,
  experience: ExperienceSchema,
  awards: AwardSchema,
  projects: ProjectSchema,
  skills: SkillGroupSchema,
} as const;

/** Short human label for an entry, used in pickers and logs. */
export function entryLabel(section: SectionKey, entry: AnyEntry): string {
  switch (section) {
    case "education":
      return (entry as Education).institution;
    case "experience": {
      const e = entry as Experience;
      return `${e.title} — ${e.org}`;
    }
    case "awards":
      return (entry as Award).title;
    case "projects":
      return (entry as Project).name;
    case "skills":
      return (entry as SkillGroup).category;
  }
}
