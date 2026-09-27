import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);

export class CompileError extends Error {}

export interface CompileResult {
  pdfPath: string;
  pages: number;
  logPath: string;
}

export function pdflatexAvailable(): boolean {
  try {
    return fs.existsSync("/usr/bin/pdflatex") || Boolean(process.env.RESGEN_PDFLATEX);
  } catch {
    return false;
  }
}

function pdflatexBin(): string {
  return process.env.RESGEN_PDFLATEX?.trim() || "pdflatex";
}

/** `Output written on resume.pdf (1 page, 51234 bytes).` */
function parsePages(logText: string): number {
  const m = logText.match(/Output written on .*?\((\d+) pages?/);
  return m?.[1] ? Number(m[1]) : 0;
}

/** Pulls the first real TeX error out of the log, which is otherwise 600 lines of noise. */
function firstTexError(logText: string): string {
  const lines = logText.split("\n");
  const index = lines.findIndex((l) => /^(!|.*:\d+:)/.test(l) && !l.startsWith("!  ==>"));
  if (index < 0) return logText.slice(-1200);
  return lines.slice(index, index + 12).join("\n");
}

/**
 * Compiles a .tex source to PDF with pdflatex. Runs twice so hyperref resolves
 * its references on the second pass, exactly as the original resume was built.
 */
export async function compilePdf(
  texSource: string,
  outputPdfPath: string,
  jobName = "resume",
): Promise<CompileResult> {
  if (!pdflatexAvailable()) {
    throw new CompileError(
      [
        "pdflatex was not found, so the PDF cannot be produced.",
        "Install TeX Live:",
        "",
        "  sudo apt install -y texlive-latex-base texlive-latex-recommended \\",
        "      texlive-latex-extra texlive-fonts-recommended texlive-fonts-extra texlive-lang-english",
        "",
        "The .tex file was still written — you can compile it on Overleaf in the meantime.",
      ].join("\n"),
    );
  }

  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "resgen-"));
  const texPath = path.join(workDir, `${jobName}.tex`);
  fs.writeFileSync(texPath, texSource, "utf8");

  const args = [
    "-interaction=nonstopmode",
    "-halt-on-error",
    "-file-line-error",
    `-jobname=${jobName}`,
    texPath,
  ];

  let logText = "";
  for (let pass = 0; pass < 2; pass++) {
    try {
      await run(pdflatexBin(), args, { cwd: workDir, maxBuffer: 16 * 1024 * 1024 });
    } catch {
      // pdflatex exits non-zero on error; the log carries the useful part.
    }
    const logPath = path.join(workDir, `${jobName}.log`);
    logText = fs.existsSync(logPath) ? fs.readFileSync(logPath, "utf8") : "";
    if (!fs.existsSync(path.join(workDir, `${jobName}.pdf`))) {
      const missing = logText.match(/File `([^']+)' not found/);
      const hint = missing?.[1]
        ? `\n\nA LaTeX package is missing: ${missing[1]}. Install texlive-fonts-extra (fontawesome5) and texlive-latex-extra (titlesec, enumitem).`
        : "";
      throw new CompileError(`pdflatex failed:\n${firstTexError(logText)}${hint}`);
    }
  }

  fs.mkdirSync(path.dirname(outputPdfPath), { recursive: true });
  fs.copyFileSync(path.join(workDir, `${jobName}.pdf`), outputPdfPath);
  const logOut = `${outputPdfPath.replace(/\.pdf$/, "")}.log`;
  fs.writeFileSync(logOut, logText, "utf8");
  fs.rmSync(workDir, { recursive: true, force: true });

  return { pdfPath: outputPdfPath, pages: parsePages(logText), logPath: logOut };
}
