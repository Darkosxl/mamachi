/// Provider rate-limit detection and backoff.
///
/// Concurrent agents multiply provider load: four lanes are four coding sessions
/// against the same account, so a 429 that never happened with one agent becomes
/// routine with several. A rate limit is transient and retrying is nearly always
/// correct, whereas failing the task discards a run the user has to redo — so the
/// runner waits and resumes instead of surfacing a failure.

/// Ordered wait times before successive retries. Deliberately coarse: provider
/// windows are measured in tens of seconds, so retrying sooner just burns quota.
export const defaultRateLimitDelaysMs = [5_000, 20_000, 60_000] as const;

const rateLimitPatterns = [
  /\brate[\s_-]?limit(?:ed|ing)?\b/i,
  /\btoo many requests\b/i,
  /\b429\b/,
  /\bquota exceeded\b/i,
  /\bresource[_\s-]?exhausted\b/i,
  /\boverloaded\b/i,
  /\bcapacity\b.*\btry again\b/i,
  /\bplease (?:wait|slow down|try again) (?:a|in|and)\b/i,
];

/// Errors that mention a limit but are *not* transient. Retrying a spent monthly
/// allowance or a billing failure would loop until the retries are exhausted and
/// tell the user nothing useful, so these are excluded.
const permanentPatterns = [
  /\binsufficient[_\s-]?quota\b/i,
  /\bbilling\b/i,
  /\bpayment\b/i,
  /\bcredit balance\b/i,
  /\bplan (?:limit|does not|doesn't)\b/i,
  /\bupgrade your\b/i,
  /\busage limit reached\b/i,
];

/// Whether `message` describes a transient provider rate limit worth retrying.
export function isTransientRateLimit(message: string): boolean {
  if (!message) return false;
  if (permanentPatterns.some((pattern) => pattern.test(message))) return false;
  return rateLimitPatterns.some((pattern) => pattern.test(message));
}

/// Wait before retry `attempt` (0-based), honouring a provider-supplied
/// `retry-after` when the message carries one. Capped at the longest configured
/// delay so a hostile or malformed hint cannot stall a lane indefinitely.
export function rateLimitDelayMs(
  attempt: number,
  message = "",
  delays: readonly number[] = defaultRateLimitDelaysMs,
): number {
  const ceiling = Math.max(...delays);
  const suggested = retryAfterMs(message);
  const scheduled = delays[Math.min(attempt, delays.length - 1)] ?? ceiling;
  return Math.min(Math.max(suggested ?? scheduled, scheduled), ceiling);
}

function retryAfterMs(message: string): number | null {
  const seconds = message.match(/retry[\s_-]?after[":\s]*(\d+(?:\.\d+)?)\s*(m?s)?/i);
  if (!seconds?.[1]) return null;
  const value = Number.parseFloat(seconds[1]);
  if (!Number.isFinite(value) || value <= 0) return null;
  return seconds[2]?.toLowerCase() === "ms" ? value : value * 1_000;
}
