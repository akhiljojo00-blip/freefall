export interface FallbackSecretsPresent {
  gemini: boolean;
  openrouter: boolean;
}

export interface FallbackLookupOptions {
  autoFallback: boolean;
  secretsPresent: FallbackSecretsPresent;
  attemptedProviders: ReadonlySet<string>;
}

const MAX_ATTEMPTED_PROVIDERS = 2; // 1 hop = initial attempt + 1 fallback attempt

/**
 * Safe, deterministic free-tier fallback chain.
 * Never falls back automatically to paid models (e.g., openrouter:openai/gpt-4o-mini).
 */
const FALLBACK_CHAIN: Record<string, { target: string; requiredKey: keyof FallbackSecretsPresent | null }> = {
  'gemini:gemini-3.8-flash': { target: 'gemini:gemini-3.5-flash-lite', requiredKey: null },
  'gemini:gemini-3.5-flash-lite': { target: 'openrouter:openrouter/free', requiredKey: 'openrouter' },
  'openrouter:openrouter/free': { target: 'gemini:gemini-3.5-flash-lite', requiredKey: 'gemini' }
};

/**
 * Detects transient provider overload / rate-limit errors eligible for automatic fallback.
 */
export function extractTransientStatus(code: string, message: string): 503 | 429 | null {
  const lower = `${code} ${message}`.toLowerCase();
  if (
    /\b503\b/.test(lower) ||
    lower.includes('service unavailable') ||
    lower.includes('high demand') ||
    lower.includes('overloaded') ||
    lower.includes('temporarily unavailable')
  ) {
    return 503;
  }
  if (
    /\b429\b/.test(lower) ||
    lower.includes('rate limit') ||
    lower.includes('too many requests') ||
    lower.includes('quota exceeded')
  ) {
    return 429;
  }
  return null;
}

/**
 * Returns the next safe fallback provider/model string, or null if fallback is disabled,
 * exhausted (max 1 hop), unsupported for the current provider, or missing the target API key.
 */
export function getFallbackModel(
  currentProvider: string,
  options: FallbackLookupOptions
): string | null {
  if (!options.autoFallback) {
    return null;
  }
  if (options.attemptedProviders.size >= MAX_ATTEMPTED_PROVIDERS) {
    return null;
  }

  const normalized = currentProvider.trim().toLowerCase();
  if (!normalized || normalized === 'fake:demo' || normalized.startsWith('ollama:')) {
    return null;
  }

  const entry = FALLBACK_CHAIN[normalized];
  if (!entry) {
    return null;
  }
  if (options.attemptedProviders.has(entry.target)) {
    return null;
  }
  if (entry.requiredKey && !options.secretsPresent[entry.requiredKey]) {
    return null;
  }
  return entry.target;
}
