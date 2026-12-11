# ee: OpenBots Enterprise Edition

Code for the managed OpenBots service lives here: organizations and admin
features, billing through Stripe, and anything else that is not part of
self-hosted OpenBots.

Everything in this directory is proprietary and covered by
[ee/LICENSE](LICENSE). The core is under the Apache License 2.0
in the root [LICENSE](../LICENSE). The mobile app is proprietary and
source-visible under [apps/mobile/LICENSE](../apps/mobile/LICENSE).

Rules for code here:

- Nothing in `apps/` or `packages/`, the mobile app included, imports from `ee/`. Enterprise code
  plugs into the core through its extension points, so self-hosted OpenBots
  builds and runs without this directory. `node scripts/check-licenses.mjs`
  checks both.
- Enterprise code runs only when `OPENBOTS_DEPLOYMENT=managed`.
- Each package is private, says `"license": "SEE LICENSE IN LICENSE"`, and
  keeps a copy of `ee/LICENSE` beside its `package.json`.

## Packages

- `server` (`@openbots/ee-server`): the managed server. `src/main.ts` runs the
  core server (`runServer` from `@openbots/server/server`) with organizations:
  better-auth's organization plugin on the core's tables, roles, invitations,
  email verification and invite email through Resend, and the
  `/api/v1/organizations`, `/api/v1/organization` and `/api/v1/invitations`
  routes, billing (`src/billing/`: plans, computer hours, spending
  limits, Stripe, the `/api/v1/billing` routes) and the waitlist
  (`src/waitlist/`). Its image is `server/Dockerfile`.
- `web` (`@openbots/ee-web`): the managed web app. `src/main.tsx` starts the
  core web app (`startWeb` from `@openbots/web/start`) with onboarding, the
  organization switcher and the organization's settings, Billing included.
  Settings > Organization also holds the switch for public Artifact links
  (shown when the server hosts Artifacts); the setting, its rules and the
  sharing routes are the core's (`/api/v1/settings`, plan 21.11).

See section 21 of [docs/plans/TECHNICAL_PLAN.md](../docs/plans/TECHNICAL_PLAN.md).

## Running it

```sh
pnpm build
OPENBOTS_DEPLOYMENT=managed OPENBOTS_DEV_LOG_EMAIL_LINKS=1 \
  node ee/server/dist/main.js
```

Without `RESEND_API_KEY` and `OPENBOTS_EMAIL_FROM` no email is sent: invite
links are there to copy, and with `OPENBOTS_DEV_LOG_EMAIL_LINKS=1` (never in
production) the 6-digit email verification code is in the server's log. For the web
app with hot reload, `pnpm --filter @openbots/ee-web dev` proxies to the
server on :3000.

## Sign-in

