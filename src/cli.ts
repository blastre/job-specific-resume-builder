#!/usr/bin/env node
import { Command } from "commander";
import pc from "picocolors";

import { addCommand } from "./commands/add.js";
import { configCommand } from "./commands/config.js";
import { editCommand } from "./commands/edit.js";
import { generateCommand } from "./commands/generate.js";
import { initCommand } from "./commands/init.js";
import { scanCommand } from "./commands/scan.js";
import { showCommand } from "./commands/show.js";
import { WorkerStore } from "./store/client.js";
import { SECTION_KEYS } from "./types.js";
import { resolveConfig } from "./util/config.js";
import { fatal, log } from "./util/log.js";
import { pdflatexAvailable } from "./render/compile.js";

const program = new Command();

program
  .name("resgen")
  .description(
    "Generate job-targeted resumes from your own verified content, in your own resume format.",
  )
  .version("1.0.0")
  .showHelpAfterError()
  .argument("[job-description...]", "the job description: literal text, a file path, @file, or - for stdin")
  .option("-n, --name <file>", "name the output files, e.g. --name acme-cv.pdf")
  .option("-o, --out <dir|file>", "output directory, or a full path ending in .pdf/.tex")
  .option("-m, --model <id>", "model id or alias, e.g. claude-opus-5 or sonnet")
  .option("--provider <name>", "claude-code (default) or bedrock")
  .option("--tex-only", "write the .tex without compiling a PDF")
  .option("--strict", "fail instead of repairing when a figure cannot be traced to stored content")
  .option("--print", "print the .tex to stdout instead of writing files")
  .option("--no-history", "do not record this run in the worker history")
  .action(async (parts: string[], options) => {
    if (parts.length === 0) {
      program.help();
      return;
    }
    await generateCommand(parts.join(" "), options);
  });

program
  .command("init")
  .description("seed the Cloudflare Worker store from your local seed file")
  .option("-f, --file <path>", "seed file (default ~/.resgen/seed.json)")
  .option("--force", "replace an existing store (the previous version is snapshotted)")
  .action(async (options) => initCommand(options));

program
  .command("scan")
  .description("analyse a GitHub repository and save it as a resume project entry")
  .argument("<repo>", "owner/repo or a github.com URL")
  .option("-y, --yes", "save without confirming")
  .option("--pin", "pin the resulting project")
  .option("--priority <n>", "priority 0-100")
  .option("--id <id>", "store id to use")
  .option("-m, --model <id>", "model id or alias")
  .option("--provider <name>", "claude-code (default) or bedrock")
  .option("--no-skills", "do not pool the repository's technologies into your skills")
  .option("--dry-run", "show the proposed entry without saving")
  .action(async (repo: string, options) => scanCommand(repo, options));

program
  .command("show")
  .alias("ls")
  .description("print the content currently stored in the worker")
  .argument("[target]", "a section name or an entry id; omit for everything")
  .option("--ids", "compact listing of ids, pins and priorities")
  .option("--json", "raw JSON, for piping into jq")
  .action(async (target: string | undefined, options) => showCommand(target, options));

program
  .command("edit")
  .description("review, reword, pin and prioritise your stored content")
  .option("-l, --list", "print the store and exit")
  .option("--pin <id...>", "pin entries")
  .option("--unpin <id...>", "unpin entries")
  .option("--priority <id=n...>", "set priority, e.g. proj-alpha=90")
  .option("--tag <id=a,b,c...>", "replace an entry's tags")
  .option("--delete <id...>", "delete entries")
  .action(async (options) => editCommand(options));

program
  .command("add")
  .description("append an entry to a section, written in your resume's format")
  .argument("<section>", `one of: ${SECTION_KEYS.join(", ")}`)
  .argument("<entry...>", "the entry, in your own words")
  .option("-y, --yes", "save without confirming")
  .option("--pin", "pin the new entry")
  .option("--priority <n>", "priority 0-100")
  .option("--id <id>", "store id to use")
  .option("--json", "treat the input as raw JSON rather than free text")
  .option("-m, --model <id>", "model id or alias")
  .option("--provider <name>", "claude-code (default) or bedrock")
  .action(async (section: string, entry: string[], options) => addCommand(section, entry, options));

program
  .command("config")
  .description("show or set ResGen settings")
  .option("--provider <name>", "model backend: claude-code (default) or bedrock")
  .option("--worker-url <url>", "Cloudflare Worker base URL")
  .option("--token <token>", "worker bearer token")
  .option("--aws-region <region>", "AWS region (bedrock provider only)")
  .option("--model <id>", "default model id or alias")
  .option("--github-token <token>", "GitHub PAT for scanning private repos")
  .option("--out-dir <dir>", "default output directory")
  .action(async (options) => configCommand(options));

