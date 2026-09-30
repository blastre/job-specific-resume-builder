import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import pc from "picocolors";

import { WorkerStore } from "../store/client.js";
import { createClient } from "../llm/client.js";
import { applyTailoring, tailor } from "../llm/tailor.js";
import { renderResume } from "../render/latex.js";
import { compilePdf, pdflatexAvailable } from "../render/compile.js";
import { resolveConfig } from "../util/config.js";
import { log } from "../util/log.js";
import { entryLabel, SECTION_KEYS, type ResumeStore, type SectionKey } from "../types.js";

export interface GenerateOptions {
  name?: string;
  out?: string;
  model?: string;
  texOnly?: boolean;
  strict?: boolean;
  history?: boolean;
  print?: boolean;
}

function slug(text: string): string {
  return (
    text
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "")
      .slice(0, 48) || "resume"
  );
}

/**
 * Works out where the three output files go. Precedence:
 *   --name <file>          an explicit name, resolved against the output directory
 *   --out <dir/file.pdf>   a full path, when --out names a file rather than a folder
 *   otherwise              <name>_<role>, derived from the store and the job
 * The extension is stripped: one stem drives the .tex, .pdf and .json alike.
 */
export function resolveOutputStem(
  rawName: string | undefined,
  rawOut: string | undefined,
  outDir: string,
  fallbackStem: string,
): string {
  const stripExt = (v: string) => v.replace(/\.(pdf|tex|json)$/i, "");

  if (rawName !== undefined) {
    const cleaned = stripExt(rawName.trim());
    if (!cleaned || /[/\\]$/.test(cleaned)) {
      throw new Error(`--name needs a filename, got '${rawName}'.`);
    }
    // A name containing a separator is treated as a path, so `--name ~/cv/acme.pdf` works.
    return path.isAbsolute(cleaned) || cleaned.includes(path.sep)
      ? path.resolve(expandHome(cleaned))
      : path.join(outDir, cleaned);
  }

  if (rawOut && /\.(pdf|tex)$/i.test(rawOut)) {
    return path.resolve(expandHome(stripExt(rawOut.trim())));
  }

  return path.join(outDir, fallbackStem);
}

function expandHome(p: string): string {
  return p.startsWith("~/") ? path.join(process.env.HOME ?? "", p.slice(2)) : p;
}

/**
 * Removes the single least valuable entry, so an over-long resume can be walked
 * back down to its page ceiling. Order is deliberate: trailing projects go first
 * (the model ranks them, so the last is the weakest match), then trailing awards.
 * Pinned entries are never touched — those are user policy.
 */
export function trimOne(store: ResumeStore): { store: ResumeStore; what: string } | null {
  for (const section of ["projects", "awards"] as const) {
    const entries = store[section];
    for (let i = entries.length - 1; i >= 0; i--) {
      const entry = entries[i];
      if (!entry || entry.pinned) continue;
      const next = entries.filter((_, j) => j !== i);
      return {
        store: { ...store, [section]: next },
        what: `${entryLabel(section, entry)} (${section})`,
      };
    }
  }
  return null;
}

/**
 * Compiles, and if the result overruns the page ceiling, drops the weakest entry
 * and recompiles until it fits. Purely local — no further model calls.
 */
export async function compileToFit(
  store: ResumeStore,
  pdfPath: string,
  maxPages: number,
): Promise<{ store: ResumeStore; pages: number; pdfPath: string; dropped: string[] }> {
  let working = store;
  const dropped: string[] = [];
  for (let guard = 0; guard < 8; guard++) {
    const compiled = await compilePdf(renderResume(working), pdfPath, "resume");
    if (compiled.pages <= maxPages) {
      return { store: working, pages: compiled.pages, pdfPath: compiled.pdfPath, dropped };
    }
    const trimmed = trimOne(working);
    if (!trimmed) {
      return { store: working, pages: compiled.pages, pdfPath: compiled.pdfPath, dropped };
    }
    dropped.push(trimmed.what);
    working = trimmed.store;
  }
  const final = await compilePdf(renderResume(working), pdfPath, "resume");
  return { store: working, pages: final.pages, pdfPath: final.pdfPath, dropped };
}

/** `-` reads stdin, `@path` or an existing path reads a file, anything else is literal text. */
async function resolveJobDescription(input: string): Promise<string> {
  if (input === "-") {
    const chunks: Buffer[] = [];
    for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
    const text = Buffer.concat(chunks).toString("utf8").trim();
    if (!text) throw new Error("Nothing arrived on stdin.");
    return text;
  }
  const asPath = input.startsWith("@") ? input.slice(1) : input;
  if (asPath.length < 400 && fs.existsSync(asPath) && fs.statSync(asPath).isFile()) {
    const text = fs.readFileSync(asPath, "utf8").trim();
    if (!text) throw new Error(`${asPath} is empty.`);
    return text;
  }
  if (input.startsWith("@")) throw new Error(`No such file: ${asPath}`);
  return input.trim();
}

