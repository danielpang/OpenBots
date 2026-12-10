import type { BetterAuthPlugin } from 'better-auth';
import { APIError, createAuthMiddleware, getSessionFromCtx } from 'better-auth/api';
import type { AccountWaitlist, ExtensionContext, ServerExtensions } from '@openbots/server';
import type { WaitlistConfig } from './config.js';
import { evaluateFlag, type FlagOptions } from './posthog.js';
import { admitAccount, isAdmitted } from './store.js';

// The managed service's waitlist. Anyone can make an account and sign in;
// while the flag (posthog.ts) is on for a person they are held: every
// request they make as a signed-in account answers 403 WAITLISTED (the
// core's auth middleware asks `holds`), except the few `allows` lets
// through, and `/me` says `waitlisted` so the apps show a waitlist screen.
//
// - An account with `admitted_at` set (store.ts) is never held again.
// - Otherwise the flag decides: off lets them in and stores it, on holds
//   them. PostHog not answering, or answering with an error, holds them for
//   that request and stores nothing.
// - A held answer is kept in memory for HELD_MS, so a held person's requests
//   do not each ask PostHog. Being let in always reads the database first,
//   so it shows at once, on every server.
// - Joining an organization through a teammate's invitation lets them in
//   (routes.ts and plugin.ts call `admitAccount`).
// - With no OPENBOTS_WAITLIST_POSTHOG_KEY there is no flag: nobody is held,
//   and an account seen then is stored as let in, so turning the waitlist on
//   later never locks out someone already using the service.
// - The operator can let one person in directly: `openbots waitlist admit`
//   (cli.ts).
//
// Refusing by default means a route added later is closed to a held
// account until it is listed below.

export { waitlistFromEnv, type WaitlistConfig } from './config.js';
export { evaluateFlag, flagRequestBody } from './posthog.js';
export { admitAccount, admitByIdOrEmail, isAdmitted } from './store.js';

/** How long a held answer is kept before PostHog is asked again. */
export const HELD_MS = 60_000;
/** Entries each in-memory map keeps at most; then it starts over. */
const MAX_ENTRIES = 50_000;

const ID = '[0-9a-fA-F-]{36}';

/** What a held account may still reach under /api/v1: itself, and a teammate's invitation. */
export const HELD_ALLOWED: readonly { method: string; path: RegExp }[] = [
  { method: 'GET', path: /^\/api\/v1\/me$/ },
  { method: 'GET', path: new RegExp(`^/api/v1/invitations/${ID}$`) },
  // Accepting lets them in (routes.ts).
  { method: 'POST', path: new RegExp(`^/api/v1/invitations/${ID}/accept$`) },
];

export interface WaitlistOptions extends FlagOptions {
  /** The clock, for tests. */
  now?: () => number;
}

export function createWaitlist(
  config: WaitlistConfig | undefined,
  { now = Date.now, ...flagOptions }: WaitlistOptions = {},
): AccountWaitlist {
  const admitted = new Set<string>();
  const heldUntil = new Map<string, number>();
  const asking = new Map<string, Promise<boolean>>();

  const remember = (userId: string) => {
    if (admitted.size >= MAX_ENTRIES) admitted.clear();
    admitted.add(userId);
    heldUntil.delete(userId);
  };

  async function ask(userId: string, { db, logger }: ExtensionContext): Promise<boolean> {
    const { answer, failure } = await evaluateFlag(config!, userId, flagOptions);
    if (answer === 'off') {
      await admitAccount(db, userId);
      remember(userId);
      return false;
    }
    // No key, no id: only why PostHog gave no answer.
    if (failure) logger.warn({ waitlist: failure }, 'waitlist flag unknown; holding for now');
    if (heldUntil.size >= MAX_ENTRIES) heldUntil.clear();
    heldUntil.set(userId, now() + HELD_MS);
    return true;
  }

  return {
    async holds(userId, context) {
      if (admitted.has(userId)) return false;
      if (await isAdmitted(context.db, userId)) {
        remember(userId);
        return false;
      }
      if (!config) {
        await admitAccount(context.db, userId);
        remember(userId);
        return false;
      }
      const until = heldUntil.get(userId);
      if (until !== undefined && until > now()) return true;
      // One question at a time per person.
      let pending = asking.get(userId);
      if (!pending) {
        pending = ask(userId, context).finally(() => asking.delete(userId));
        asking.set(userId, pending);
      }
      return pending;
    },
    allows: ({ method, path }) =>
      HELD_ALLOWED.some((rule) => rule.method === method && rule.path.test(path)),
  };
}

/**
 * better-auth's own API key endpoints (`/api/auth/api-key/*`) sit outside
 * the core's auth middleware: a held account may not make or change a key
 * there either. Only HTTP requests carry one; the server's own calls do not.
 */
export function waitlistAuthPlugin(
  waitlist: AccountWaitlist,
  context: ExtensionContext,
): BetterAuthPlugin {
  return {
    id: 'openbots-waitlist',
    hooks: {
      before: [
        {
          matcher: (ctx) => ctx.path?.startsWith('/api-key/') ?? false,
          handler: createAuthMiddleware(async (ctx) => {
            if (!ctx.request) return;
            const session = await getSessionFromCtx(ctx);
            if (!session) return;
            if (await waitlist.holds(session.user.id, context)) {
              throw new APIError('FORBIDDEN', {
                code: 'WAITLISTED',
                message: 'You are on the waitlist. We will let you in as soon as we can.',
              });
            }
          }),
        },
      ],
    },
  };
}

/** The waitlist as the managed build's extensions. */
export function waitlistExtensions(
  config: WaitlistConfig | undefined,
  options: WaitlistOptions = {},
): ServerExtensions {
  const waitlist = createWaitlist(config, options);
  return {
    waitlist,
    authPlugins: (context) => [waitlistAuthPlugin(waitlist, context)],
  };
}