The hosted service uses the core's sign-in (email, and GitHub and Google once their settings are
set) and adds two ways in of its own
([docs/SELF_HOSTING.md](../docs/SELF_HOSTING.md#sign-in-providers)):

- Sign in with Apple, on the web and natively in the iOS app, once the `APPLE_` settings are set
  (`server/src/apple/`).
- The iOS and Mac apps signing in through the browser, with no QR code (`server/src/app-sign-in/`
  and `web/src/app-sign-in/`). The capabilities say `appSignIn`, which the apps read before they
  offer it.

The core has no trace of either beyond small extension points it leaves empty: providers, trusted
origins and cross-site callbacks in `ServerExtensions`, and a page and a resume hook in the web
app's extensions. The database columns they use (`devices.session_id`, a pairing's challenge and
platform) are in the core's schema, unused there.

Anyone may make an account, whichever way they sign up, Sign in with Apple in the iOS app
included (`server/src/sign-up.ts` and `server/src/plugin.ts`). `OPENBOTS_SIGNUP_MODE` is not read.
An invitation to an organization is still for its address only: someone else who has the link
can neither see nor accept it, and a GitHub or Google sign-up from the link joins only when the
provider verified the invited address. Who may then set up Bots is the [waitlist](#waitlist)'s
to say.

## Waitlist

While a PostHog feature flag is on for a person, they are held: they can sign up, sign in and
sign out, and they see that they are on the waitlist, but they cannot set up Bots
(`server/src/waitlist/`). The server enforces it, not only the apps. Every request a held
account makes with a session or an API key answers 403 `WAITLISTED`, except `GET /api/v1/me`
(which says `waitlisted: true`), reading and accepting a teammate's invitation
(`/api/v1/invitations/{id}`), and better-auth's sign-in, sign-out and profile endpoints under
`/api/auth`. So a held account cannot make an organization or a Bot, start a computer, start a
trial or a plan, make an API key or pair a device. A route added later is closed to a held
account until it is listed in `HELD_ALLOWED`.

Who is held:

- A person is let in the first time the flag is off for them, or when they join an organization
  through a teammate's invitation. That is stored (`users.admitted_at`), and someone let in is
  never held again, whatever the flag says later.
- Everyone who had an account before the waitlist shipped was let in by its migration.
- While PostHog does not answer, or answers with an error, a person not yet let in is held and
  nothing is stored. A held answer is kept in memory for a minute, so not every request asks.
- Without `OPENBOTS_WAITLIST_POSTHOG_KEY` there is no waitlist: nobody is held, and everyone seen
  is stored as let in, so turning the waitlist on later locks out nobody already using the
  service.

PostHog is asked with `POST <host>/flags?v=2` and is sent the project key, the flag's key and the
person's OpenBots user id as `distinct_id`, nothing else: no email, name or organization.

| Variable                         | Default                    | What                                                                                                                          |
| -------------------------------- | -------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `OPENBOTS_WAITLIST_POSTHOG_KEY`  | none                       | The PostHog project API key (`phc_...`), a secret (or `OPENBOTS_WAITLIST_POSTHOG_KEY_FILE`). Without it there is no waitlist. |
| `OPENBOTS_WAITLIST_POSTHOG_HOST` | `https://us.i.posthog.com` | PostHog's address: `https://eu.i.posthog.com` for the EU cloud.                                                               |
| `OPENBOTS_WAITLIST_FLAG`         | `cloud-waitlist`           | The flag's key. On for a person holds them.                                                                                   |

To make the flag in PostHog: Feature flags, New feature flag, key `cloud-waitlist` (or the one
you set), served to all users at the rollout you want held (100% holds every new account),
then save it with the flag enabled. To let new people in, lower the rollout (0% lets everyone
in) rather than disabling or deleting the flag: the server reads a flag it cannot find as no
answer, and holds everyone not yet let in. Release conditions can only use the person's id,
since that is all the server sends; to let one person in through PostHog, add a condition on
their `distinct_id` (their OpenBots user id) with the flag off for it.

To let one person in without PostHog, by their user id or email, in the managed server image:

```sh
openbots waitlist admit person@example.com
# or, from the repository
DATABASE_URL=... OPENBOTS_MASTER_KEY=... pnpm --filter @openbots/ee-server waitlist admit <user id>
```

Their next request goes through, on every server.

## Billing

Plans, the computer hour allowance, overage and the spending limits are in
`server/src/billing/`, and section 21.10 of the technical plan says how they
work. Pro is $20 a seat a month, Team $18 a seat with two seats at least, and
a first checkout starts a 14 day trial with a card that stops at 20 computer
hours. Each seat brings 100 computer hours a period; past them work stops,
unless an owner or admin allows overage at $0.20 an hour under a spending
limit (by default the monthly seat total). A change of plan that raises the
price is charged prorated now; one that lowers it gives no credit, the lower
price starts at renewal, and the hours already granted stay until then, as
for a removed seat. Going back up within the same period costs nothing more.
New computer work is checked before it starts: runs, coding sessions, the
member's own start, and a stdio connector, a repository checkout or a rescue
that would start a stopped computer. A coding agent's sign-in, model
connections and coding attachments are not checked, so a member at a limit
can still sign in and fix their setup.

| Variable                                | Default                   | What                                                                                                                                                    |
| --------------------------------------- | ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `STRIPE_SECRET_KEY`                     | none                      | Stripe's API key. Without it plans, limits and the ledger still work from the database, no overage is reported, and checkout and the portal answer 503. |
| `STRIPE_WEBHOOK_SECRET`                 | none                      | Verifies `POST /api/v1/billing/webhook`. Without it the webhook answers 503.                                                                            |
| `STRIPE_PRICE_PRO`, `STRIPE_PRICE_TEAM` | none                      | The seat prices.                                                                                                                                        |
| `STRIPE_PRICE_OVERAGE`                  | none                      | The metered price for computer hours past the allowance, on the meter both plans share. Without it no overage is reported.                              |
| `STRIPE_METER_EVENT`                    | `openbots_computer_hours` | That meter's event name.                                                                                                                                |
| `OPENBOTS_BILLING`                      | `on`                      | `off` admits all computer work and records no usage, for a development server; refused with `NODE_ENV=production`.                                      |

Make the Stripe objects once per account (test and live mode are separate),
which prints every value above but the key:

```sh
STRIPE_SECRET_KEY=sk_test_... pnpm --filter @openbots/ee-server setup-stripe --app-url https://app.example.com
```

The webhook endpoint is `<OPENBOTS_PUBLIC_URL>/api/v1/billing/webhook`, for
`checkout.session.completed`, `customer.subscription.created`,
`customer.subscription.updated`, `customer.subscription.deleted`,
`invoice.paid` and `invoice.payment_failed`. The webhook is the only thing
that records a purchase.

To compare the usage ledger with what Fly billed for the Sprites, which
reports and changes nothing (exit 2 when an organization was metered past
the provider's bill):

```sh
DATABASE_URL=... pnpm --filter @openbots/ee-server reconcile --since 2026-11-01 --until 2026-12-01 --csv usage.csv
```

Without `--csv` it asks the Sprites API with `OPENBOTS_SPRITES_TOKEN`. That
adapter is written from assumptions about the API and has not been checked
against a real account; an export with `name` and `awake_seconds` (or
`awake_hours`) columns works today.

## Regenerating the API

After changing a route, regenerate the document and the web types:

```sh
pnpm --filter @openbots/ee-server openapi
pnpm exec prettier --write ee/server/openapi.json
pnpm --filter @openbots/ee-web generate
```