export async function generateCommand(
  jobDescriptionInput: string,
  options: GenerateOptions,
): Promise<void> {
  // When --out names a file we take the directory from it later, not here.
  const outIsFile = Boolean(options.out && /\.(pdf|tex)$/i.test(options.out));
  const config = resolveConfig({
    model: options.model,
    outDir: outIsFile ? undefined : options.out,
  });
  const jobDescription = await resolveJobDescription(jobDescriptionInput);

  if (jobDescription.length < 40) {
    log.warn("That job description is very short — tailoring quality tracks the detail you give it.");
  }

  const store = new WorkerStore(config);
  log.step(`Loading resume content from the worker`);
  const base = await store.get();
  log.info(`store version ${base.version} · updated ${base.updatedAt}`);

  const client = createClient(config);
  log.step(`Tailoring with ${client.label}`);
  const { result, catalogue } = await tailor(client, base, jobDescription);
  const applied = applyTailoring(base, result, catalogue, options.strict ?? false);

  log.blank();
  console.log(pc.bold(`  ${result.roleLabel}`));
  console.log(pc.dim(`  ${result.rationale}`));
  log.blank();

  const selections: Record<string, string[]> = {};
  for (const key of SECTION_KEYS) {
    const entries = applied.store[key];
    selections[key] = entries.map((e) => e.id);
    if (entries.length === 0) continue;
    const labels = entries.map((e) => entryLabel(key as SectionKey, e));
    console.log(`  ${pc.cyan(key.padEnd(11))} ${labels.join(pc.dim(" · "))}`);
  }
  if (result.omitted.length > 0) {
    console.log(`  ${pc.dim("omitted".padEnd(11))} ${pc.dim(result.omitted.join(", "))}`);
  }
  log.blank();

  if (applied.repaired > 0) {
    log.warn(
      `${applied.repaired} bullet(s) contained a figure not found in your stored content; ` +
        "the original wording was restored. Run with --strict to fail instead.",
    );
  }
  const termIssues = applied.issues.filter((i) => i.kind === "term");
  if (termIssues.length > 0) {
    log.warn("Terms in the output that do not appear in the source entry — check these read true:");
    for (const issue of termIssues.slice(0, 8)) {
      console.log(`    ${pc.yellow(issue.token)} ${pc.dim(`in ${issue.entryId}`)}`);
    }
  }

  if (options.print) {
    console.log(renderResume(applied.store));
    return;
  }

  const stemPath = resolveOutputStem(
    options.name,
    options.out,
    config.outDir,
    `${slug(base.profile.name)}_${slug(result.roleLabel)}`,
  );
  fs.mkdirSync(path.dirname(stemPath), { recursive: true });
  const texPath = `${stemPath}.tex`;
  const jsonPath = `${stemPath}.json`;

  // Compile first when we can, so the .tex written to disk is the one that fit.
  let finalStore = applied.store;
  let compiled: { pages: number; pdfPath: string; dropped: string[] } | null = null;
  if (!options.texOnly && pdflatexAvailable()) {
    log.step("Compiling with pdflatex");
    const fitted = await compileToFit(applied.store, `${stemPath}.pdf`, base.style.maxPages);
    finalStore = fitted.store;
    compiled = { pages: fitted.pages, pdfPath: fitted.pdfPath, dropped: fitted.dropped };
  }

  const tex = renderResume(finalStore);
  fs.writeFileSync(texPath, tex, "utf8");
  fs.writeFileSync(
    jsonPath,
    `${JSON.stringify({ roleLabel: result.roleLabel, rationale: result.rationale, jobDescription, selections, resume: applied.store }, null, 2)}\n`,
    "utf8",
  );
  log.ok(`LaTeX  ${texPath}`);

  const outputs = [texPath, jsonPath];
  if (!options.texOnly && !pdflatexAvailable()) {
    log.warn("pdflatex is not installed — wrote the .tex only. Compile it on Overleaf, or:");
    log.info(
      "sudo apt install -y texlive-latex-base texlive-latex-recommended texlive-latex-extra texlive-fonts-recommended texlive-fonts-extra texlive-lang-english",
    );
  } else if (compiled) {
    outputs.push(compiled.pdfPath);
    log.ok(
      `PDF    ${compiled.pdfPath}${pc.dim(`  (${compiled.pages} page${compiled.pages === 1 ? "" : "s"})`)}`,
    );
    if (compiled.dropped.length > 0) {
      log.warn(
        `Dropped to fit ${base.style.maxPages} page(s): ${compiled.dropped.join(", ")}. ` +
          "Pin an entry to protect it, or raise maxPages with `resgen edit`.",
      );
    }
    if (compiled.pages > base.style.maxPages) {
      log.warn(
        `Still ${compiled.pages} pages with nothing left to trim. Shorten a bullet with \`resgen edit\`.`,
      );
    }
  }

  if (options.history !== false) {
    try {
      await store.recordGeneration({
        jobTitle: result.roleLabel,
        jobDigest: crypto.createHash("sha256").update(jobDescription).digest("hex").slice(0, 12),
        storeVersion: base.version,
        selected: selections,
        outputs: outputs.map((o) => path.basename(o)),
      });
    } catch (err) {
      log.warn(`Could not record this run in the worker history: ${err instanceof Error ? err.message : err}`);
    }
  }
}
