const SECRET_ENV_NAME_RE =
  /^(GEMINI|OPENROUTER|OPENAI|ANTHROPIC|DEEPSEEK|AI_GATEWAY|FREEFALL_OWNER|.*(API_KEY|TOKEN|SECRET|PASSWORD))/i;

const TOKEN_PATTERNS: Array<[RegExp, string]> = [
  [/\bsk-[A-Za-z0-9_-]{8,}/g, '[redacted]'],
  [/\bhf_[A-Za-z0-9]{8,}/g, '[redacted]'],
  [/\bAIza[0-9A-Za-z_-]{20,}/g, '[redacted]'],
  [/\bvck_[A-Za-z0-9_-]{16,}/g, '[redacted]'],
  [/\b(Bearer|Basic)\s+\S+/gi, '$1 [redacted]'],
  [/([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)[^:@\s/]+:[^@\s/]+@/g, '$1[redacted]@'],
  [/([?&;])(key|api_key|apikey|access_token|token|secret)=[^&\s]+/gi, '$1$2=[redacted]']
];

function collectDynamicSecrets(extraSecrets?: Iterable<string>): string[] {
  const unique = new Set<string>();

  if (extraSecrets) {
    for (const raw of extraSecrets) {
      if (typeof raw !== 'string') continue;
      const val = raw.trim();
      if (val.length >= 6 && val !== '[redacted]') {
        unique.add(val);
      }
    }
  }

  for (const [envName, envValue] of Object.entries(process.env)) {
    if (!SECRET_ENV_NAME_RE.test(envName)) continue;
    if (typeof envValue !== 'string') continue;
    const val = envValue.trim();
    if (val.length >= 8 && val !== '[redacted]') {
      unique.add(val);
    }
  }

  return Array.from(unique).sort((a, b) => b.length - a.length);
}

export function redactSecrets(text: string, extraSecrets?: string[]): string {
  if (!text) return '';
  let out = text;

  const dynamicSecrets = collectDynamicSecrets(extraSecrets);
  for (const secret of dynamicSecrets) {
    if (out.includes(secret)) {
      out = out.split(secret).join('[redacted]');
    }
  }

  for (const [pattern, replacement] of TOKEN_PATTERNS) {
    out = out.replace(pattern, replacement);
  }

  return out;
}

export class LogRingBuffer {
  private readonly maxLines: number;
  private lines: string[] = [];
  private secrets: Set<string> = new Set();

  constructor(maxLines = 200) {
    this.maxLines = Math.max(1, maxLines);
  }

  setSecrets(secrets: Iterable<string>): void {
    this.secrets.clear();
    for (const raw of secrets) {
      if (typeof raw === 'string' && raw.trim().length >= 6) {
        this.secrets.add(raw.trim());
      }
    }
    if (this.secrets.size > 0 && this.lines.length > 0) {
      const secretList = Array.from(this.secrets);
      this.lines = this.lines.map((line) => redactSecrets(line, secretList));
    }
  }

  addSecret(secret: string): void {
    if (typeof secret !== 'string') return;
    const trimmed = secret.trim();
    if (trimmed.length < 6) return;
    this.secrets.add(trimmed);
    if (this.lines.length > 0) {
      const secretList = Array.from(this.secrets);
      this.lines = this.lines.map((line) => redactSecrets(line, secretList));
    }
  }

  push(line: string, extraSecrets?: string[]): string | null {
    const trimmed = line.trimEnd();
    if (!trimmed) return null;
    const combinedSecrets = extraSecrets
      ? [...this.secrets, ...extraSecrets]
      : Array.from(this.secrets);
    const sanitized = redactSecrets(trimmed, combinedSecrets);
    this.lines.push(sanitized);
    if (this.lines.length > this.maxLines) {
      this.lines.splice(0, this.lines.length - this.maxLines);
    }
    return sanitized;
  }

  tail(limit = 50): string[] {
    if (limit <= 0) return [];
    return this.lines.slice(-limit);
  }

  getAll(): string[] {
    return [...this.lines];
  }

  clear(): void {
    this.lines = [];
  }
}

export { LogRingBuffer as LogBuffer };
