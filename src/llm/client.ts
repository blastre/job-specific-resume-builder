import type { ResolvedConfig } from "../util/config.js";
import { BedrockClient } from "./bedrock.js";
import { ClaudeCodeClient } from "./claudeCode.js";
import type { LlmClient } from "./provider.js";

export { LlmError, type LlmClient, type StructuredRequest, type Effort } from "./provider.js";

/**
 * Picks the model backend. `claude-code` is the default: it shells out to the
 * locally installed CLI and therefore needs no separate API credentials.
 */
export function createClient(config: ResolvedConfig): LlmClient {
  if (config.provider === "bedrock") {
    return new BedrockClient(config.model, config.awsRegion);
  }
  return new ClaudeCodeClient({
    model: config.model,
    timeoutMs: config.llmTimeoutMs,
  });
}
