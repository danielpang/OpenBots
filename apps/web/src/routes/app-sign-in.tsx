import { createFileRoute, notFound } from '@tanstack/react-router';
import { webExtensions } from '../app/extensions.js';

// Where the iOS or Mac app opens the browser to sign in. The managed build
// fills it (`appSignIn` in the web extensions); a self-hosted install has no
// such page, so the path is not found, as any unknown one.

export const Route = createFileRoute('/app-sign-in')({
  validateSearch: (search): Record<string, unknown> => search,
  beforeLoad: async ({ context, search }) => {
    const page = webExtensions().appSignIn;
    if (!page) throw notFound();
    return { loaded: await page.load({ queryClient: context.queryClient, search }) };
  },
  component: AppSignIn,
});

function AppSignIn() {
  const { loaded } = Route.useRouteContext();
  const Page = webExtensions().appSignIn?.Component;
  return Page ? <Page loaded={loaded} /> : null;
}
