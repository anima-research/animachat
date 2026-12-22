import {
  Message,
  Conversation,
  Model,
  ModelSettings,
  Participant,
  GrantUsageDetails,
  GrantTokenUsage,
  ChannelTokens,
  CachePricingMultipliers,
  DEFAULT_ANTHROPIC_CACHE_MULTIPLIERS,
} from '@deprecated-claude/shared';
import { ContextManager } from './context-manager.js';
import { InferenceService } from './inference.js';
import { ContextWindow } from './context-strategies.js';
import { Logger } from '../utils/logger.js';
import { ConfigLoader } from '../config/loader.js';
import { getOpenRouterPricing, tryRefreshOpenRouterCache } from './pricing-cache.js';

// Custom error type for pricing issues
export class PricingNotConfiguredError extends Error {
  constructor(public modelId: string, public provider: string, public providerModelId?: string) {
    super(`Pricing not configured for model "${modelId}" (provider: ${provider}, providerModelId: ${providerModelId || 'none'})`);
    this.name = 'PricingNotConfiguredError';
  }
}

interface CacheMetrics {
  conversationId: string;
  participantId?: string;
  timestamp: Date;
  provider: string;
  model: string;
  cacheHit: boolean;
  inputTokens: number;
  cachedTokens: number;
  outputTokens: number;
  estimatedCostSaved: number;
}

/**
 * Per-channel cost breakdown for one provider API call.
 *
 * Each cache/thinking channel has its own multiplier on the base input/output price.
 * `inputCost` and `outputCost` are kept as aggregates for display callers that still
 * expect the flat input/output split.
 */
type CostBreakdown = {
  freshInputCost: number;
  cacheCreationCost: number;
  cacheReadCost: number;
  thinkingCost: number;
  // Aggregates (for backward-compat display paths)
  inputCost: number;   // = freshInputCost + cacheCreationCost + cacheReadCost
  outputCost: number;  // = output·outputPrice + thinkingCost
  totalCost: number;
  // Rates used (for grants + drift detection)
  inputPrice: number;
  outputPrice: number;
  cacheMultipliers: Required<CachePricingMultipliers>;
};

// ============================================================================
// ⚠️ AUTHORITATIVE PRICING SOURCE - Update here when prices change!
// ============================================================================
// This is the single source of truth for Anthropic model pricing
// Used for: UI metrics, cost calculations, savings display
// 
// Note: anthropic.ts and openrouter.ts have their own pricing tables
// but those are ONLY for console logging. Update those optionally for
// accurate log messages, but UI always uses THIS table.
//
// Update when:
// - Anthropic changes pricing
// - New models are released
// - Provider model IDs change
// ============================================================================

const INPUT_PRICING_PER_MILLION: Record<string, number> = {
  // Claude 5.x models (2026) - by providerModelId
  'claude-opus-5-6': 4.00,
  'claude-sonnet-5-6': 2.00,
  'claude-opus-5-5': 4.00,
  'claude-opus-5': 5.00,
  'claude-fable-5': 10.00,
  'claude-fable-5-1': 10.00,
  'claude-fable-5-2': 8.00,
  // Claude 4.x models (2025) - by providerModelId
  'claude-opus-4-8': 5.00,
  'claude-opus-4-7': 5.00,
  'claude-opus-4-6': 5.00,
  'claude-sonnet-4-6': 3.00,
  'claude-opus-4-5-20251101': 5.00,
  'claude-opus-4-1-20250805': 15.00,
  'claude-opus-4-20250514': 15.00,
  'claude-sonnet-4-5-20250929': 3.00,
  'claude-sonnet-4-20250514': 3.00,
  'claude-haiku-4-5-20251001': 0.80,
  
  // Claude 3.x models - by providerModelId
  'claude-3-7-sonnet-20250219': 3.00,
  'claude-3-5-sonnet-20241022': 3.00,
  'claude-3-5-sonnet-20240620': 3.00,
  'claude-3-5-haiku-20241022': 0.80,
  'claude-3-opus-20240229': 15.00,
  'claude-3-sonnet-20240229': 3.00,
  'claude-3-haiku-20240307': 0.25,
  
  // Shorthand model IDs (for backwards compatibility / fallback)
  'claude-opus-4.8': 5.00,
  'claude-opus-4.7': 5.00,
  'claude-opus-4.6': 5.00,
  'claude-sonnet-4.6': 3.00,
  'claude-opus-4.5': 5.00,
  'claude-opus-4.1': 15.00,
  'claude-opus-4': 15.00,
  'claude-sonnet-4.5': 3.00,
  'claude-sonnet-4': 3.00,
  'claude-haiku-4.5': 0.80,
  'claude-3.7-sonnet': 3.00,
  'claude-3.5-sonnet': 3.00,
  'claude-3.5-haiku': 0.80,
  'claude-3-opus': 15.00,
  'claude-3-sonnet': 3.00,
  'claude-3-haiku': 0.25,
  
  // Bedrock model IDs (shorthand)
  'claude-3-opus-bedrock': 15.00,
  'claude-3-sonnet-bedrock': 3.00,
  'claude-3-haiku-bedrock': 0.25,
  'claude-3.5-sonnet-bedrock': 3.00,
  'claude-3.6-sonnet-bedrock': 3.00,
  'claude-3.5-haiku-bedrock': 0.80,
  
  // Bedrock providerModelId format (anthropic.model-version:variant)
  'us.anthropic.claude-3-7-sonnet-20250219-v1:0': 3.00,
  'anthropic.claude-3-5-sonnet-20241022-v2:0': 3.00,
  'anthropic.claude-3-5-sonnet-20240620-v1:0': 3.00,
  'us.anthropic.claude-3-5-haiku-20241022-v1:0': 0.80,
  'anthropic.claude-3-opus-20240229-v1:0': 15.00,
  'anthropic.claude-3-sonnet-20240229-v1:0': 3.00,
  'anthropic.claude-3-haiku-20240307-v1:0': 0.25,
  
  // OpenRouter model IDs (anthropic/*)
  'anthropic/claude-opus-4-7': 5.00,
  'anthropic/claude-opus-4-6': 5.00,
  'anthropic/claude-sonnet-4-6': 3.00,
  'anthropic/claude-opus-4.5': 5.00,
  'anthropic/claude-sonnet-4': 3.00,
  'anthropic/claude-3.5-sonnet': 3.00,
  'anthropic/claude-3.5-sonnet:beta': 3.00,
  'anthropic/claude-3-opus': 15.00,
  'anthropic/claude-3-sonnet': 3.00,
  'anthropic/claude-3-haiku': 0.25,
  
  // Google Gemini models (direct API) - pricing as of Dec 2025
  // Gemini 2.5 Flash
  'gemini-2.5-flash-preview-05-20': 0.15,
  'gemini-2.5-flash': 0.15,
  'gemini-2.5-flash-image': 0.15, // Image-capable variant
  
  // Gemini 2.5 Pro
  'gemini-2.5-pro-preview-05-06': 1.25,
  'gemini-2.5-pro': 1.25,
  
  // Gemini 3 Pro (preview pricing, may change)
  'gemini-3.1-pro-preview': 1.25,
  'gemini-3.1-pro-text': 1.25,
  'gemini-3-pro-preview': 1.25,
  'gemini-3-pro-image-preview': 1.25,
  
  // Shorthand Gemini IDs
  'gemini-2.5-flash-imagegen': 0.15,
  'gemini-2.5-flash-image-imagegen': 0.15,
  'gemini-3-pro-imagegen': 1.25,

  // OpenAI models (via OpenRouter)
  'openai/gpt-5.4': 2.00,
  'gpt-5.4-openrouter': 2.00,
};

