import { secretFromEnv } from '@openbots/server/env-files';
import { z } from 'zod';

// Sign in with Apple's settings from the environment (.env.example,
// docs/SELF_HOSTING.md#setting-up-sign-in-with-apple-managed-service): off until
// APPLE_CLIENT_ID, APPLE_TEAM_ID, APPLE_KEY_ID and APPLE_PRIVATE_KEY (or
// APPLE_PRIVATE_KEY_FILE) are all set; APPLE_APP_BUNDLE_ID adds the iOS
// app's native sign-in. The managed build reads them; the core does not.

/**
 * Sign in with Apple, when APPLE_CLIENT_ID, APPLE_TEAM_ID, APPLE_KEY_ID and
 * APPLE_PRIVATE_KEY are all set. `appBundleId` lets the iOS app sign in
 * natively too.
 */
export interface AppleSignInConfig {
  /** The Services ID the web sign-in names. */
  clientId: string;
  teamId: string;
  keyId: string;
  /** The .p8 key, PEM, that signs the client secret. */
  privateKey: string;
  /** The iOS app's bundle ID, the audience of its native sign-in. */
  appBundleId?: string;
}

const optional = <T extends z.ZodType>(schema: T) =>
  z.preprocess((value) => (value === '' ? undefined : value), schema.optional());

const envSchema = z.object({
  APPLE_CLIENT_ID: optional(
    z.string().regex(/^[A-Za-z0-9.-]{1,155}$/, 'must be the Services ID, such as com.example.web'),
  ),
  APPLE_TEAM_ID: optional(z.string().regex(/^[A-Z0-9]{10}$/, 'must be the 10 character Team ID')),
  APPLE_KEY_ID: optional(z.string().regex(/^[A-Z0-9]{10}$/, 'must be the 10 character Key ID')),
  APPLE_PRIVATE_KEY: optional(
    z
      .string()
      // One line in .env, with \n for each line break.
      .transform((pem) => pem.replace(/\\n/g, '\n').trim())
      .refine(
        (pem) => /^-----BEGIN PRIVATE KEY-----\n[\s\S]+\n-----END PRIVATE KEY-----$/.test(pem),
        { message: 'must be the .p8 key Apple generated for Sign in with Apple' },
      ),
  ),
  APPLE_APP_BUNDLE_ID: optional(
    z.string().regex(/^[A-Za-z0-9.-]{1,155}$/, "must be the iOS app's bundle ID"),
  ),
});

const APPLE_REQUIRED = [
  'APPLE_CLIENT_ID',
  'APPLE_TEAM_ID',
  'APPLE_KEY_ID',
  'APPLE_PRIVATE_KEY',
] as const;

/**
 * Sign in with Apple's settings: all four required variables or none.
 * Unset, nothing about Apple shows anywhere. The bundle ID alone means
 * nothing. A problem names the variable, never the key.
 */
export function appleFromEnv(env: NodeJS.ProcessEnv = process.env): AppleSignInConfig | undefined {
  const privateKey = secretFromEnv('APPLE_PRIVATE_KEY', env);
  const parsed = envSchema.safeParse({ ...env, APPLE_PRIVATE_KEY: privateKey });
  if (!parsed.success) {
    const problems = parsed.error.issues.map(
      (issue) => `  ${issue.path.join('.')}: ${issue.message}`,
    );
    throw new Error(`invalid configuration:\n${problems.join('\n')}`);
  }
  const e = parsed.data;
  const missing = APPLE_REQUIRED.filter((name) => !e[name]);
  if (missing.length === APPLE_REQUIRED.length) {
    if (e.APPLE_APP_BUNDLE_ID) {
      throw new Error(
        'invalid configuration:\n  APPLE_APP_BUNDLE_ID: set only with APPLE_CLIENT_ID, APPLE_TEAM_ID, APPLE_KEY_ID and APPLE_PRIVATE_KEY',
      );
    }
    return undefined;
  }
  if (missing.length) {
    const problems = missing.map((name) => `  ${name}: needed with the other APPLE_ variables`);
    throw new Error(`invalid configuration:\n${problems.join('\n')}`);
  }
  return {
    clientId: e.APPLE_CLIENT_ID!,
    teamId: e.APPLE_TEAM_ID!,
    keyId: e.APPLE_KEY_ID!,
    privateKey: e.APPLE_PRIVATE_KEY!,
    ...(e.APPLE_APP_BUNDLE_ID ? { appBundleId: e.APPLE_APP_BUNDLE_ID } : {}),
  };
}
