import type { ModelsSimpleStreamOptions } from "@earendil-works/pi-ai";
import { z } from "zod";
import { isAstraCodexModel } from "./codex-catalog.js";

export const codexServiceTiers = ["default", "priority"] as const;
export type CodexServiceTier = (typeof codexServiceTiers)[number];

interface CodexStreamOptions extends ModelsSimpleStreamOptions {
  serviceTier?: string;
}

/** Pi streamSimple omits serviceTier in buildBaseOptions; preserve the requested tier for Astra models. */
export function withAstraServiceTier(
  model: { id: string; provider: string },
  options: CodexStreamOptions,
): CodexStreamOptions {
  const serviceTier = options.serviceTier;
  if (model.provider !== "openai-codex" || !isAstraCodexModel(model.id) || serviceTier === undefined) return options;
  return {
    ...options,
    onPayload: async (payload, payloadModel) => {
      const request = { ...z.record(z.string(), z.unknown()).parse(payload), service_tier: serviceTier };
      const result = await options.onPayload?.(request, payloadModel);
      return { ...z.record(z.string(), z.unknown()).parse(result ?? request), service_tier: serviceTier };
    },
  };
}
