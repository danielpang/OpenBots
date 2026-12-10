import type { ExtensionCapabilities, ServerExtensions } from '@openbots/server';

// One `ServerExtensions` from several (organizations, billing, Sign in with
// Apple, app sign-in): plugins, providers, origins and paths add up, routes
// and session hooks run in order, capabilities merge. The core takes one.

export function composeExtensions(...parts: ServerExtensions[]): ServerExtensions {
  const all = <K extends keyof ServerExtensions>(key: K) =>
    parts.map((part) => part[key]).filter((value) => value !== undefined) as NonNullable<
      ServerExtensions[K]
    >[];
  const merged: ServerExtensions = Object.assign({}, ...parts);
  const authPlugins = all('authPlugins');
  const routes = all('routes');
  const socialProviders = all('socialProviders');
  const capabilities = all('capabilities');
  const sessionUsed = all('sessionUsed');
  return {
    ...merged,
    ...(authPlugins.length
      ? { authPlugins: (context) => authPlugins.flatMap((plugins) => plugins(context)) }
      : {}),
    ...(routes.length ? { routes: (app) => routes.forEach((mount) => mount(app)) } : {}),
    ...(socialProviders.length
      ? {
          socialProviders: (context) =>
            Object.assign({}, ...socialProviders.map((providers) => providers(context))),
        }
      : {}),
    ...(all('trustedOrigins').length ? { trustedOrigins: all('trustedOrigins').flat() } : {}),
    ...(all('crossSitePosts').length ? { crossSitePosts: all('crossSitePosts').flat() } : {}),
    ...(capabilities.length
      ? {
          capabilities: () =>
            capabilities.reduce<ExtensionCapabilities>((into, read) => {
              const next = read();
              return { ...into, ...next, oauth: { ...into.oauth, ...next.oauth } };
            }, {}),
        }
      : {}),
    ...(sessionUsed.length
      ? {
          sessionUsed: async (session, db) => {
            for (const used of sessionUsed) await used(session, db);
          },
        }
      : {}),
  };
}
