/**
 * Removes credentials from text before it is logged, stored, or put in a
 * Temporal failure (failure messages are visible in the Temporal UI and in
 * workflow history).
 */
const SECRET_PATTERNS: RegExp[] = [
  /(x-api-key["']?\s*[:=]\s*["']?)[^"'\s,}]+/gi,
  /(authorization["']?\s*[:=]\s*["']?(?:bearer\s+)?)[^"'\s,}]+/gi,
  /(api[_-]?key["']?\s*[:=]\s*["']?)[^"'\s,}&]+/gi,
];

const knownSecrets = new Set<string>();

/** Remembers a credential so `redact` removes it wherever it shows up, including keys passed in code rather than through EXA_API_KEY. */
export function registerSecret(secret: string | undefined): void {
  if (secret && secret.length >= 8) knownSecrets.add(secret);
}

export function redact(text: string, secrets: Array<string | undefined> = []): string {
  let out = text;
  for (const secret of [process.env.EXA_API_KEY, ...knownSecrets, ...secrets]) {
    if (secret && secret.length >= 8) out = out.split(secret).join("[REDACTED]");
  }
  for (const pattern of SECRET_PATTERNS) out = out.replace(pattern, "$1[REDACTED]");
  return out;
}

/** Deep-redacts string values of a JSON-like object. */
export function redactDeep<T>(value: T): T {
  if (typeof value === "string") return redact(value) as T;
  if (Array.isArray(value)) return value.map(redactDeep) as T;
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, /api[-_]?key|authorization|secret|token/i.test(k) ? "[REDACTED]" : redactDeep(v)])) as T;
  }
  return value;
}