const OUTPUT_PRICING_PER_MILLION: Record<string, number> = {
  // Claude 5.x models (2026) - by providerModelId
  'claude-opus-5-6': 20.00,
  'claude-sonnet-5-6': 10.00,
  'claude-opus-5-5': 20.00,
  'claude-opus-5': 25.00,
  'claude-fable-5': 50.00,
  'claude-fable-5-1': 50.00,
  'claude-fable-5-2': 40.00,
  // Claude 4.x models (2025) - by providerModelId
  'claude-opus-4-8': 25.00,
  'claude-opus-4-7': 25.00,
  'claude-opus-4-6': 25.00,
  'claude-sonnet-4-6': 15.00,
  'claude-opus-4-5-20251101': 25.00,
  'claude-opus-4-1-20250805': 75.00,
  'claude-opus-4-20250514': 75.00,
  'claude-sonnet-4-5-20250929': 15.00,
  'claude-sonnet-4-20250514': 15.00,
  'claude-haiku-4-5-20251001': 4.00,
  
  // Claude 3.x models - by providerModelId
  'claude-3-7-sonnet-20250219': 15.00,
  'claude-3-5-sonnet-20241022': 15.00,
  'claude-3-5-sonnet-20240620': 15.00,
  'claude-3-5-haiku-20241022': 4.00,
  'claude-3-opus-20240229': 75.00,
  'claude-3-sonnet-20240229': 15.00,
  'claude-3-haiku-20240307': 1.25,
  
  // Shorthand model IDs (for backwards compatibility / fallback)
  'claude-opus-4.8': 25.00,
  'claude-opus-4.7': 25.00,
  'claude-opus-4.6': 25.00,
  'claude-sonnet-4.6': 15.00,
  'claude-opus-4.5': 25.00,
  'claude-opus-4.1': 75.00,
  'claude-opus-4': 75.00,
  'claude-sonnet-4.5': 15.00,
  'claude-sonnet-4': 15.00,
  'claude-haiku-4.5': 4.00,
  'claude-3.7-sonnet': 15.00,
  'claude-3.5-sonnet': 15.00,
  'claude-3.5-haiku': 4.00,
  'claude-3-opus': 75.00,
  'claude-3-sonnet': 15.00,
  'claude-3-haiku': 1.25,
  
  // Bedrock model IDs (shorthand)
  'claude-3-opus-bedrock': 75.00,
  'claude-3-sonnet-bedrock': 45.00, // legacy pricing because of the deprecation
  'claude-3-haiku-bedrock': 1.25,
  'claude-3.5-sonnet-bedrock': 15.00,
  'claude-3.6-sonnet-bedrock': 15.00,
  'claude-3.5-haiku-bedrock': 4.00,
  
  // Bedrock providerModelId format (anthropic.model-version:variant)
  'us.anthropic.claude-3-7-sonnet-20250219-v1:0': 15.00,
  'anthropic.claude-3-5-sonnet-20241022-v2:0': 15.00,
  'anthropic.claude-3-5-sonnet-20240620-v1:0': 15.00,
  'us.anthropic.claude-3-5-haiku-20241022-v1:0': 4.00,
  'anthropic.claude-3-opus-20240229-v1:0': 75.00,
  'anthropic.claude-3-sonnet-20240229-v1:0': 15.00,
  'anthropic.claude-3-haiku-20240307-v1:0': 1.25,
  
  // OpenRouter model IDs (anthropic/*)
  'anthropic/claude-opus-4-7': 25.00,
  'anthropic/claude-opus-4-6': 25.00,
  'anthropic/claude-sonnet-4-6': 15.00,
  'anthropic/claude-opus-4.5': 25.00,
  'anthropic/claude-sonnet-4': 15.00,
  'anthropic/claude-3.5-sonnet': 15.00,
  'anthropic/claude-3.5-sonnet:beta': 15.00,
  'anthropic/claude-3-opus': 75.00,
  'anthropic/claude-3-sonnet': 15.00,
  'anthropic/claude-3-haiku': 1.25,
  
  // Google Gemini models (direct API) - pricing as of Dec 2025
  // Gemini 2.5 Flash (text output: $0.60/M, image output: $0.0315/image)
  'gemini-2.5-flash-preview-05-20': 0.60,
  'gemini-2.5-flash': 0.60,
  'gemini-2.5-flash-image': 0.60,
  
  // Gemini 2.5 Pro (text output: $10/M for >200k context, $5/M for <200k)
  'gemini-2.5-pro-preview-05-06': 5.00,
  'gemini-2.5-pro': 5.00,
  
  // Gemini 3 Pro (preview pricing)
  'gemini-3.1-pro-preview': 5.00,
  'gemini-3.1-pro-text': 5.00,
  'gemini-3-pro-preview': 5.00,
  'gemini-3-pro-image-preview': 5.00,
  
  // Shorthand Gemini IDs
  'gemini-2.5-flash-imagegen': 0.60,
  'gemini-2.5-flash-image-imagegen': 0.60,
  'gemini-3-pro-imagegen': 5.00,

  // OpenAI models (via OpenRouter)
  'openai/gpt-5.4': 8.00,
  'gpt-5.4-openrouter': 8.00,
};

