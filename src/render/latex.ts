import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import type {
  Award,
  Education,
  Experience,
  Link,
  Profile,
  Project,
  ResumeStore,
  SkillGroup,
} from "../types.js";

const here = path.dirname(fileURLToPath(import.meta.url));
/** dist/render -> package root; src/render -> package root when run from source. */
const PREAMBLE_PATH = path.resolve(here, "..", "..", "templates", "preamble.tex");

/**
 * LaTeX special characters. Backslash must be handled inside the same pass as
 * the others, otherwise escaping "&" would re-escape the backslash it just
 * introduced.
 */
const ESCAPES: Record<string, string> = {
  "\\": "\\textbackslash{}",
  "&": "\\&",
  "%": "\\%",
  $: "\\$",
  "#": "\\#",
  _: "\\_",
  "{": "\\{",
  "}": "\\}",
  "~": "\\textasciitilde{}",
  "^": "\\textasciicircum{}",
};

/** Unicode the base resume uses that Computer Modern needs in TeX form. */
const UNICODE_FIXES: Array<[RegExp, string]> = [
  [/—/g, "---"],
  [/–/g, "--"],
  [/[‘’]/g, "'"],
  [/“/g, "``"],
  [/”/g, "''"],
  [/…/g, "\\ldots{}"],
  [/ /g, "~"],
  [/[•●]/g, ""],
];

