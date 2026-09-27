import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * ResGen keeps *settings* on disk but never resume *data*: the worker is the
 * only source of truth for content. Precedence is env > config file > default.
 */
export const CONFIG_DIR = path.join(os.homedir(), ".resgen");
export const CONFIG_PATH = path.join(CONFIG_DIR, "config.json");

export type Provider = "claude-code" | "bedrock";

export const PROVIDERS: Provider[] = ["claude-code", "bedrock"];

export interface ResgenConfig {
  provider?: Provider;
  workerUrl?: string;
  token?: string;
  awsRegion?: string;
  model?: string;
  githubToken?: string;
  outDir?: string;
}

/** What a command may override per-run. `provider` arrives unvalidated from argv. */
export interface ConfigOverrides extends Omit<ResgenConfig, "provider"> {
  provider?: string;
}

export interface ResolvedConfig {
  provider: Provider;
  llmTimeoutMs: number;
  workerUrl: string;
  token: string;
  awsRegion: string;
  model: string;
  githubToken: string | null;
  outDir: string;
}

export const DEFAULT_PROVIDER: Provider = "claude-code";
export const DEFAULT_REGION = "us-east-1";
export const DEFAULT_LLM_TIMEOUT_MS = 10 * 60 * 1000;

/** Model ids differ by backend: Bedrock prefixes them, the CLI takes aliases. */
export const DEFAULT_MODEL: Record<Provider, string> = {
  "claude-code": "claude-opus-5",
  bedrock: "anthropic.claude-opus-5",
};

export function readConfigFile(): ResgenConfig {
  try {
    if (!fs.existsSync(CONFIG_PATH)) return {};
    return JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8")) as ResgenConfig;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(`Could not read ${CONFIG_PATH}: ${message}`);
  }
}

export function writeConfigFile(patch: ResgenConfig): ResgenConfig {
  fs.mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 });
  const merged = { ...readConfigFile(), ...patch };
  for (const key of Object.keys(merged) as Array<keyof ResgenConfig>) {
    if (merged[key] === undefined || merged[key] === "") delete merged[key];
  }
  fs.writeFileSync(CONFIG_PATH, `${JSON.stringify(merged, null, 2)}\n`, { mode: 0o600 });
  return merged;
}

export class ConfigError extends Error {}

export function resolveProvider(value: string | undefined): Provider {
  if (!value) return DEFAULT_PROVIDER;
  if ((PROVIDERS as string[]).includes(value)) return value as Provider;
  throw new ConfigError(`Unknown provider '${value}'. Expected one of: ${PROVIDERS.join(", ")}.`);
}

function pick(...values: Array<string | undefined>): string | undefined {
  for (const v of values) if (v && v.trim()) return v.trim();
  return undefined;
}

/**
 * Resolves everything the CLI needs to talk to the worker. Throws a ConfigError
 * naming the exact fix when the worker is not reachable-by-configuration —
 * there is deliberately no local fallback store.
 */
export function resolveConfig(overrides: ConfigOverrides = {}): ResolvedConfig {
  const file = readConfigFile();
  const env = process.env;

  const workerUrl = pick(overrides.workerUrl, env.RESGEN_WORKER_URL, file.workerUrl);
  const token = pick(overrides.token, env.RESGEN_TOKEN, file.token);

  if (!workerUrl) {
    throw new ConfigError(
      [
        "No worker URL configured. The Cloudflare Worker is ResGen's only store.",
        "",
        "  resgen config --worker-url https://resgen-store.<you>.workers.dev --token <secret>",
        "",
        "or export RESGEN_WORKER_URL and RESGEN_TOKEN.",
      ].join("\n"),
    );
  }
  if (!token) {
    throw new ConfigError(
      "No worker token configured. Set it with `resgen config --token <secret>` or export RESGEN_TOKEN.",
    );
  }

  const provider = resolveProvider(pick(overrides.provider, env.RESGEN_PROVIDER, file.provider));
  const timeoutRaw = pick(env.RESGEN_LLM_TIMEOUT_MS);
  const timeout = timeoutRaw ? Number(timeoutRaw) : Number.NaN;

  return {
    provider,
    llmTimeoutMs: Number.isFinite(timeout) && timeout > 0 ? timeout : DEFAULT_LLM_TIMEOUT_MS,
    workerUrl: workerUrl.replace(/\/+$/, ""),
    token,
    awsRegion: pick(overrides.awsRegion, env.AWS_REGION, env.AWS_DEFAULT_REGION, file.awsRegion) ?? DEFAULT_REGION,
    model: pick(overrides.model, env.RESGEN_MODEL, file.model) ?? DEFAULT_MODEL[provider],
    githubToken: pick(overrides.githubToken, env.GITHUB_TOKEN, env.GH_TOKEN, file.githubToken) ?? null,
    outDir: pick(overrides.outDir, env.RESGEN_OUT_DIR, file.outDir) ?? path.resolve(process.cwd(), "out"),
  };
}