/**
 * Map the loosely-typed `actualUsage` payload that flows from provider services
 * onto a structured `ChannelTokens`.
 *
 * Recognised fields (all optional):
 *   - `tokens: ChannelTokens` — pre-built, used directly if present
 *   - `inputTokens` — fresh prompt tokens
 *   - `cacheCreationInputTokens`, `cacheReadInputTokens`
 *   - `cacheCreationTtl` (defaults to '1h' to match current cache_control usage)
 *   - `outputTokens` (falls back to streaming chars/4 estimate if absent)
 *   - `thinkingTokens` (Gemini thoughtsTokenCount; Anthropic includes thinking
 *     in `outputTokens` and should not double-count by populating this)
 *   - `toolUsePromptTokens` (Gemini)
 */
function tokensFromActualUsage(actualUsage: any, fallbackOutput: number = 0): ChannelTokens {
  if (actualUsage?.tokens) return actualUsage.tokens as ChannelTokens;
  return {
    freshInput: actualUsage?.inputTokens ?? 0,
    cacheCreationInput: actualUsage?.cacheCreationInputTokens ?? 0,
    cacheCreationTtl: actualUsage?.cacheCreationTtl ?? '1h',
    cacheReadInput: actualUsage?.cacheReadInputTokens ?? 0,
    output: actualUsage?.outputTokens ?? fallbackOutput,
    thinking: actualUsage?.thinkingTokens,
    toolUsePrompt: actualUsage?.toolUsePromptTokens,
  };
}

/**
 * Hypothetical cost as if no caching were used — every cache-creation and cache-read
 * token billed at the fresh input rate. Used as the baseline for the savings display
 * metric ("you saved $X by caching"). Savings = max(baseline − actualCost, 0).
 *
 * Note: on cache-rebuild turns, actualCost can briefly exceed baseline (1h-TTL
 * creation is 2× input); the clamp keeps the display sensible while the rebuilt
 * cache amortises over subsequent reads.
 */
function hypotheticalNoCacheCost(
  tokens: ChannelTokens,
  inputPrice: number,
  outputPrice: number,
  thinkingMultiplier: number
): number {
  const allInput = tokens.freshInput + tokens.cacheCreationInput + tokens.cacheReadInput;
  return allInput * inputPrice
    + tokens.output * outputPrice
    + (tokens.thinking || 0) * outputPrice * thinkingMultiplier;
}

/**
 * Validate that pricing is available for a model BEFORE making inference calls.
 * Call this to prevent sending requests to models without cost tracking.
 * 
 * @param model The model to check pricing for
 * @param db Database instance for admin-configured pricing lookup
 * @returns { valid: true } if pricing is available, or { valid: false, error: string } if not
 */
/**
 * Look up admin-configured pricing from the loaded config (providers[].modelCosts).
 *
 * Shared source of truth for BOTH the pre-inference validation gate
 * (validatePricingAvailable) and the per-token price getters
 * (getInputPricePerToken / getOutputPricePerToken). Previously the validation
 * gate called a `db.getAdminPricingConfig()` that was never implemented, so
 * admin-config pricing was silently ignored at validation time and every model
 * was forced to have an entry in the hardcoded table — even when config.json
 * already priced it. This function closes that gap.
 */
export async function getConfigPricingFromLoader(
  provider: string,
  modelId: string,
  providerModelId?: string
): Promise<{ input: number; output: number } | null> {
  try {
    const configLoader = ConfigLoader.getInstance();
    const config = await configLoader.loadConfig();
    const profiles = config.providers[provider as keyof typeof config.providers];
    if (!profiles || profiles.length === 0) return null;
    for (const profile of profiles) {
      if (profile.modelCosts) {
        // Match by providerModelId first, then modelId.
        const modelCost = profile.modelCosts.find(mc =>
          mc.modelId === providerModelId || mc.modelId === modelId
        );
        if (modelCost) {
          return {
            input: modelCost.providerCost.inputTokensPerMillion,
            output: modelCost.providerCost.outputTokensPerMillion
          };
        }
      }
    }
    return null;
  } catch (error) {
    console.warn('[Pricing] Error loading config pricing:', error);
    return null;
  }
}

