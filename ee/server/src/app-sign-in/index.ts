import type { ServerExtensions } from '@openbots/server';
import { appSessionPlugin } from './plugin.js';
import { appSignInRoutes } from './routes.js';
import { touchSessionDevice } from './service.js';

// The iOS and Mac apps signing in through the browser (service.ts), as the
// managed build's extensions: its routes, the Mac session's endpoint and
// hooks, when a Mac's session was last used, and `appSignIn` in the
// capabilities, which the apps read before they offer it.

export { appSignInRoutes } from './routes.js';

export function appSignInExtensions(): ServerExtensions {
  return {
    authPlugins: (context) => [appSessionPlugin(context)],
    routes: (app) => {
      app.route('/api/v1', appSignInRoutes());
    },
    sessionUsed: (session, db) =>
      touchSessionDevice(db, { sessionId: session.id, userId: session.userId }),
    capabilities: () => ({ appSignIn: true }),
  };
}
