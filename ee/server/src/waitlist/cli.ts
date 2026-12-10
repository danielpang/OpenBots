// `openbots waitlist admit <user id or email>` in the managed server image
// (docker/entrypoint.sh), or `pnpm --filter @openbots/ee-server waitlist admit ...`:
// lets one person past the waitlist in the database, whatever the flag says,
// for when the operator wants someone in without PostHog. Connects as the
// core's CLI does: the stack's config and database, no HTTP. Their next
// request goes through, on every server.
import { loadConfig } from '@openbots/server/config';
import { createDb } from '@openbots/server/db/client';
import { scopedDb } from '@openbots/server/db/scope';
import { runWaitlist } from './command.js';

const config = loadConfig();
const db = scopedDb(createDb(config.databaseUrl, { max: 1 }));
try {
  process.exitCode = await runWaitlist(process.argv.slice(2), {
    db,
    write: (line) => console.log(line),
  });
} catch (error) {
  console.error(`waitlist: ${(error as Error).message}`);
  process.exitCode = 1;
} finally {
  await db.close();
}
