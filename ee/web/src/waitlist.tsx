import { Button } from '@openbots/ui';
import { auth } from '@openbots/web/api';
import { AuthCard } from '@openbots/web/auth-form';
import type { Me } from '@openbots/web/extensions';
import { useMutation } from '@tanstack/react-query';
import { reloadInto } from './api.js';

// What someone on the managed service's waitlist sees (`me.waitlisted`), in
// place of onboarding: the server refuses them everything that sets up Bots
// until they are let in. The next load after that goes on as usual, since
// /me stops saying `waitlisted`. A teammate's invite still works: onboarding
// shows it instead of this.

export function Waitlist({ me }: { me: Me }) {
  const signOut = useMutation({
    mutationFn: () => auth.signOut(),
    onSettled: () => reloadInto('/sign-in'),
  });
  return (
    <AuthCard title="You are on the waitlist">
      <p className="text-center text-sm text-muted-foreground">
        Thanks for signing up. We are letting people in a few at a time, and we will let you in as
        soon as we can. Then you can set up your Bots here.
      </p>
      <p className="text-center text-sm text-muted-foreground">
        You are signed in as {me.user.email}. If a teammate invites you to their organization, open
        the link from their invite to join them now.
      </p>
      <Button variant="outline" onClick={() => reloadInto('/')}>
        Check again
      </Button>
      <Button variant="ghost" onClick={() => signOut.mutate()} disabled={signOut.isPending}>
        Sign out
      </Button>
    </AuthCard>
  );
}