export async function validatePricingAvailable(
  model: Model,
  db?: { getAdminPricingConfig?: (provider: string, modelId: string, providerModelId?: string) => Promise<any> }
): Promise<{ valid: true } | { valid: false; error: string }> {

  // 0. User-defined custom models bypass pricing validation
  // These are models the user created themselves (identified by UUID ID or customEndpoint)
  // The user accepts responsibility for costs when they set up their own API key/endpoint
  const isUUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(model.id);
  const hasCustomEndpoint = 'customEndpoint' in model && model.customEndpoint;
  if (isUUID || hasCustomEndpoint) {
    console.log(`[Pricing] Bypassing validation for user-defined model "${model.displayName}" (${model.id})`);
    return { valid: true };
  }

  // 1. Check admin-configured pricing (config.json providers[].modelCosts).
  //    This is the SAME source the cost calculation uses, so a model priced in
  //    config.json validates here without also needing a hardcoded-table entry.
  const adminConfigPricing = await getConfigPricingFromLoader(model.provider, model.id, model.providerModelId);
  if (adminConfigPricing) {
    return { valid: true };
  }
  // Legacy hook: honour an explicit db.getAdminPricingConfig if a caller provides one.
  if (db?.getAdminPricingConfig) {
    try {
      const configPricing = await db.getAdminPricingConfig(model.provider, model.id, model.providerModelId);
      if (configPricing) {
        return { valid: true };
      }
    } catch (e) {
      // Admin config lookup failed, continue to other sources
    }
  }

  // 2. For OpenRouter models, check the cached pricing
  if (model.provider === 'openrouter' && model.providerModelId) {
    let orPricing = getOpenRouterPricing(model.providerModelId);
    
    // If not found, try lazy refresh of the cache
    if (!orPricing) {
      await tryRefreshOpenRouterCache();
      orPricing = getOpenRouterPricing(model.providerModelId);
    }
    
    if (orPricing) {
      return { valid: true };
    }
  }
  
  // 3. Check hardcoded pricing table
  const inputPrice = INPUT_PRICING_PER_MILLION[model.providerModelId || ''] 
    ?? INPUT_PRICING_PER_MILLION[model.id];
  const outputPrice = OUTPUT_PRICING_PER_MILLION[model.providerModelId || ''] 
    ?? OUTPUT_PRICING_PER_MILLION[model.id];
  
  if (inputPrice !== undefined && outputPrice !== undefined) {
    return { valid: true };
  }
  
  // No pricing found - this is an error
  return { 
    valid: false, 
    error: `Pricing not configured for model "${model.id}" (provider: ${model.provider}). Configure in Admin panel or add to hardcoded pricing table.`
  };
}

/**
 * Enhanced inference service that integrates context management
 * This is a wrapper around the existing InferenceService that adds
 * context management capabilities while maintaining backward compatibility
 */
export class EnhancedInferenceService {
  private contextManager: ContextManager;
  private inferenceService: InferenceService;
  private metricsLog: CacheMetrics[] = [];
  
  constructor(
    inferenceService: InferenceService,
    contextManager?: ContextManager
  ) {
    this.inferenceService = inferenceService;
    this.contextManager = contextManager || new ContextManager();
  }
  