export function tex(input: string): string {
  let s = input;
  for (const [re, rep] of UNICODE_FIXES) s = s.replace(re, rep);
  return s.replace(/[\\&%$#_{}~^]/g, (c) => ESCAPES[c] ?? c);
}

/** URLs go in \href's first argument, where only % and # need escaping. */
function texUrl(url: string): string {
  return url.replace(/([%#\\])/g, "\\$1");
}

function href(link: Link): string {
  return `\\href{${texUrl(link.url)}}{\\underline{${tex(link.label)}}}`;
}

function bulletList(bullets: string[], indent: string): string {
  if (bullets.length === 0) return "";
  const items = bullets
    .map((b) => `${indent}  \\resumeItem{${tex(b)}}`)
    .join("\n");
  return `${indent}\\resumeItemListStart\n${items}\n${indent}\\resumeItemListEnd`;
}

function renderHeading(profile: Profile): string {
  const parts: string[] = [
    `\\href{mailto:${texUrl(profile.email)}}{\\raisebox{-0.2\\height}\\faEnvelope\\  \\underline{${tex(profile.email)}}}`,
  ];
  if (profile.linkedin) {
    parts.push(
      `\\href{${texUrl(profile.linkedin.url)}}{\\raisebox{-0.2\\height}\\faLinkedin\\ \\underline{${tex(profile.linkedin.label)}}}`,
    );
  }
  if (profile.github) {
    parts.push(
      `\\href{${texUrl(profile.github.url)}}{\\raisebox{-0.2\\height}\\faGithub\\  \\underline{${tex(profile.github.label)}}}`,
    );
  }
  if (profile.phone) {
    parts.push(
      `\\raisebox{-0.2\\height}\\faPhone\\  \\underline{${tex(profile.phone)}}`,
    );
  }
  // The two vspaces are calibrated against the source resume PDF: they put the
  // contact line 23.4pt below the name and the Education rule where the original
  // has it, both to within 0.2pt. The template's nominal 1pt/-8pt sit ~4.9pt high.
  return [
    "%----------HEADING----------",
    "\\begin{center}",
    `    {\\Huge \\scshape ${tex(profile.name)}} \\\\ \\vspace{5.9pt}`,
    `    \\small ${parts.join(" ~\n    ")}`,
    "    \\vspace{-5.6pt}",
    "\\end{center}",
  ].join("\n");
}

/** Education, Experience and Awards all render through \resumeSubheading. */
function renderSubheadingSection(
  banner: string,
  title: string,
  rows: Array<{ left: string; right: string; sub: string; subRight: string; bullets: string[] }>,
): string {
  if (rows.length === 0) return "";
  // No blank lines anywhere inside the list: a blank line is a \par, and LaTeX
  // turns each one into extra vertical space that compounds down the page.
  const blocks = rows
    .map((r) => {
      const head = [
        "    \\resumeSubheading",
        `      {${tex(r.left)}}{${tex(r.right)}}`,
        `      {${tex(r.sub)}}{${tex(r.subRight)}}`,
      ].join("\n");
      const items = bulletList(r.bullets, "      ");
      return items ? `${head}\n${items}` : head;
    })
    .join("\n");
  return [
    `%-----------${banner}-----------`,
    `\\section{${tex(title)}}`,
    "  \\resumeSubHeadingListStart",
    blocks,
    "  \\resumeSubHeadingListEnd",
  ].join("\n");
}

function renderProjects(title: string, projects: Project[]): string {
  if (projects.length === 0) return "";
  const blocks = projects
    .map((p) => {
      const segments: string[] = [`\\textbf{${tex(p.name)}}`];
      if (p.tech.length > 0) segments.push(`\\emph{${tex(p.tech.join(", "))}}`);
      for (const link of p.links) segments.push(href(link));
      const head = [
        "      \\resumeProjectHeading",
        `          {${segments.join(" $|$ ")}}{}`,
      ].join("\n");
      const items = bulletList(p.bullets, "          ");
      return items ? `${head}\n${items}` : head;
    })
    .join("\n");
  return [
    "%-----------PROJECTS-----------",
    `\\section{${tex(title)}}`,
    "    \\resumeSubHeadingListStart",
    blocks,
    "    \\resumeSubHeadingListEnd",
  ].join("\n");
}

function renderSkills(title: string, groups: SkillGroup[]): string {
  const populated = groups.filter((g) => g.items.length > 0);
  if (populated.length === 0) return "";
  const lines = populated
    .map((g) => `     \\textbf{${tex(g.category)}}{: ${tex(g.items.join(", "))}}`)
    .join(" \\\\\n");
  return [
    "%-----------PROGRAMMING SKILLS-----------",
    `\\section{${tex(title)}}`,
    " \\begin{itemize}[leftmargin=0.15in, label={}]",
    "    \\small{\\item{",
    lines,
    "    }}",
    " \\end{itemize}",
  ].join("\n");
}

function educationRows(entries: Education[]) {
  return entries.map((e) => ({
    left: e.institution,
    right: e.dates,
    sub: e.degree,
    subRight: e.location,
    bullets: [] as string[],
  }));
}

function experienceRows(entries: Experience[]) {
  return entries.map((e) => ({
    left: e.title,
    right: e.dates,
    sub: e.org,
    subRight: e.location,
    bullets: e.bullets,
  }));
}

function awardRows(entries: Award[]) {
  return entries.map((a) => ({
    left: a.title,
    right: a.dates,
    sub: a.subtitle,
    subRight: a.location,
    bullets: a.bullets,
  }));
}

export function readPreamble(): string {
  if (!fs.existsSync(PREAMBLE_PATH)) {
    throw new Error(
      `Resume preamble missing at ${PREAMBLE_PATH}. The style template is required; ResGen will not invent one.`,
    );
  }
  return fs.readFileSync(PREAMBLE_PATH, "utf8").trimEnd();
}

/**
 * Renders a full .tex document. Section order comes from `store.layout`, so the
 * resume's section flow is data-driven and cannot drift from the stored skeleton.
 */
export function renderResume(store: ResumeStore): string {
  const t = store.sectionTitles;
  const sections: string[] = [];

  for (const key of store.layout) {
    switch (key) {
      case "education":
        sections.push(
          renderSubheadingSection("EDUCATION", t.education, educationRows(store.education)),
        );
        break;
      case "experience":
        sections.push(
          renderSubheadingSection("EXPERIENCE", t.experience, experienceRows(store.experience)),
        );
        break;
      case "awards":
        sections.push(
          renderSubheadingSection("AWARDS AND ACHIEVEMENTS", t.awards, awardRows(store.awards)),
        );
        break;
      case "projects":
        sections.push(renderProjects(t.projects, store.projects));
        break;
      case "skills":
        sections.push(renderSkills(t.skills, store.skills));
        break;
    }
  }

  const body = sections.filter((s) => s.length > 0).join("\n\n");

  return [
    readPreamble(),
    "",
    "%-------------------------------------------",
    "%%%%%%  RESUME STARTS HERE  %%%%%%%%%%%%%%%%%%%%%%%%%%%%%%%%%%%%%%%%%",
    "",
    "\\begin{document}",
    "",
    renderHeading(store.profile),
    "",
    body,
    "",
    "%-------------------------------------------",
    "\\end{document}",
    "",
  ].join("\n");
}
