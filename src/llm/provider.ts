import type { z } from "zod";

export type Effort = "low" | "medium" | "high" | "xhigh" | "max";

export interface StructuredRequest<T extends z.ZodTypeAny> {
  system: string;
  user: string;
  schema: T;
  schemaName: string;
  /** Raised for tailoring (judgement-heavy), lowered for mechanical extraction. */
  effort?: Effort;
  maxTokens?: number;
}

/**
 * One structured completion. Both providers guarantee the returned value has
 * already been validated against `schema`, so nothing downstream has to defend
 * against a malformed model response.
 */
export interface LlmClient {
  /** Shown in logs, e.g. "Claude Code (claude-opus-5)". */
  readonly label: string;
  ask<T extends z.ZodTypeAny>(req: StructuredRequest<T>): Promise<z.infer<T>>;
}

export class LlmError extends Error {}