  async streamCompletion(
    model: Model,
    messages: Message[],
    systemPrompt: string,
    settings: ModelSettings,
    userId: string,
    streamCallback: (chunk: string, isComplete: boolean, contentBlocks?: any[]) => Promise<void>,
    conversation?: Conversation,
    participant?: Participant,
    onMetrics?: (metrics: any) => Promise<void>,
    participants?: Participant[],
    abortSignal?: AbortSignal,
    personaContext?: string // Per-participant persona context to inject into prefill
  ): Promise<void> {
    // If no conversation provided, fall back to original behavior
    if (!conversation) {
      await this.inferenceService.streamCompletion(
        model.id,
        messages,
        systemPrompt,
        settings,
        userId,
        streamCallback,
        'standard',
        participants || [],
        undefined,
        undefined
      );
      return;
    }

    // When persona context is present, handler.ts already truncated messages
    // to fit within the model's context window. Skip the context manager's
    // rolling window to avoid double-truncation — handler is the authority.
    let window: import('./context-strategies.js').ContextWindow;
    let cacheKey: string | undefined;

    if (personaContext) {
      // Build a minimal context window from pre-truncated messages
      const totalTokens = messages.reduce((sum, m) => {
        const branch = m.branches?.find((b: any) => b.id === m.activeBranchId) || m.branches?.[0];
        return sum + Math.ceil((branch?.content?.length || 0) / 4);
      }, 0);

      window = {
        messages,
        cacheablePrefix: [],
        activeWindow: messages,
        metadata: {
          totalMessages: messages.length,
          totalTokens,
          windowStart: 0,
          windowEnd: messages.length,
          lastRotation: null
        }
      };
      cacheKey = undefined;
      Logger.context(`[EnhancedInference] Persona context present — bypassing context manager (${messages.length} pre-truncated messages, ~${totalTokens} tokens)`);
    } else {
      // Prompt caching can be switched off per conversation / per participant
      // (contextManagement.promptCaching === false) or declared unsupported by the
      // model (supportsPromptCaching: false — Sonnet 3.5/3.6 on Bedrock reject any
      // cache_control block with a ValidationException). The decision is made here
      // and handed to the context manager, which then builds the window without
      // markers, cacheable prefix or hit/miss accounting — so every downstream path
      // (Chapter II text breakpoints, message-level cache_control, cache metrics)
      // sees a conversation without caching.
      const effectiveContextManagement = participant?.contextManagement || conversation.contextManagement;
      const cachingOffReason = effectiveContextManagement?.promptCaching === false ? 'settings'
        : model.supportsPromptCaching === false ? `model ${model.id}`
        : undefined;
      if (cachingOffReason) {
        Logger.cache(`[EnhancedInference] 🚫 Prompt caching off (${cachingOffReason})`);
      }

      // Normal path: use context manager for rolling window + cache management
      const result = await this.contextManager.prepareContext(
        conversation,
        messages,
        undefined, // newMessage is already included in messages
        participant,
        model.contextWindow, // Pass model's max context for cache arithmetic
        { promptCaching: !cachingOffReason }
      );
      window = result.window;
      cacheKey = result.cacheKey;
    }
    
    // Debug logging with visual indicators
    const hasCaching = window.cacheablePrefix.length > 0;
    const hasRotation = window.metadata.windowStart > 0;
    
    if (hasCaching || hasRotation) {
      Logger.context(`\n🎯 ============== CONTEXT STATUS ==============`);
      Logger.context(`📄 Messages: ${window.messages.length} in window (${window.metadata.totalMessages} total)`);
      
      if (hasCaching) {
        Logger.context(`📦 Cacheable: ${window.cacheablePrefix.length} messages marked for caching`);
        Logger.context(`🆕 Active: ${window.activeWindow.length} messages will be processed fresh`);
      }
      
      if (hasRotation) {
        Logger.context(`🔄 Rotation: Dropped ${window.metadata.windowStart} old messages`);
      }
      
      Logger.context(`📊 Tokens: ${window.metadata.totalTokens} total`);
      
      if (window.cacheMarkers && window.cacheMarkers.length > 0) {
        Logger.context(`🎯 Cache points: ${window.cacheMarkers.length} markers`);
        window.cacheMarkers.forEach((m, i) => {
          Logger.context(`🎯   Point ${i + 1}: Message ${m.messageIndex} (${m.tokenCount} tokens)`);
        });
      } else if (window.cacheMarker) {
        Logger.context(`🎯 Cache point: Message ${window.cacheMarker.messageIndex} (${window.cacheMarker.tokenCount} tokens)`);
      }
      Logger.context(`🎯 =========================================\n`);
    } else {
      Logger.debug(`[EnhancedInference] Context: ${window.messages.length} messages, ${window.metadata.totalTokens} tokens`);
    }
    
    // Track metrics
    const startTime = Date.now();
    let inputTokens = 0;
    let cachedTokens = 0;
    let outputTokens = 0;
    let cacheHit = false;
    let expectedCache = false;
    
    // Create an enhanced callback to track token usage
    const enhancedCallback = async (chunk: string, isComplete: boolean, contentBlocks?: any[], actualUsage?: any) => {
      // Check if generation was aborted
      if (abortSignal?.aborted) {
        throw new Error('Generation aborted');
      }
      
      // Track output tokens (simplified - in practice would use tokenizer)
      outputTokens += Math.ceil(chunk.length / 4);
      
      await streamCallback(chunk, isComplete, contentBlocks);
      
      if (isComplete) {
        // Build structured per-channel token counts. When the provider returned a
        // usage object we trust it (after mapping); otherwise we fall back to the
        // pre-call context-window estimate for input and the streaming chars/4
        // estimate for output. Providers that don't return usage (currently
        // Bedrock; openai-compatible) take the fallback path until they're wired
        // up in subsequent commits.
        const tokens: ChannelTokens = actualUsage
          ? tokensFromActualUsage(actualUsage, outputTokens)
          : {
              freshInput: inputTokens,
              cacheCreationInput: 0,
              cacheReadInput: 0,
              output: outputTokens,
            };

        // Sync the legacy scalar variables for backward-compatible downstream
        // consumers: the CacheMetrics log entry, the context manager, and the
        // flat fields on the onMetrics payload.
        inputTokens = tokens.freshInput + tokens.cacheCreationInput + tokens.cacheReadInput;
        outputTokens = tokens.output + (tokens.thinking || 0);
        cachedTokens = tokens.cacheReadInput > 0 ? tokens.cacheReadInput : tokens.cacheCreationInput;
        cacheHit = tokens.cacheReadInput > 0;

        if (actualUsage) {
          Logger.cache(
            `[EnhancedInference] ✅ Actual usage: fresh=${tokens.freshInput}, ` +
            `cacheCreate=${tokens.cacheCreationInput} (ttl=${tokens.cacheCreationTtl}), ` +
            `cacheRead=${tokens.cacheReadInput}, output=${tokens.output}` +
            `${tokens.thinking ? `, thinking=${tokens.thinking}` : ''}`
          );
          Logger.cache(`[EnhancedInference]   Total input=${inputTokens}, cache size=${cachedTokens}`);
        }

        // Compute cost per-channel using the four-channel multiplier model.
        const breakdown = await this.calculateCostBreakdown(model, tokens);

        // Provider-reported cost (currently OpenRouter via `usage.cost`) is
        // authoritative when present. We still compute from tokens so we can
        // surface pricing-table drift as a continuous regression signal.
        const providerReportedCost: number | undefined = actualUsage?.providerReportedCost;
        const computedCost = breakdown.totalCost;
        const cost = providerReportedCost ?? computedCost;
        const pricingDriftDelta = providerReportedCost !== undefined
          ? computedCost - providerReportedCost
          : undefined;

        // Savings is a display-only derived metric: hypothetical cost if NO
        // caching were used, minus actual cost. Clamped at 0 for display.
        const baseline = hypotheticalNoCacheCost(
          tokens,
          breakdown.inputPrice,
          breakdown.outputPrice,
          breakdown.cacheMultipliers.thinking
        );
        const cacheSavings = Math.max(baseline - cost, 0);

        const metric: CacheMetrics = {
          conversationId: conversation.id,
          participantId: participant?.id,
          timestamp: new Date(),
          provider: model.provider,
          model: model.displayName,
          cacheHit,
          inputTokens,
          cachedTokens,
          outputTokens,
          estimatedCostSaved: cacheSavings,
        };

        this.metricsLog.push(metric);

        // Note: Cache hit/miss details are logged by the provider service (Anthropic/OpenRouter)
        // which has access to the actual API response metrics. We just track expected vs actual
        // in our context manager statistics below.

        // Update context manager statistics
        this.contextManager.updateAfterInference(
          conversation.id,
          {
            cacheHit,
            tokensUsed: inputTokens + outputTokens,
            cachedTokens,
          },
          participant?.id
        );

        // Call metrics callback if provided
        if (onMetrics) {
          const endTime = Date.now();

          if (pricingDriftDelta !== undefined && Math.abs(pricingDriftDelta) > 0.0001) {
            const sign = pricingDriftDelta > 0 ? 'over' : 'under';
            Logger.cache(
              `[EnhancedInference] ⚖️  Pricing drift on ${model.displayName}: ` +
              `computed=$${computedCost.toFixed(6)} provider=$${providerReportedCost!.toFixed(6)} ` +
              `(table ${sign}estimates by $${Math.abs(pricingDriftDelta).toFixed(6)})`
            );
          }

          await onMetrics({
            // --- Legacy flat fields (unchanged contract for existing consumers) ---
            inputTokens,
            outputTokens,
            cachedTokens,
            cost,
            cacheSavings,
            model: model.id,
            timestamp: new Date().toISOString(),
            responseTime: endTime - startTime,
            details: this.buildUsageDetails(breakdown, tokens),
            // --- New structured fields ---
            tokens,
            providerReportedCost,
            computedCost,
            pricingDriftDelta,
            // --- Failure passthrough (unchanged) ---
            ...(actualUsage?.failed && { failed: true }),
            ...(actualUsage?.error && { error: actualUsage.error }),
          });
        }
      }
    };
    
    // Track approximate input tokens
    inputTokens = window.metadata.totalTokens;
    cachedTokens = this.estimateTokens(window.cacheablePrefix);
    expectedCache = window.cacheablePrefix.length > 0 && window.metadata.cacheKey === cacheKey;
    cacheHit = false; // Will be determined from actual response
    
    // For Anthropic models (direct or via OpenRouter), we need to add cache control metadata
    // 
    // CACHING APPROACHES BY PROVIDER:
    // - Anthropic direct with prefill: Use Chapter II approach - insert text breakpoints into prefill blob
    // - Anthropic direct with standard: Use message-level cache_control
    // - OpenRouter with prefill: OpenRouter converts to messages mode, use message-level cache_control
    // - OpenRouter with standard: Use message-level cache_control
    //
    const isPrefillFormat = conversation?.format === 'prefill';
    const isAnthropicDirect = model.provider === 'anthropic' || model.provider === 'bedrock';
    
    // For Anthropic direct + prefill: use Chapter II approach (text breakpoints)
    // For everything else (standard format, or OpenRouter which converts to messages): use message-level cache_control
    const useTextBreakpoints = isPrefillFormat && isAnthropicDirect;
    
    // DEBUG: Log the cache control decision factors
    console.log(`[EnhancedInference] Cache control decision:`, {
      conversationFormat: conversation?.format,
      isPrefillFormat,
      isAnthropicDirect,
      useTextBreakpoints,
      provider: model.provider,
      cacheablePrefixLength: window.cacheablePrefix.length
    });
    
    let messagesToSend = window.messages;
    let cacheMarkerIndices: number[] | undefined;
    
    if (useTextBreakpoints) {
      // Chapter II approach for Anthropic prefill: pass cache marker indices to inference
      // These will be inserted as <|cache_breakpoint|> text markers in the prefill blob
      const markers = window.cacheMarkers || (window.cacheMarker ? [window.cacheMarker] : []);
      if (markers.length > 0) {
        cacheMarkerIndices = markers.map(m => m.messageIndex);
        Logger.cache(`[EnhancedInference] 📦 Chapter II caching for Anthropic prefill: ${markers.length} breakpoints`);
        markers.forEach((m, i) => {
          Logger.cache(`[EnhancedInference]   Breakpoint ${i + 1}: after message ${m.messageIndex} (${m.tokenCount} tokens)`);
        });
      } else {
        Logger.cache(`[EnhancedInference] No cache markers for prefill (messages=${window.messages.length})`);
      }
    } else if ((model.provider === 'anthropic' || model.provider === 'openrouter') && window.cacheablePrefix.length > 0) {
      // Message-level cache_control for standard format or OpenRouter
      Logger.cache(`[EnhancedInference] Adding message-level cache control for ${model.provider} (${model.id})`);
      messagesToSend = this.addCacheControlToMessages(window, model);
    } else {
      Logger.debug(`[EnhancedInference] No cache control: provider=${model.provider}, cacheablePrefix=${window.cacheablePrefix.length}`);
    }
    
    // Call inference (actual usage will be passed through the callback)
    try {
      await this.inferenceService.streamCompletion(
        model.id,
        messagesToSend,
        systemPrompt,
        settings,
        userId,
        enhancedCallback,
        conversation?.format || 'standard',
        participants || [],
        participant?.id,
        conversation,
        cacheMarkerIndices,  // Pass cache marker indices for Chapter II prefill caching
        personaContext,  // Per-participant persona context for prefill injection
        abortSignal  // Cancels the provider request itself, not just the next chunk
      );
    } catch (error) {
      // A cancelled request surfaces as the provider's own error (APIUserAbortError,
      // AbortError, ...); report it as the abort the websocket handler checks for.
      if (abortSignal?.aborted) {
        throw new Error('Generation aborted');
      }
      throw error;
    }
    // The Anthropic SDK stream ends quietly instead of throwing when its request is
    // cancelled, so an aborted generation can also arrive here as a normal return.
    if (abortSignal?.aborted) {
      throw new Error('Generation aborted');
    }
  }
  
