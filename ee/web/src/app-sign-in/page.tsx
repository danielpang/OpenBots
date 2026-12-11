import { ApiError, unwrap } from '@openbots/api-client';
import { Button } from '@openbots/ui';
import { capabilitiesQuery, meQuery } from '@openbots/web/api';
import { AuthCard } from '@openbots/web/auth-form';
import { isActive, type ExtensionPage, type Me } from '@openbots/web/extensions';
import { useMutation, type QueryClient } from '@tanstack/react-query';
import { redirect } from '@tanstack/react-router';
import { useState } from 'react';
import { orgApi } from '../api.js';
import {
  appRedirect,
  platformName,
  readAppSignIn,
  savePendingAppSignIn,
  type AppSignInRequest,
} from './request.js';

// /app-sign-in on the managed service: the iOS or Mac app opened the browser
// here to sign in (request.ts). Signed out, or with no organization yet, the
// request waits while the person signs in, signs up or joins one; then they
// confirm, and the browser goes back into the app with a one-time code.

type Loaded = { request: AppSignInRequest; me: Me } | null;

async function localAuth(queryClient: QueryClient): Promise<boolean> {
  try {
    return (await queryClient.ensureQueryData(capabilitiesQuery)).auth === 'local';
  } catch {
    return false;
  }
}

async function load({
  queryClient,
  search,
}: {
  queryClient: QueryClient;
  search: Record<string, unknown>;
}): Promise<Loaded> {
  const request = readAppSignIn(search);
  if (!request) return null;
  // The Mac app running this install signs itself in; there is nothing to hand over.
  if (await localAuth(queryClient)) return null;
  try {
    const me = await queryClient.fetchQuery({ ...meQuery, staleTime: 0 });
    if (!isActive(me)) {
      savePendingAppSignIn(request);
      throw redirect({ href: '/onboarding' });
    }
    return { request, me };
  } catch (error) {
    if (error instanceof ApiError && error.status === 401) {
      savePendingAppSignIn(request);
      throw redirect({ href: '/sign-in' });
    }
    throw error;
  }
}

function AppSignInPage({ loaded }: { loaded: unknown }) {
  const page = loaded as Loaded;
  if (!page || !isActive(page.me)) {
    return (
      <AuthCard title="Open the app again">
        <p className="text-center text-sm text-muted-foreground">
          This sign-in link is incomplete. Start signing in from the OpenBots app again.
        </p>
      </AuthCard>
    );
  }
  const { request, me } = page;
  return (
    <Confirm request={request} name={me.user.name} email={me.user.email} org={me.workspace.name} />
  );
}

function Confirm({
  request,
  name,
  email,
  org,
}: {
  request: AppSignInRequest;
  name: string;
  email: string;
  org: string;
}) {
  const [done, setDone] = useState<'signed-in' | 'cancelled' | null>(null);
  const confirm = useMutation({
    mutationFn: () =>
      unwrap(
        orgApi.POST('/api/v1/app-sign-in/codes', {
          body: { platform: request.platform, codeChallenge: request.challenge },
        }),
      ),
    onSuccess: ({ code }) => {
      setDone('signed-in');
      window.location.href = appRedirect(request.state, { code });
    },
  });
  function cancel() {
    setDone('cancelled');
    window.location.href = appRedirect(request.state, { error: 'cancelled' });
  }

  if (done) {
    return (
      <AuthCard title={done === 'signed-in' ? 'Back to the app' : 'Cancelled'}>
        <p className="text-center text-sm text-muted-foreground">
          {done === 'signed-in'
            ? 'OpenBots should open now. You can close this window.'
            : 'Nothing was signed in. You can close this window.'}
        </p>
      </AuthCard>
    );
  }
  return (
    <AuthCard title="Sign in to the app">
      <p className="text-center text-sm text-muted-foreground">
        Sign in to {platformName(request.platform)} as {name} ({email}) in {org}? Continue only if
        you started this from the app yourself.
      </p>
      {confirm.error && (
        <p role="alert" className="text-sm text-destructive">
          {confirm.error.message}
        </p>
      )}
      <Button disabled={confirm.isPending} onClick={() => confirm.mutate()}>
        Continue
      </Button>
      <Button variant="outline" disabled={confirm.isPending} onClick={cancel}>
        Cancel
      </Button>
    </AuthCard>
  );
}

export const appSignInPage: ExtensionPage = { load, Component: AppSignInPage };
