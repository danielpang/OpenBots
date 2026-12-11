import { fileURLToPath } from 'node:url';
import type { ServerExtensions } from '@openbots/server';
import { errorText, type EmailOptions } from './email.js';
import { managedPolicyPlugin, organizationPlugin } from './plugin.js';
import { signUpPlugin } from './sign-up.js';
import { organizationRoutes } from './routes.js';
import { billingFromEnv } from './billing/config.js';
import { billingRoutes } from './billing/routes.js';
import { createBilling, type BillingConfig } from './billing/service.js';
import { appleExtensions, appleFromEnv, type AppleSignInConfig } from './apple/index.js';
import type { AppleProviderOptions } from './apple/provider.js';
import { appSignInExtensions } from './app-sign-in/index.js';
import { composeExtensions } from './compose.js';
import { waitlistExtensions, waitlistFromEnv, type WaitlistConfig } from './waitlist/index.js';
import type { WaitlistOptions } from './waitlist/index.js';

// The managed service's server (plan 21.5): the core server with the
// organization plugin, its policy, the organization routes, billing, Sign in
// with Apple, the apps' sign-in through the browser, the waitlist and the
// managed web build. The core never imports this; `main.ts` here starts the core with it.

export { organizationRoutes } from './routes.js';
export { managedPolicyPlugin, organizationPlugin } from './plugin.js';
export { signUpPlugin } from './sign-up.js';
export type { EmailOptions } from './email.js';
export { billingFromEnv } from './billing/config.js';
export { createBilling, type Billing, type BillingConfig } from './billing/service.js';
export { appleExtensions, appleFromEnv, type AppleSignInConfig } from './apple/index.js';
export { appSignInExtensions } from './app-sign-in/index.js';
export { composeExtensions } from './compose.js';
export {
  admitAccount,
  createWaitlist,
  waitlistExtensions,
  waitlistFromEnv,
  type WaitlistConfig,
} from './waitlist/index.js';

/** `ee/web/dist`, from both `src/` and `dist/`. */
export const MANAGED_WEB_DIST = fileURLToPath(new URL('../../web/dist', import.meta.url));

export interface ManagedOptions {
  /** Invite email (RESEND_API_KEY, OPENBOTS_EMAIL_FROM); invites are links without it. */
  email?: EmailOptions;
  /** The web build to serve; the managed one by default. */
  webDist?: string;
  /** Plans, limits and Stripe; from the environment by default (`billingFromEnv`). */
  billing?: BillingConfig;
  /** Sign in with Apple's settings; from the environment by default (`appleFromEnv`). */
  apple?: AppleSignInConfig | null;
  /** Apple's signing keys and the clock, for tests (apple/provider.ts). */
  appleOptions?: AppleProviderOptions;
  /** The waitlist's settings; from the environment by default (`waitlistFromEnv`). */
  waitlist?: WaitlistConfig | null;
  /** PostHog's fetch and the clock, for tests (waitlist/index.ts). */
  waitlistOptions?: WaitlistOptions;
}

/** Reads RESEND_API_KEY, OPENBOTS_EMAIL_FROM and OPENBOTS_DEV_LOG_EMAIL_LINKS. */
export function emailFromEnv(env: NodeJS.ProcessEnv = process.env): EmailOptions {
  const logLinks = ['1', 'true'].includes(env.OPENBOTS_DEV_LOG_EMAIL_LINKS ?? '');
  if (logLinks && env.NODE_ENV === 'production') {
    throw new Error(
      'invalid configuration:\n  OPENBOTS_DEV_LOG_EMAIL_LINKS: logs sign-in links; not allowed with NODE_ENV=production',
    );
  }
  return {
    ...(env.RESEND_API_KEY ? { apiKey: env.RESEND_API_KEY } : {}),
    ...(env.OPENBOTS_EMAIL_FROM ? { from: env.OPENBOTS_EMAIL_FROM } : {}),
    ...(logLinks ? { logLinks } : {}),
  };
}

export function managedExtensions({
  email = {},
  webDist = MANAGED_WEB_DIST,
  billing: billingConfig = billingFromEnv(process.env, email),
  apple = appleFromEnv(),
  appleOptions,
  waitlist = waitlistFromEnv(),
  waitlistOptions,
}: ManagedOptions = {}): ServerExtensions {
  const billing = createBilling(billingConfig);
  const managed: ServerExtensions = {
    organizations: true,
    requireVerifiedEmail: true,
    authPlugins: (context) => [
      organizationPlugin(),
      signUpPlugin(context, email),
      managedPolicyPlugin(context),
    ],
    routes: (app) => {
      app.route(
        '/api/v1',
        organizationRoutes(email, {
          // The subscription follows active members (billing/service.ts); a
          // failure is logged and the next change or read retries.
          seatsChanged: (deps, workspaceId) =>
            billing
              .syncSeats(deps, workspaceId)
              .catch((error: unknown) =>
                deps.logger.warn({ err: errorText(error), workspaceId }, 'seat sync failed'),
              ),
        }),
      );
      app.route('/api/v1', billingRoutes(billing));
    },
    // Plans and spending limits (plan 21.10).
    admitComputerWork: (request, context) => billing.admit(request, context),
    onComputerUsage: (event, context) => billing.recordUsage(event, context),
    limitsCeiling: (workspace, config, db) =>
      billing.limitsCeiling(workspace.id, config.limits, db),
    // An invitation's id is its link's secret; request logs leave it out.
    redactPath: (path) => path.replace(/\/invitations\/[^/]+/, '/invitations/[redacted]'),
    webDist,
  };
  return composeExtensions(
    managed,
    appleExtensions(apple ?? undefined, appleOptions),
    appSignInExtensions(),
    // Anyone may sign up; the waitlist holds new accounts while its flag is on.
    waitlistExtensions(waitlist ?? undefined, waitlistOptions),
  );
}