  private addCacheControlToMessages(window: ContextWindow, model?: Model): Message[] {
    // Use multiple cache markers if available (Anthropic supports 4)
    const markers = window.cacheMarkers || (window.cacheMarker ? [window.cacheMarker] : []);
    
    if (markers.length === 0) {
      return window.messages; // No caching
    }
    
    // All models get 1-hour cache - MUST specify ttl explicitly for OpenRouter!
    const cacheControl = { type: 'ephemeral' as const, ttl: '1h' as const };
    
    // Create a set of message indices that should get cache control
    const cacheIndices = new Set(markers.map(m => m.messageIndex));
    
    Logger.cache(`[EnhancedInference] 📦 Adding cache control to ${cacheIndices.size} messages (TTL: 1h):`);
    markers.forEach((m, i) => {
      Logger.cache(`[EnhancedInference]   Cache point ${i + 1}: message ${m.messageIndex} (${m.tokenCount} tokens)`);
    });
    
    return window.messages.map((msg, idx) => {
      if (cacheIndices.has(idx)) {
        // This message should get cache control
        const clonedMsg = JSON.parse(JSON.stringify(msg)); // Deep clone
        const activeBranch = clonedMsg.branches.find((b: any) => b.id === clonedMsg.activeBranchId);
        if (activeBranch) {
          activeBranch._cacheControl = cacheControl;
        }
        return clonedMsg;
      }
      return msg;
    });
  }
  
