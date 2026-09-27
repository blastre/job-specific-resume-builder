import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { z } from "zod";

import { LlmError, type LlmClient, type StructuredRequest } from "./provider.js";

/** The subset of the `claude -p --output-format json` envelope ResGen relies on. */
interface ResultEnvelope {
  type?: string;
  subtype?: string;
  is_error?: boolean;
  result?: string;
  structured_output?: unknown;
  total_cost_usd?: number;
  num_turns?: number;
  permission_denials?: unknown[];
}

export interface ClaudeCodeOptions {
  /** Model alias or full name, e.g. "opus" or "claude-opus-5". */
  model?: string;
  /** Path to the CLI. Defaults to `claude` on PATH. */
  bin?: string;
  timeoutMs?: number;
}

const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000;

/**
 * Runs the locally installed Claude Code CLI as a one-shot, non-interactive
 * worker. This is the default provider: it reuses the machine's existing Claude
 * authentication, so ResGen needs no separate API credentials.
 *
 * The subprocess is deliberately inert — all tools are disabled and MCP servers
 * are skipped — so it can only read the prompt and answer. Structured output is
 * enforced by the CLI itself via `--json-schema`.
 */
export class ClaudeCodeClient implements LlmClient {
  readonly label: string;
  private readonly bin: string;
  private readonly model: string | undefined;
  private readonly timeoutMs: number;

  constructor(options: ClaudeCodeOptions = {}) {
    this.bin = options.bin ?? process.env.RESGEN_CLAUDE_BIN ?? "claude";
    this.model = options.model;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.label = `Claude Code (${this.model ?? "default model"})`;
  }

  async ask<T extends z.ZodTypeAny>(req: StructuredRequest<T>): Promise<z.infer<T>> {
    const schema = toJsonSchema(req.schema);

    const args = [
      "--print",
      "--output-format",
      "json",
      "--json-schema",
      JSON.stringify(schema),
      "--system-prompt",
      req.system,
      // Nothing here needs tools or MCP; keeping them off makes the call fast,
      // cheap and incapable of touching the filesystem.
      "--tools",
      "",
      "--strict-mcp-config",
    ];
    if (this.model) args.push("--model", this.model);
    if (req.effort) args.push("--effort", req.effort);

    const envelope = await this.run(args, req.user);

    const raw =
      envelope.structured_output !== undefined
        ? envelope.structured_output
        : parseResultText(envelope.result);

    const parsed = req.schema.safeParse(raw);
    if (!parsed.success) {
      throw new LlmError(
        `Claude Code returned output that does not satisfy the ${req.schemaName} schema:\n` +
          parsed.error.issues
            .slice(0, 8)
            .map((i) => `  - ${i.path.map(String).join(".") || "(root)"}: ${i.message}`)
            .join("\n"),
      );
    }
    return parsed.data as z.infer<T>;
  }

  private run(args: string[], stdin: string): Promise<ResultEnvelope> {
    // Run outside the project so the subprocess does not auto-load this repo's
    // CLAUDE.md or settings into its context.
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "resgen-llm-"));

    return new Promise((resolve, reject) => {
      let child;
      try {
        child = spawn(this.bin, args, {
          cwd,
          stdio: ["pipe", "pipe", "pipe"],
          env: { ...process.env, CLAUDE_CODE_ENTRYPOINT: "resgen" },
        });
      } catch (err) {
        fs.rmSync(cwd, { recursive: true, force: true });
        reject(notInstalled(this.bin, err));
        return;
      }

      let stdout = "";
      let stderr = "";
      let settled = false;

      const finish = (fn: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        fs.rmSync(cwd, { recursive: true, force: true });
        fn();
      };

      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        finish(() =>
          reject(
            new LlmError(
              `Claude Code did not answer within ${Math.round(this.timeoutMs / 1000)}s. ` +
                "Raise the limit with RESGEN_LLM_TIMEOUT_MS, or lower --effort.",
            ),
          ),
        );
      }, this.timeoutMs);

      child.stdout.on("data", (d: Buffer) => {
        stdout += d.toString();
      });
      child.stderr.on("data", (d: Buffer) => {
        stderr += d.toString();
      });

      child.on("error", (err: NodeJS.ErrnoException) => {
        finish(() => reject(notInstalled(this.bin, err)));
      });

      child.on("close", (code) => {
        finish(() => {
          const envelope = readEnvelope(stdout);
          if (!envelope) {
            reject(
              new LlmError(
                `Claude Code exited with code ${code} and no parsable result.\n` +
                  (stderr.trim() || stdout.trim() || "(no output)").slice(0, 1200),
              ),
            );
            return;
          }
          if (envelope.is_error || envelope.subtype !== "success") {
            reject(
              new LlmError(
                `Claude Code reported an error (${envelope.subtype ?? "unknown"}): ` +
                  (envelope.result ?? stderr.trim() ?? "no detail").slice(0, 1200),
              ),
            );
            return;
          }
          resolve(envelope);
        });
      });

      child.stdin.on("error", () => {
        /* the child may exit before the prompt is fully flushed; `close` reports it */
      });
      child.stdin.end(stdin, "utf8");
    });
  }
}

function notInstalled(bin: string, err: unknown): Error {
  const code = (err as NodeJS.ErrnoException)?.code;
  if (code === "ENOENT") {
    return new LlmError(
      [
        `Could not run '${bin}'. ResGen uses your local Claude Code CLI as its model provider.`,
        "",
        "Install it, point RESGEN_CLAUDE_BIN at the binary, or switch provider:",
        "  resgen config --provider bedrock",
      ].join("\n"),
    );
  }
  return new LlmError(`Could not run '${bin}': ${err instanceof Error ? err.message : String(err)}`);
}

/** The CLI prints one JSON object; be tolerant of any banner lines around it. */
function readEnvelope(stdout: string): ResultEnvelope | null {
  const trimmed = stdout.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed) as ResultEnvelope;
  } catch {
    /* fall through to a line scan */
  }
  for (const line of trimmed.split("\n").reverse()) {
    const candidate = line.trim();
    if (!candidate.startsWith("{")) continue;
    try {
      const parsed = JSON.parse(candidate) as ResultEnvelope;
      if (parsed.type === "result" || parsed.result !== undefined) return parsed;
    } catch {
      /* not this line */
    }
  }
  return null;
}

/** Fallback when the CLI returns the payload as text rather than structured_output. */
function parseResultText(result: string | undefined): unknown {
  if (!result) throw new LlmError("Claude Code returned an empty result.");
  const fenced = result.match(/```(?:json)?\s*([\s\S]*?)```/);
  const body = (fenced?.[1] ?? result).trim();
  try {
    return JSON.parse(body);
  } catch {
    throw new LlmError(`Claude Code did not return JSON:\n${body.slice(0, 800)}`);
  }
}

/** zod -> JSON Schema, minus the `$schema` key the CLI does not need. */
function toJsonSchema(schema: z.ZodTypeAny): Record<string, unknown> {
  const generated = z.toJSONSchema(schema, { io: "output" }) as Record<string, unknown>;
  const { $schema: _dropped, ...rest } = generated;
  return rest;
}
