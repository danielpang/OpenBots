// OpenBots Cloud can hold a new account on its waitlist: the person can sign
// in, but the server refuses everything else with 403 WAITLISTED, so this
// device gets no key and nothing is saved. The app shows that they are on
// the waitlist instead of an error. A self-hosted server never answers so.

/** Whether the server said the account is on the waitlist. */
export function onWaitlist(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { status?: unknown }).status === 403 &&
    (error as { code?: unknown }).code === 'WAITLISTED'
  );
}

export const WAITLIST_TITLE = 'You are on the waitlist';
export const WAITLIST_TEXT =
  'Thanks for signing up. We are letting people in a few at a time, and we will let you in as soon as we can. Sign in again then to set up your Bots.';