  private estimateTokens(content: any): number {
    // Simplified token estimation - in practice use tiktoken or similar
    if (Array.isArray(content)) {
      return content.reduce((sum, item) => {
        const text = typeof item === 'string' ? item : item.content || '';
        return sum + Math.ceil(text.length / 4);
      }, 0);
    }
    const text = typeof content === 'string' ? content : JSON.stringify(content);
    return Math.ceil(text.length / 4);
  }
  
  /**
   * Four-channel cost calculation.
   *
   * Each channel is billed at the model's base input/output rate times the
   * channel's multiplier (default Anthropic-published values, overridable per
   * model via `ModelCost.cachePricing`).
   *
   *   freshInput        :  inputPrice  × 1.0
   *   cacheCreationInput:  inputPrice  × (1.25 if 5m TTL, 2.0 if 1h TTL)
   *   cacheReadInput    :  inputPrice  × 0.1
   *   output            :  outputPrice × 1.0
   *   thinking          :  outputPrice × 1.0  (separate channel where provider reports it)
   *
   * Replaces the previous flat `inputCost + outputCost − 90%·savings` formula,
   * which structurally undercounted cache-creation by ~20× on 1h-TTL writes
   * (charged at ~10% when reality is 200%).
   */
  private async calculateCostBreakdown(model: Model, tokens: ChannelTokens): Promise<CostBreakdown> {
    const inputPrice = await this.getInputPricePerToken(model);
    const outputPrice = await this.getOutputPricePerToken(model);
    const mults = await this.getCacheMultipliers(model);

    const ttl = tokens.cacheCreationTtl ?? '1h';
    const creationMult = ttl === '5m' ? mults.creation5m : mults.creation1h;

    const freshInputCost = tokens.freshInput * inputPrice;
    const cacheCreationCost = tokens.cacheCreationInput * inputPrice * creationMult;
    const cacheReadCost = tokens.cacheReadInput * inputPrice * mults.read;
    const baseOutputCost = tokens.output * outputPrice;
    const thinkingCost = (tokens.thinking || 0) * outputPrice * mults.thinking;

    const inputCost = freshInputCost + cacheCreationCost + cacheReadCost;
    const outputCost = baseOutputCost + thinkingCost;
    const totalCost = inputCost + outputCost;

    return {
      freshInputCost,
      cacheCreationCost,
      cacheReadCost,
      thinkingCost,
      inputCost,
      outputCost,
      totalCost,
      inputPrice,
      outputPrice,
      cacheMultipliers: mults,
    };
  }

  /**
   * Resolve cache pricing multipliers for a model.
   *
   * Order: (1) admin-configured override in `ModelCost.cachePricing`, (2) default
   * Anthropic-published multipliers. The defaults are correct for every
   * Anthropic-family model regardless of access path (direct, Bedrock, OpenRouter);
   * non-Anthropic providers with different cache pricing should be overridden in
   * admin config.
   */
  private async getCacheMultipliers(model: Model): Promise<Required<CachePricingMultipliers>> {
    try {
      const configLoader = ConfigLoader.getInstance();
      const config = await configLoader.loadConfig();
      const profiles = config.providers[model.provider as keyof typeof config.providers];
      if (profiles && profiles.length > 0) {
        for (const profile of profiles) {
          if (profile.modelCosts) {
            const modelCost = profile.modelCosts.find(mc =>
              mc.modelId === model.providerModelId || mc.modelId === model.id
            );
            if (modelCost?.cachePricing) {
              const merged = { ...DEFAULT_ANTHROPIC_CACHE_MULTIPLIERS, ...modelCost.cachePricing };
              return {
                ...merged,
                thinking: merged.thinking ?? DEFAULT_ANTHROPIC_CACHE_MULTIPLIERS.thinking,
              };
            }
          }
        }
      }
    } catch (error) {
      console.warn('[Pricing] Error loading cache multipliers from config:', error);
    }
    return DEFAULT_ANTHROPIC_CACHE_MULTIPLIERS;
  }

  /**
   * Produce a per-channel `GrantUsageDetails` for the grant ledger and usage
   * aggregation. Each entry records (price-per-token, token-count, credits) for
   * one channel; `credits` reflects the actual billed amount for that channel.
   *
   * Legacy `cached_input` is kept populated for downstream consumers (database
   * usage-summary at `database/index.ts:1848` reads `details.cached_input?.tokens`).
   * Its `price` is the effective per-token rate weighted across creation and read.
   */
  private buildUsageDetails(
    breakdown: CostBreakdown,
    tokens: ChannelTokens
  ): GrantUsageDetails {
    const details: GrantUsageDetails = {};

    if (tokens.freshInput > 0) {
      details.input = this.createTokenUsage(breakdown.inputPrice, tokens.freshInput, breakdown.freshInputCost);
    }

    if (tokens.cacheCreationInput > 0) {
      const ttl = tokens.cacheCreationTtl ?? '1h';
      const mult = ttl === '5m' ? breakdown.cacheMultipliers.creation5m : breakdown.cacheMultipliers.creation1h;
      details.cache_creation_input = this.createTokenUsage(
        breakdown.inputPrice * mult,
        tokens.cacheCreationInput,
        breakdown.cacheCreationCost
      );
    }

    if (tokens.cacheReadInput > 0) {
      details.cache_read_input = this.createTokenUsage(
        breakdown.inputPrice * breakdown.cacheMultipliers.read,
        tokens.cacheReadInput,
        breakdown.cacheReadCost
      );
    }

    if (tokens.output > 0) {
      details.output = this.createTokenUsage(
        breakdown.outputPrice,
        tokens.output,
        tokens.output * breakdown.outputPrice
      );
    }

    if (tokens.thinking && tokens.thinking > 0) {
      details.reasoning_output = this.createTokenUsage(
        breakdown.outputPrice * breakdown.cacheMultipliers.thinking,
        tokens.thinking,
        breakdown.thinkingCost
      );
    }

    // Legacy aggregated `cached_input` — downstream usage summary still reads
    // `details.cached_input?.tokens` (database/index.ts:1848).
    const totalCached = tokens.cacheCreationInput + tokens.cacheReadInput;
    if (totalCached > 0) {
      const totalCachedCost = breakdown.cacheCreationCost + breakdown.cacheReadCost;
      const effectivePrice = totalCachedCost / totalCached;
      details.cached_input = this.createTokenUsage(effectivePrice, totalCached, totalCachedCost);
    }

    return details;
  }

