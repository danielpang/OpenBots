import { secretFromEnv } from '@openbots/server/env-files';
import { z } from 'zod';

// The waitlist's settings from the environment (.env.example, ee/README.md).
// The managed build reads them; the core does not.
//
// - OPENBOTS_WAITLIST_POSTHOG_KEY: the PostHog project API key the flag is
//   asked with. Unset, there is no waitlist and nobody is held. A secret: it
//   may come as OPENBOTS_WAITLIST_POSTHOG_KEY_FILE, and never reaches a log or
//   an error.
// - OPENBOTS_WAITLIST_POSTHOG_HOST: where PostHog answers, US cloud by
//   default (https://eu.i.posthog.com for the EU cloud).
// - OPENBOTS_WAITLIST_FLAG: the flag's key, `cloud-waitlist` by default. On
//   for a person means they are held.

export const DEFAULT_POSTHOG_HOST = 'https://us.i.posthog.com';
export const DEFAULT_WAITLIST_FLAG = 'cloud-waitlist';

export interface WaitlistConfig {
  /** The PostHog project API key. */
  apiKey: string;
  /** PostHog's origin, without a trailing slash. */
  host: string;
  /** The flag's key. */
  flag: string;
}

const optional = <T extends z.ZodType>(schema: T) =>
  z.preprocess(
    (value) => (typeof value === 'string' && value.trim() === '' ? undefined : value),
    schema.optional(),
  );

const envSchema = z.object({
  OPENBOTS_WAITLIST_POSTHOG_KEY: optional(
    z
      .string()
      .trim()
      .regex(/^[A-Za-z0-9_-]{8,256}$/, 'must be the PostHog project API key, such as phc_...'),
  ),
  OPENBOTS_WAITLIST_POSTHOG_HOST: optional(
    z.url().refine((value) => {
      if (!URL.canParse(value)) return false;
      const url = new URL(value);
      return (
        (url.protocol === 'https:' ||
          (url.protocol === 'http:' &&
            ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))) &&
        (url.pathname === '/' || url.pathname === '') &&
        !url.search &&
        !url.username &&
        !url.password
      );
    }, 'must be an https:// origin such as https://us.i.posthog.com (http:// only for localhost)'),
  ),
  OPENBOTS_WAITLIST_FLAG: optional(
    z.string().regex(/^[A-Za-z0-9_-]{1,200}$/, 'must be a flag key: letters, digits, - and _'),
  ),
});

/**
 * The waitlist's settings, or undefined when the key is unset (no waitlist).
 * A problem names the variable, never the key.
 */
export function waitlistFromEnv(env: NodeJS.ProcessEnv = process.env): WaitlistConfig | undefined {
  const apiKey = secretFromEnv('OPENBOTS_WAITLIST_POSTHOG_KEY', env);
  const parsed = envSchema.safeParse({ ...env, OPENBOTS_WAITLIST_POSTHOG_KEY: apiKey });
  if (!parsed.success) {
    const problems = parsed.error.issues.map(
      (issue) => `  ${issue.path.join('.')}: ${issue.message}`,
    );
    throw new Error(`invalid configuration:\n${problems.join('\n')}`);
  }
  const e = parsed.data;
  if (!e.OPENBOTS_WAITLIST_POSTHOG_KEY) return undefined;
  return {
    apiKey: e.OPENBOTS_WAITLIST_POSTHOG_KEY,
    host: new URL(e.OPENBOTS_WAITLIST_POSTHOG_HOST ?? DEFAULT_POSTHOG_HOST).origin,
    flag: e.OPENBOTS_WAITLIST_FLAG ?? DEFAULT_WAITLIST_FLAG,
  };
}
