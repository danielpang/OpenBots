import type { Db } from '@openbots/server/db/client';
import { admitByIdOrEmail } from './store.js';

// The `waitlist` command (cli.ts), apart from its process so tests can run it.

export const WAITLIST_USAGE = 'usage: openbots waitlist admit <user id or email>';

export async function runWaitlist(
  args: string[],
  { db, write }: { db: Db; write(line: string): void },
): Promise<number> {
  const [sub, who, ...rest] = args;
  if (sub !== 'admit' || !who || rest.length) {
    write(WAITLIST_USAGE);
    return 2;
  }
  const found = await admitByIdOrEmail(db, who);
  // The account's id only: the email given stays out of the output.
  if (!found) {
    write('No account has that id or email.');
    return 1;
  }
  write(
    found.already
      ? `Account ${found.id} was already let in.`
      : `Account ${found.id} is let in. Their next request goes through.`,
  );
  return 0;
}
