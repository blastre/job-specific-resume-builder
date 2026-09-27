import pc from "picocolors";

import {
  CONFIG_PATH,
  DEFAULT_MODEL,
  DEFAULT_PROVIDER,
  DEFAULT_REGION,
  PROVIDERS,
  readConfigFile,
  resolveProvider,
  writeConfigFile,
  type ResgenConfig,
} from "../util/config.js";
import { log } from "../util/log.js";

function mask(value: string | undefined): string {
  if (!value) return pc.dim("(unset)");
  return value.length <= 8 ? pc.dim("********") : `${pc.dim("…")}${value.slice(-4)}`;
}

export interface ConfigOptions {
  provider?: string;
  workerUrl?: string;
  token?: string;
  awsRegion?: string;
  model?: string;
  githubToken?: string;
  outDir?: string;
  show?: boolean;
}

export async function configCommand(options: ConfigOptions): Promise<void> {
  const patch: ResgenConfig = {};
  for (const key of ["workerUrl", "token", "awsRegion", "model", "githubToken", "outDir"] as const) {
    const value = options[key];
    if (value !== undefined) patch[key] = value;
  }
  if (options.provider !== undefined) patch.provider = resolveProvider(options.provider);

  if (Object.keys(patch).length > 0) {
    writeConfigFile(patch);
    log.ok(`Saved ${Object.keys(patch).join(", ")} to ${CONFIG_PATH}`);
    log.blank();
  }

  const file = readConfigFile();
  const env = process.env;
  const provider = file.provider ?? DEFAULT_PROVIDER;
  const rows: Array<[string, string, string]> = [
    ["provider", `${provider}${file.provider ? "" : pc.dim("  (default)")}`, env.RESGEN_PROVIDER ? "RESGEN_PROVIDER" : ""],
    ["worker url", file.workerUrl ?? pc.dim("(unset)"), env.RESGEN_WORKER_URL ? "RESGEN_WORKER_URL" : ""],
    ["worker token", mask(file.token), env.RESGEN_TOKEN ? "RESGEN_TOKEN" : ""],
    ["aws region", file.awsRegion ?? pc.dim(`(default ${DEFAULT_REGION})`), env.AWS_REGION ? "AWS_REGION" : ""],
    ["model", file.model ?? pc.dim(`(default ${DEFAULT_MODEL[provider]})`), env.RESGEN_MODEL ? "RESGEN_MODEL" : ""],
    ["github token", mask(file.githubToken), env.GITHUB_TOKEN ? "GITHUB_TOKEN" : ""],
    ["output dir", file.outDir ?? pc.dim("(default ./out)"), env.RESGEN_OUT_DIR ? "RESGEN_OUT_DIR" : ""],
  ];

  console.log(pc.bold("ResGen configuration"));
  console.log(pc.dim(`  file: ${CONFIG_PATH}`));
  log.blank();
  for (const [label, value, override] of rows) {
    const suffix = override ? pc.yellow(`  ← overridden by $${override}`) : "";
    console.log(`  ${label.padEnd(14)} ${value}${suffix}`);
  }
  log.blank();
  log.blank();
  console.log(pc.dim(`  providers: ${PROVIDERS.join(", ")}`));
  console.log(
    pc.dim(
      provider === "claude-code"
        ? "  claude-code shells out to your local Claude Code CLI — no separate API credentials needed."
        : "  bedrock uses the standard AWS credential chain (env, ~/.aws, or instance role).",
    ),
  );
}
