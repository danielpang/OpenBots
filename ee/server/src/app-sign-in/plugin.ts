import type { BetterAuthPlugin } from 'better-auth';
import { APIError, createAuthEndpoint } from 'better-auth/api';
import { setSessionCookie } from 'better-auth/cookies';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { schema } from '@openbots/server/db/client';
import { asDirectory } from '@openbots/server/db/scope';
import type { ExtensionContext } from '@openbots/server';
import { revokeSessionDevices } from './service.js';

// The app sign-in's part of better-auth (service.ts):
//
// - `createAppSession`, a server-only endpoint (no HTTP path): a new session
//   for the Mac app's owner, working in the code's organization. The core's
//   session hooks run as for any sign-in: refused in local mode, audited as
//   a sign-in.
// - When a session ends (sign-out, expiry, revocation), the Mac device that
//   held it is revoked too. That never stops the session ending: a failure
//   is logged.

/** better-auth's path for `createAppSession`, which no HTTP request reaches. */
export const APP_SESSION_PATH = '/openbots/app-session';

/** `createAppSession`, as `auth.api` has it at run time. */
export interface AppSessionApi {
  /**
   * A new session for a user, working in `workspaceId`. The response carries
   * the session cookie and `{ session: { id } }`.
   */
  createAppSession(input: {
    body: { userId: string; workspaceId: string };
    headers: Headers;
    asResponse: true;
  }): Promise<Response>;
}

export function appSessionPlugin({ db, logger }: ExtensionContext): BetterAuthPlugin {
  return {
    id: 'openbots-app-sign-in',
    init: () => ({
      options: {
        databaseHooks: {
          session: {
            delete: {
              before: async (session) => {
                await revokeSessionDevices(db, logger, session);
              },
            },
          },
        },
      },
    }),
    endpoints: {
      createAppSession: createAuthEndpoint(
        APP_SESSION_PATH,
        {
          method: 'POST',
          body: z.object({ userId: z.string().min(1), workspaceId: z.string().min(1) }),
          // Called from service.ts only, never routed.
          metadata: { SERVER_ONLY: true },
        },
        async (ctx) => {
          const adapter = ctx.context.internalAdapter;
          const user = await adapter.findUserById(ctx.body.userId);
          if (!user) throw new APIError('NOT_FOUND', { message: 'No such account' });
          const session = await adapter.createSession(user.id, false, {
            activeOrganizationId: ctx.body.workspaceId,
          });
          // Without the organization plugin (a test's install) better-auth
          // drops a field it does not know; the column is the core's.
          await asDirectory(() =>
            db
              .update(schema.sessions)
              .set({ activeOrganizationId: ctx.body.workspaceId })
              .where(eq(schema.sessions.id, session.id)),
          );
          await setSessionCookie(ctx, { session, user });
          return ctx.json({ session: { id: session.id } });
        },
      ),
    },
  } satisfies BetterAuthPlugin;
}
