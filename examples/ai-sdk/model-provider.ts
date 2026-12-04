/**
 * Picks the model behind the "research" alias from the environment.
 *
 *   ANTHROPIC_API_KEY=...                       Claude via @ai-sdk/anthropic (default model claude-opus-5-5)
 *   AI_SDK_BASE_URL=... AI_SDK_MODEL=...        any OpenAI-compatible endpoint (AI_SDK_API_KEY for its key)
 *
 * Model calls run in the worker's `invokeModel` activity, so credentials stay
 * in the worker environment and never enter workflow history.
 */
import { customProvider, type LanguageModel } from "ai";
import { createAnthropic } from "@ai-sdk/anthropic";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import type { ProviderV4 } from "@ai-sdk/provider";

export function modelFromEnv(env: NodeJS.ProcessEnv = process.env): { model: LanguageModel; description: string } {
  if (env.AI_SDK_BASE_URL) {
    const modelId = env.AI_SDK_MODEL;
    if (!modelId) throw new Error("AI_SDK_MODEL is required with AI_SDK_BASE_URL");
    const provider = createOpenAICompatible({ name: "openai-compatible", baseURL: env.AI_SDK_BASE_URL, apiKey: env.AI_SDK_API_KEY });
    return { model: provider.chatModel(modelId), description: `${modelId} at ${new URL(env.AI_SDK_BASE_URL).host}` };
  }
  const modelId = env.AI_SDK_MODEL ?? "claude-opus-5-5";
  // Reads ANTHROPIC_API_KEY. ANTHROPIC_BASE_URL is ignored on purpose: set AI_SDK_ANTHROPIC_BASE_URL to override.
  const anthropic = createAnthropic({ baseURL: env.AI_SDK_ANTHROPIC_BASE_URL });
  return { model: anthropic(modelId), description: `${modelId} via Anthropic` };
}

/** The provider the AiSdkPlugin serves: the alias "research" maps to `model`. */
export function researchProvider(model: LanguageModel): ProviderV4 {
  return customProvider({ languageModels: { research: model } }) as unknown as ProviderV4;
}
