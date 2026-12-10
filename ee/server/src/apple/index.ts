import type { ServerExtensions } from '@openbots/server';
import type { AppleSignInConfig } from './config.js';
import { APPLE_ISSUER, appleProvider, type AppleProviderOptions } from './provider.js';

// Sign in with Apple (provider.ts), as the managed build's extensions:
// better-auth's `apple` provider, Apple's origin, its form_post callback
// past the origin guard, and `oauth.apple` and `nativeAppleSignIn` in the
// capabilities. Off (both false) until its settings are set (config.ts).

export { appleFromEnv, type AppleSignInConfig } from './config.js';
export { APPLE_ISSUER, appleProvider, type AppleProviderOptions } from './provider.js';

/**
 * Where Apple posts its web sign-in's answer (better-auth's callback for
 * `apple`). better-auth (1.7.7, api/routes/callback.mjs) only turns that
 * POST into a redirect to the GET callback, where the state is checked.
 */
export const APPLE_CALLBACK_PATH = '/api/auth/callback/apple';

export function appleExtensions(
  config: AppleSignInConfig | undefined,
  options: AppleProviderOptions = {},
): ServerExtensions {
  if (!config) {
    return { capabilities: () => ({ oauth: { apple: false }, nativeAppleSignIn: false }) };
  }
  // Read now: a key that does not parse fails at start.
  const apple = appleProvider(config, options);
  return {
    socialProviders: () => ({ apple }),
    // Apple answers its sign-in with a form POST from its own origin.
    trustedOrigins: [APPLE_ISSUER],
    crossSitePosts: [APPLE_CALLBACK_PATH],
    capabilities: () => ({ oauth: { apple: true }, nativeAppleSignIn: !!config.appBundleId }),
  };
}