program
  .command("status")
  .description("check the worker, the model configuration and the PDF toolchain")
  .action(async () => {
    const config = resolveConfig();
    console.log(pc.bold("ResGen status"));
    console.log(`  worker     ${config.workerUrl}`);
    const store = new WorkerStore(config);
    const health = await store.health();
    if (!health.seeded) {
      log.warn("The worker is reachable but holds no store. Run `resgen init`.");
    } else {
      const full = await store.get();
      log.ok(`store version ${health.version} · updated ${health.updatedAt}`);
      for (const key of SECTION_KEYS) {
        console.log(`  ${pc.dim(key.padEnd(11))} ${(full[key] as unknown[]).length}`);
      }
    }
    console.log(`  provider   ${config.provider}`);
    console.log(
      `  model      ${config.model}${config.provider === "bedrock" ? pc.dim(`  (${config.awsRegion})`) : ""}`,
    );
    console.log(`  github     ${config.githubToken ? "token set" : pc.dim("anonymous (60 req/hour)")}`);
    console.log(`  pdflatex   ${pdflatexAvailable() ? pc.green("available") : pc.yellow("missing — .tex only")}`);
    if (config.provider === "claude-code") {
      const probe = await claudeCliVersion();
      console.log(`  claude cli ${probe ? pc.green(probe) : pc.yellow("not found on PATH — set RESGEN_CLAUDE_BIN")}`);
    }
  });

program
  .command("history")
  .description("list past generations recorded in the worker")
  .action(async () => {
    const config = resolveConfig();
    const records = await new WorkerStore(config).history();
    if (records.length === 0) {
      log.info("No generations recorded yet.");
      return;
    }
    for (const r of records) {
      console.log(`${pc.dim(r.at)}  ${pc.bold(r.jobTitle)}  ${pc.dim(`store v${r.storeVersion}`)}`);
      const picks = Object.entries(r.selected)
        .filter(([, ids]) => ids.length > 0)
        .map(([section, ids]) => `${section}: ${ids.join(", ")}`)
        .join("  ");
      if (picks) console.log(`  ${pc.dim(picks)}`);
    }
  });

program.addHelpText(
  "after",
  `
${pc.bold("Examples")}
  ${pc.dim("$")} resgen "Senior ML Engineer — PyTorch, distributed training, MLOps"
  ${pc.dim("$")} resgen --acme-cv.pdf "Backend Engineer at Acme — Go, Postgres, Kubernetes"
  ${pc.dim("$")} resgen --name acme-cv @job.txt
  ${pc.dim("$")} resgen -o ~/Desktop/acme.pdf @job.txt
  ${pc.dim("$")} resgen @job.txt --strict
  ${pc.dim("$")} pbpaste | resgen -
  ${pc.dim("$")} resgen show
  ${pc.dim("$")} resgen show projects
  ${pc.dim("$")} resgen show --ids
  ${pc.dim("$")} resgen scan your-handle/your-project
  ${pc.dim("$")} resgen add education "M.Tech in CS, IIT Delhi, 2027-2029"
  ${pc.dim("$")} resgen edit --pin proj-alpha --priority proj-beta=85
  ${pc.dim("$")} resgen edit

${pc.bold("Setup")}
  1. ${pc.dim("cd worker && wrangler kv namespace create RESGEN_STORE")}  ${pc.dim("→ paste the id into worker/wrangler.toml")}
  2. ${pc.dim("wrangler secret put RESGEN_TOKEN --config worker/wrangler.toml")}
  3. ${pc.dim("npm run worker:deploy")}
  4. ${pc.dim("resgen config --worker-url https://job-specific-resume-builder.<you>.workers.dev --token <secret>")}
  5. ${pc.dim("cp data/seed.example.json ~/.resgen/seed.json")}  ${pc.dim("→ fill it in, then:")}  ${pc.dim("resgen init")}

${pc.bold("Model backend")}
  Default is your local Claude Code CLI — no API credentials needed.
  ${pc.dim("$")} resgen config --provider bedrock --aws-region us-east-1   ${pc.dim("# to use Amazon Bedrock instead")}

Sections for ${pc.bold("add")}: ${SECTION_KEYS.join(", ")}
`,
);

/** Best-effort probe so `status` can tell the user whether the CLI backend is usable. */
async function claudeCliVersion(): Promise<string | null> {
  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  const bin = process.env.RESGEN_CLAUDE_BIN ?? "claude";
  try {
    const { stdout } = await promisify(execFile)(bin, ["--version"], { timeout: 15000 });
    return stdout.trim() || bin;
  } catch {
    return null;
  }
}

/**
 * Lets `resgen --acme-cv.pdf "<job>"` work as a shorthand for `--name acme-cv.pdf`.
 * Only a flag that looks like a filename is rewritten; real options are left alone.
 */
function expandNameShorthand(argv: string[]): string[] {
  const declared = new Set(
    program.options.flatMap((o) => [o.long, o.short].filter((v): v is string => Boolean(v))),
  );
  return argv.flatMap((arg, i) => {
    if (i < 2 || !/^--[^\s=]+\.(pdf|tex)$/i.test(arg) || declared.has(arg)) return [arg];
    return ["--name", arg.slice(2)];
  });
}

async function main(): Promise<void> {
  try {
    await program.parseAsync(expandNameShorthand(process.argv));
  } catch (err) {
    if (err instanceof Error && err.name === "ExitPromptError") {
      log.info("Cancelled.");
      process.exit(130);
    }
    fatal(err);
  }
}

void main();
