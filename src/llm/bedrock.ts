import { AnthropicBedrockMantle } from "@anthropic-ai/bedrock-sdk";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import type { z } from "zod";

import { LlmError, type LlmClient, type StructuredRequest } from "./provider.js";

/**
 * Claude on Amazon Bedrock. Uses `messages.parse` with a zod-derived JSON schema
 * so the response is shape-guaranteed before it reaches the renderer.
 */
export class BedrockClient implements LlmClient {
  readonly label: string;
  private readonly client: AnthropicBedrockMantle;

  constructor(
    private readonly model: string,
    awsRegion: string,
  ) {
    this.client = new AnthropicBedrockMantle({ awsRegion });
    this.label = `Bedrock (${model}, ${awsRegion})`;
  }

  async ask<T extends z.ZodTypeAny>(req: StructuredRequest<T>): Promise<z.infer<T>> {
    try {
      const response = await this.client.messages.parse({
        model: this.model,
        max_tokens: req.maxTokens ?? 16000,
        thinking: { type: "adaptive" },
        output_config: {
          effort: req.effort ?? "high",
          format: zodOutputFormat(req.schema),
        },
        system: req.system,
        messages: [{ role: "user", content: req.user }],
      });

      if (response.stop_reason === "max_tokens") {
        throw new LlmError(
          "The model hit the output ceiling before finishing. Re-run with fewer stored entries, or raise --max-tokens.",
        );
      }
      if (response.parsed_output == null) {
        throw new LlmError("The model returned output that did not match the expected schema.");
      }
      return response.parsed_output as z.infer<T>;
    } catch (err) {
      throw wrapBedrockError(err);
    }
  }
}

/** Turns the common AWS/Bedrock setup failures into an instruction, not a stack trace. */
function wrapBedrockError(err: unknown): Error {
  if (err instanceof LlmError) return err;
  const message = err instanceof Error ? err.message : String(err);

  if (/could not load credentials|credential|CredentialsProviderError/i.test(message)) {
    return new LlmError(
      [
        "AWS credentials were not found for Bedrock.",
        "Set AWS_ACCESS_KEY_ID / AWS_SECRET_ACCESS_KEY (and AWS_SESSION_TOKEN if temporary),",
        "or run `aws configure`, or set AWS_PROFILE.",
        "",
        "Or switch to the local Claude Code CLI: resgen config --provider claude-code",
      ].join("\n"),
    );
  }
  if (/AccessDenied|not authorized|UnrecognizedClient/i.test(message)) {
    return new LlmError(
      `Bedrock rejected the request: ${message}\n` +
        "Check the IAM policy allows bedrock:InvokeModel, and that model access is enabled in the Bedrock console for your region.",
    );
  }
  if (/ValidationException|ResourceNotFound|model.*not.*found/i.test(message)) {
    return new LlmError(
      `Bedrock did not accept the model id. ${message}\n` +
        "Bedrock ids are prefixed, e.g. `anthropic.claude-opus-5`. Set one with `resgen config --model <id>`.",
    );
  }
  if (/ThrottlingException|TooManyRequests|429/i.test(message)) {
    return new LlmError(`Bedrock throttled the request. Wait and retry.\n${message}`);
  }
  return new LlmError(message);
}
