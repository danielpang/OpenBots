import type { WaitlistConfig } from './config.js';

// Asks PostHog whether the waitlist flag is on for one person, through its
// flag evaluation endpoint (`POST /flags?v=2`, which replaced `/decide`),
// with fetch and a short timeout. The person is named by their OpenBots user
// id alone (`distinct_id`): no email, name, organization or anything else
// about them is sent. `geoip_disable` keeps PostHog from guessing a place
// from the address the request comes from (this server's).
//
// The answer is `on`, `off`, or `unknown` when PostHog could not say: it did
// not answer in time, answered with an error, said it had errors or was over
// its quota, or left the flag out (a flag that does not exist, or a key
// mistyped). Unknown holds the person for now and stores nothing.

export const FLAG_TIMEOUT_MS = 2_000;

export type FlagAnswer = 'on' | 'off' | 'unknown';

/** Why an answer was unknown, for a log line: no key, no id, no body. */
export type FlagFailure = { reason: 'status'; status: number } | { reason: string };

export interface FlagOptions {
  fetch?: typeof fetch;
  timeoutMs?: number;
}

/** The JSON body sent to PostHog, here so tests can see it is all there is. */
export function flagRequestBody(config: WaitlistConfig, userId: string) {
  return {
    api_key: config.apiKey,
    distinct_id: userId,
    flag_keys_to_evaluate: [config.flag],
    geoip_disable: true,
  };
}

interface FlagsResponse {
  flags?: Record<string, { enabled?: unknown } | undefined>;
  errorsWhileComputingFlags?: unknown;
  quotaLimited?: unknown;
}

export async function evaluateFlag(
  config: WaitlistConfig,
  userId: string,
  { fetch: fetchImpl = fetch, timeoutMs = FLAG_TIMEOUT_MS }: FlagOptions = {},
): Promise<{ answer: FlagAnswer; failure?: FlagFailure }> {
  let res: Response;
  try {
    res = await fetchImpl(`${config.host}/flags?v=2`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(flagRequestBody(config, userId)),
      signal: AbortSignal.timeout(timeoutMs),
      redirect: 'error',
    });
  } catch (error) {
    // Only the error's kind: a message could carry the URL or more.
    return { answer: 'unknown', failure: { reason: (error as Error)?.name ?? 'error' } };
  }
  if (!res.ok) {
    await res.body?.cancel().catch(() => undefined);
    return { answer: 'unknown', failure: { reason: 'status', status: res.status } };
  }
  let body: FlagsResponse;
  try {
    body = (await res.json()) as FlagsResponse;
  } catch {
    return { answer: 'unknown', failure: { reason: 'body' } };
  }
  if (!body || typeof body !== 'object') return { answer: 'unknown', failure: { reason: 'body' } };
  if (body.errorsWhileComputingFlags === true) {
    return { answer: 'unknown', failure: { reason: 'errors_while_computing' } };
  }
  if (Array.isArray(body.quotaLimited) && body.quotaLimited.includes('feature_flags')) {
    return { answer: 'unknown', failure: { reason: 'quota_limited' } };
  }
  const enabled = body.flags?.[config.flag]?.enabled;
  if (typeof enabled !== 'boolean') return { answer: 'unknown', failure: { reason: 'no_flag' } };
  return { answer: enabled ? 'on' : 'off' };
}
