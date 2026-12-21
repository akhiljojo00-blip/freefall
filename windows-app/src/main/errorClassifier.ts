import type { AppErrorBanner } from '../shared/ipcTypes';

export interface ClassifiedError {
  message: string;
  action?: AppErrorBanner['action'];
}

/**
 * Translate raw provider HTTP / key / quota errors into concise, actionable
 * user-facing guidance without ever leaking API keys or tokens.
 */
export function classifyProviderError(code: string, sanitizedMessage: string): ClassifiedError {
  const lower = `${code} ${sanitizedMessage}`.toLowerCase();

  if (
    /\b402\b/.test(lower) ||
    lower.includes('in-flight') ||
    lower.includes('insufficient credit') ||
    lower.includes('credit limit') ||
    lower.includes('payment required')
  ) {
    return {
      message:
        'API credit or in-flight budget limit reached. Wait a moment, switch to Fast / Low Cost capture, or switch to Gemini Free Tier / Ollama.',
      action: { label: 'Open Models & Keys', kind: 'open-models' }
    };
  }

  if (
    /\b503\b/.test(lower) ||
    lower.includes('service unavailable') ||
    lower.includes('high demand') ||
    lower.includes('overloaded')
  ) {
    return {
      message:
        'Model temporarily overloaded (HTTP 503). Try again in a moment, or switch models in Models & Keys.',
      action: { label: 'Open Models & Keys', kind: 'open-models' }
    };
  }

  if (/\b429\b/.test(lower) || lower.includes('rate limit') || lower.includes('too many requests')) {
    return {
      message:
        'Rate limit reached (HTTP 429). Wait a few seconds before retrying, or switch to Fast / Low Cost capture or another free-tier model.',
      action: { label: 'Open Models & Keys', kind: 'open-models' }
    };
  }

  if (
    /\b401\b/.test(lower) ||
    code === 'missing_key' ||
    lower.includes('invalid api key') ||
    lower.includes('unauthorized') ||
    lower.includes('no api key')
  ) {
    return {
      message:
        'API key missing or rejected (HTTP 401). Open Models & Keys to configure or replace your key.',
      action: { label: 'Open Models & Keys', kind: 'open-models' }
    };
  }

  return { message: sanitizedMessage };
}