  private createTokenUsage(price: number, tokens: number, credits?: number): GrantTokenUsage {
    return {
      price,
      tokens,
      credits: credits === undefined ? tokens * price : credits
    };
  }

  /**
   * Look up pricing from admin config for a specific provider and model.
   * Returns { input, output } in per-million rates, or null if not configured.
   */
  private async getConfigPricing(provider: string, modelId: string, providerModelId?: string): Promise<{ input: number; output: number } | null> {
    // Delegate to the shared module-level helper so the validation gate
    // (validatePricingAvailable) and the cost calculation use one source of truth.
    return getConfigPricingFromLoader(provider, modelId, providerModelId);
  }

  private async getInputPricePerToken(model: Model): Promise<number> {
    // 1. Try admin-configured pricing first
    const configPricing = await this.getConfigPricing(model.provider, model.id, model.providerModelId);
    if (configPricing) {
      return configPricing.input / 1_000_000;
    }
    
    // 2. For OpenRouter models, check the cached pricing from their API
    if (model.provider === 'openrouter' && model.providerModelId) {
      const orPricing = getOpenRouterPricing(model.providerModelId);
      if (orPricing) {
        console.log(`[Pricing] Using cached OpenRouter pricing for ${model.providerModelId}`);
        return orPricing.input / 1_000_000;
      }
    }
    
    // 3. Fallback to hardcoded pricing table
    const price = INPUT_PRICING_PER_MILLION[model.providerModelId || ''] 
      ?? INPUT_PRICING_PER_MILLION[model.id];
    
    if (price === undefined) {
      if (model.provider === 'openai-compatible') {
        console.warn(
          `[Pricing] No pricing configured for openai-compatible model ${model.id} (${model.providerModelId || 'none'}), assuming $0 for metrics`
        );
        return 0;
      }

      // Throw error instead of silently returning $0 - prevents untracked charges
      throw new PricingNotConfiguredError(model.id, model.provider, model.providerModelId);
    }
    
    return price / 1_000_000;
  }

  private async getOutputPricePerToken(model: Model): Promise<number> {
    // 1. Try admin-configured pricing first
    const configPricing = await this.getConfigPricing(model.provider, model.id, model.providerModelId);
    if (configPricing) {
      return configPricing.output / 1_000_000;
    }
    
    // 2. For OpenRouter models, check the cached pricing from their API
    if (model.provider === 'openrouter' && model.providerModelId) {
      const orPricing = getOpenRouterPricing(model.providerModelId);
      if (orPricing) {
        return orPricing.output / 1_000_000;
      }
    }
    
    // 3. Fallback to hardcoded pricing table
    const price = OUTPUT_PRICING_PER_MILLION[model.providerModelId || ''] 
      ?? OUTPUT_PRICING_PER_MILLION[model.id];
    
    if (price === undefined) {
      if (model.provider === 'openai-compatible') {
        console.warn(
          `[Pricing] No pricing configured for openai-compatible model ${model.id} (${model.providerModelId || 'none'}), assuming $0 for metrics`
        );
        return 0;
      }

      // Throw error instead of silently returning $0 - prevents untracked charges
      throw new PricingNotConfiguredError(model.id, model.provider, model.providerModelId);
    }
    
    return price / 1_000_000;
  }
  
  // Analytics methods
  getCacheMetrics(conversationId?: string, participantId?: string): CacheMetrics[] {
    if (conversationId) {
      return this.metricsLog.filter(m => 
        m.conversationId === conversationId && 
        (!participantId || m.participantId === participantId)
      );
    }
    return [...this.metricsLog];
  }
  
  getCacheSavings(since?: Date): {
    totalSaved: number;
    byModel: Record<string, number>;
    cacheHitRate: number;
  } {
    const relevantMetrics = since 
      ? this.metricsLog.filter(m => m.timestamp >= since)
      : this.metricsLog;
    
    const totalSaved = relevantMetrics.reduce((sum, m) => sum + m.estimatedCostSaved, 0);
    
    const byModel = relevantMetrics.reduce((acc, m) => {
      acc[m.model] = (acc[m.model] || 0) + m.estimatedCostSaved;
      return acc;
    }, {} as Record<string, number>);
    
    const cacheHits = relevantMetrics.filter(m => m.cacheHit).length;
    const cacheHitRate = relevantMetrics.length > 0 
      ? cacheHits / relevantMetrics.length 
      : 0;
    
    return { totalSaved, byModel, cacheHitRate };
  }
  
  // Context strategy management (deprecated - use setContextManagement instead)
  setContextStrategy(conversationId: string, strategy: 'rolling' | 'static' | 'adaptive'): void {
    console.warn('setContextStrategy is deprecated. Use setContextManagement instead.');
  }
  
  setContextManagement(conversationId: string, contextManagement: any, participantId?: string): void {
    this.contextManager.setContextManagement(conversationId, contextManagement, participantId);
  }
  
  getContextStatistics(conversationId: string, participantId?: string) {
    return this.contextManager.getStatistics(conversationId, participantId);
  }
  
  getCacheMarker(conversationId: string, participantId?: string) {
    return this.contextManager.getCacheMarker(conversationId, participantId);
  }
  
}
