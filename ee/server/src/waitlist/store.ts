import { and, eq, isNull } from 'drizzle-orm';
import { schema, type Db } from '@openbots/server/db/client';

// Who has been let past the waitlist: `users.admitted_at` (drizzle/0052).
// Set once and never cleared, so an account let in stays in whatever the flag
// says later. Users are no organization's rows, so no scope is needed.

/** Whether the account has been let in. */
export async function isAdmitted(db: Db, userId: string): Promise<boolean> {
  const [row] = await db
    .select({ admittedAt: schema.users.admittedAt })
    .from(schema.users)
    .where(eq(schema.users.id, userId));
  return !!row?.admittedAt;
}

/** Lets the account in, once; a later call changes nothing. */
export async function admitAccount(db: Db, userId: string, at = new Date()): Promise<void> {
  await db
    .update(schema.users)
    .set({ admittedAt: at })
    .where(and(eq(schema.users.id, userId), isNull(schema.users.admittedAt)));
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The operator's override (cli.ts): lets in the account with this id or
 * email. Its id and whether it was already in, or null when there is none.
 */
export async function admitByIdOrEmail(
  db: Db,
  who: string,
  at = new Date(),
): Promise<{ id: string; already: boolean } | null> {
  const value = who.trim();
  const where = UUID.test(value)
    ? eq(schema.users.id, value)
    : eq(schema.users.email, value.toLowerCase());
  const [user] = await db
    .select({ id: schema.users.id, admittedAt: schema.users.admittedAt })
    .from(schema.users)
    .where(where);
  if (!user) return null;
  if (user.admittedAt) return { id: user.id, already: true };
  await admitAccount(db, user.id, at);
  return { id: user.id, already: false };
}
