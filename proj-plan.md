# Resume Generator CLI — Product Brief for Claude Code

You are building a product called **ResGen**: a command-line resume generator that produces targeted resumes while preserving my exact resume style.

## What this product is

ResGen is a personal CLI tool for generating job-specific resumes from my existing resume structure and data.

It should:
- Keep my resume’s original look and structure intact (same section flow, bullet count style, heading patterns, and overall format).
- Tailor content for a specific job description by selecting and rewording the most relevant projects, skills, achievements, and highlights from my data.
- Use a Cloudflare Worker as the remote source of truth for my resume skeleton and stored content blocks.

## Core product behavior

### 1) Targeted resume generation
Command intent:
- `resgen <job-description>`

Expected product outcome:
- Generate a resume customized to the provided job description.
- Preserve my base format and voice while swapping/prioritizing relevant content.
- Prioritize strongest matching projects, skills, and achievements.
- Avoid inventing facts; only use stored/approved data.

### 2) Project scanning from GitHub
Command intent:
- `resgen scan <github-repo>`

Expected product outcome:
- Analyze the repository to understand what the project does and what impact/skills it demonstrates.
- Convert that into resume-ready project details in my existing resume style.
- Save the resulting project entry/content into the worker-backed dataset in the same structural format as my resume.

### 3) Manual editing and pinning
Command intent:
- `resgen edit`

Expected product outcome:
- Let me review and update saved resume content.
- Let me “pin” preferred items (e.g., must-include projects/skills).
- Let me adjust priorities and wording preferences.

### 4) Add content to specific sections
Command intent examples:
- `resgen add education <education-entry-in-my-format>`
- (And similar `add` flows for other sections)

Expected product outcome:
- Allow appending new entries to resume sections using my style conventions.
- Validate structure so entries match the resume’s existing section format.

## Non-negotiable product requirements

- **Format fidelity first:** output must stay consistent with my resume’s established structure and style.
- **Content relevance:** generated resumes should clearly reflect job-description alignment.
- **Truthfulness:** do not fabricate achievements, tools, or impact.
- **User control:** I can override automation via edits, pins, and section-level additions.
- **Reusable memory:** scanned/added/edited content persists in the worker-backed store for future generations.

## Deliverable expectations

Claude Code should deliver:
- A working CLI product experience centered on `resgen` commands above.
- A reliable flow for storing and retrieving resume skeleton + entries from the Cloudflare Worker.
- A generation experience that feels personalized, repeatable, and easy to iterate.
- Clear user-facing command behavior aligned with this brief.

## Scope guardrails

- Focus on product behavior and user outcomes.
- Do not change the fundamental resume style template.
- Do not introduce unrelated features beyond generation, scan, edit, and add flows.

Build this as a practical personal productivity tool that helps me quickly produce high-quality, role-targeted resumes from my own verified content.
