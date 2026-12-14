/**
 * Credential redaction for everything that can reach the model or the state
 * file. GitHub tokens, bearer headers and password-style query parameters are
 * replaced before text leaves the plugin.
 *
 * This is a pure function with no host imports so it can be unit-tested
 * offline and reused from every call site.
 */

const PATTERNS = [
  // Classic and fine-grained GitHub tokens.
  [/\bgh[pousr]_[A-Za-z0-9]{20,}\b/g, 'gh*_REDACTED'],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, 'github_pat_REDACTED'],
  // Authorization headers in either casing.
  [/\b(?:authorization|auth)\s*[:=]\s*(?:bearer|token|basic|token)\s+[^\s,;"']+/gi, 'authorization: REDACTED'],
  // Query-style credentials.
  [/\b(?:access_token|token|api_key|apikey|password|passwd|secret)\s*[=:]\s*[^\s&"',;]+/gi, '$1=REDACTED'],
  // SSH-style remotes with embedded credentials.
  [/\bhttps:\/\/[^/\s:@]+:[^/\s@]+@/g, 'https://REDACTED@'],
  // Private-key blocks.
  [/-----BEGIN [A-Z ]+PRIVATE KEY-----[\s\S]*?-----END [A-Z ]+PRIVATE KEY-----/g, '[PRIVATE KEY REDACTED]'],
]

/** Replace every credential-looking substring with a stable marker. */
export function redact(text) {
  let out = String(text ?? '')
  for (const [pattern, replacement] of PATTERNS) out = out.replace(pattern, replacement)
  return out
}

/** Truncate a message so one pathological error cannot flood a wake-up. */
export function shortText(text, max = 240) {
  const clean = redact(text).replace(/\s+/g, ' ').trim()
  return clean.length <= max ? clean : `${clean.slice(0, max - 1)}…`
}
