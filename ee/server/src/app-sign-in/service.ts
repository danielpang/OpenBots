import { createHash, timingSafeEqual } from 'node:crypto';
import { wsEvent } from '@openbots/shared';
import { and, eq, isNull, lte, or, sql } from 'drizzle-orm';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import type { Auth } from '@openbots/server/auth';
import type { Config } from '@openbots/server/config';
import type { CurrentUser } from '@openbots/server/context';
import { schema, type Db } from '@openbots/server/db/client';
import { asDirectory, inWorkspace, rowsOf } from '@openbots/server/db/scope';
import { DomainError } from '@openbots/server/errors';
import { publishEvent, type Infra } from '@openbots/server/infra/index';
import type { Logger } from '@openbots/server/logger';
import { recordAudit, userActor } from '@openbots/server/services/audit';
import {
  PAIRING_CODE_BYTES,
  TOUCH_INTERVAL_MS,
  completePairing,
  createPairing,
  fromBase64url,
  pairingInvalid,
  spendPairing,
  undoPairing,
  type DeviceRow,
  type PairRequest,
  type PairResult,
  type PairingRow,
} from '@openbots/server/services/devices';
import type { AppSessionApi } from './plugin.js';

// Signing the iOS and Mac apps in through the browser, so the hosted
// service needs no QR code (plan 7-8; docs/SELF_HOSTING.md#app-sign-in-managed-service).
// The managed build's: a self-hosted install has none of it, and its apps
// reach it by pairing or with an address.
//
// 1. The app makes a PKCE verifier, and opens the system browser at the web
//    app's /app-sign-in with its S256 challenge and a state of its own.
// 2. Signed in there (email, GitHub, Google or Apple, as the service's
//    sign-up policy allows), the person confirms. `POST
//    /api/v1/app-sign-in/codes`, from that browser session only, makes a
//    one-time code: an ordinary device pairing (the core's
//    services/devices.ts) for them in their active organization, good for 5
//    minutes and once, stored as its hash, with the challenge beside it. The
//    page sends the browser to `openbots://app-sign-in#code=...&state=...`.
// 3. The app trades the code and its verifier for its own credential:
//    - the iOS app at `POST /api/v1/app-sign-in/pair`, as a QR code's at
//      `POST /devices/pair`, for a device API key;
//    - the Mac app at `POST /api/v1/app-sign-in/session`, for a session (the
//      Mac app shows the whole web app, whose credential and invitation
//      routes a device key may not use). The session is a device too, in
//      Settings > Devices: revoking it deletes the session (the core's
//      revokeDevice), and signing out or the session ending revokes it
//      (`revokeSessionDevices`, through plugin.ts).
//
// The verifier is what makes a caught redirect useless: another app that
// registered `openbots://` gets the code but not the verifier. The core's
// `POST /devices/pair` never spends such a code. Both routes that take a
// code are rate-limited per client and per code.

export const APP_SIGN_IN_PLATFORMS = ['ios', 'desktop'] as const;
export type AppSignInPlatform = (typeof APP_SIGN_IN_PLATFORMS)[number];

/** An S256 challenge: the base64url SHA-256 of a verifier, 43 characters. */
export const CODE_CHALLENGE = /^[A-Za-z0-9_-]{43}$/;

const PLATFORM_NAMES: Record<AppSignInPlatform, string> = { ios: 'iOS app', desktop: 'Mac app' };

/** RFC 7636 S256: the base64url SHA-256 of the verifier, compared in constant time. */
export function verifierMatches(verifier: string | undefined, challenge: string): boolean {
  if (typeof verifier !== 'string' || !/^[A-Za-z0-9._~-]{43,128}$/.test(verifier)) return false;
  const computed = Buffer.from(createHash('sha256').update(verifier).digest('base64url'));
  const expected = Buffer.from(challenge);
  return computed.length === expected.length && timingSafeEqual(computed, expected);
}

/**
 * Which pairings an app's route may spend (`spendPairing`'s `accept`): only
 * an app sign-in's, made for that app, with the verifier of its challenge.
 * The iOS app's code never makes a web session, the Mac app's never a
 * device key, and neither a QR code.
 */
export const acceptAppSignIn =
  (platform: AppSignInPlatform, verifier: string) => (pairing: PairingRow) =>
    pairing.codeChallenge !== null &&
    pairing.appPlatform === platform &&
    verifierMatches(verifier, pairing.codeChallenge);

/**
 * A one-time code for the app that opened the browser, for the signed-in
 * caller in their active organization. Only a browser session may ask: an
 * API key (a device's included) answers 403, so a device cannot mint
 * credentials for another one.
 */
export async function createAppSignInCode(input: {
  db: Db;
  config: Config;
  user: CurrentUser;
  platform: AppSignInPlatform;
  codeChallenge: string;
}): Promise<{ code: string; expiresAt: string }> {
  const { db, config, user, platform, codeChallenge } = input;
  if (user.via !== 'session') {
    throw new DomainError(403, 'SESSION_REQUIRED', 'Sign in on the web to sign an app in.');
  }
  if (!CODE_CHALLENGE.test(codeChallenge)) {
    throw new DomainError(400, 'VALIDATION_FAILED', 'codeChallenge must be an S256 challenge');
  }
  const pairing = await createPairing({
    db,
    config,
    workspaceId: user.workspaceId,
    ownerId: user.id,
    name: PLATFORM_NAMES[platform],
    createdBy: 'app',
    actor: userActor(user),
    codeChallenge,
    appPlatform: platform,
  });
  return { code: pairing.qr.code, expiresAt: pairing.expiresAt };
}

/**
 * `POST /app-sign-in/pair`: the iOS app's side. The core's pairing, which
 * makes the device and its API key, for an iOS app sign-in's code with its
 * verifier only.
 */
export function completeAppPairing(input: {
  db: Db;
  auth: Auth;
  config: Config;
  infra: Pick<Infra, 'bus'>;
  body: PairRequest & { codeVerifier: string };
}): Promise<PairResult> {
  const { codeVerifier, ...body } = input.body;
  return completePairing({
    ...input,
    body,
    accept: acceptAppSignIn('ios', codeVerifier),
  });
}

export interface AppSessionResult {
  device: { id: string; name: string; platform: 'desktop'; createdAt: string };
  user: { id: string; name: string };
  /** The session cookie, as Set-Cookie headers, for the route to pass on. */
  cookies: string[];
}

/**
 * `POST /app-sign-in/session`: spends a code an app sign-in made for the
 * Mac app (only such a code, and only with its verifier), then makes a
 * session for its owner in its organization and the device that holds it.
 * Whatever fails after the code is spent is undone and the code given back.
 */
export async function completeAppSession(input: {
  db: Db;
  auth: Auth;
  config: Config;
  infra: Pick<Infra, 'bus'>;
  body: { code: string; codeVerifier: string; name: string };
  /** The caller's address and user agent, for the session row. */
  headers: Headers;
}): Promise<AppSessionResult> {
  const { db, auth, infra, body, headers } = input;
  const code = fromBase64url(body.code, PAIRING_CODE_BYTES);
  if (!code) throw pairingInvalid();
  const { workspaceId, pairing } = await spendPairing(db, code, {
    accept: acceptAppSignIn('desktop', body.codeVerifier),
  });

  let sessionId: string | null = null;
  let device: DeviceRow;
  let cookies: string[];
  const ownerId = pairing.ownerId;
  try {
    if (!ownerId) throw pairingInvalid();
    // The endpoint plugin.ts adds; the core's `Auth` does not name it.
    const api = auth.api as unknown as AppSessionApi;
    const res = await api.createAppSession({
      body: { userId: ownerId, workspaceId },
      headers,
      asResponse: true,
    });
    if (!res.ok) {
      const problem = (await res.json().catch(() => ({}))) as { code?: string; message?: string };
      throw new DomainError(
        res.status as ContentfulStatusCode,
        problem.code ?? 'APP_SIGN_IN_FAILED',
        problem.message ?? 'The app could not be signed in',
      );
    }
    sessionId = ((await res.json()) as { session: { id: string } }).session.id;
    cookies = res.headers.getSetCookie();
    const session = sessionId;
    device = await inWorkspace(workspaceId, async () => {
      const [row] = await db
        .insert(schema.devices)
        .values({
          workspaceId,
          ownerId,
          name: body.name,
          platform: 'desktop',
          sessionId: session,
          lastSeenAt: new Date(),
        })
        .returning();
      return row!;
    });
  } catch (error) {
    // No device, no session: a session nobody can see in Devices could not be revoked there.
    if (sessionId) {
      const id = sessionId;
      await asDirectory(() => db.delete(schema.sessions).where(eq(schema.sessions.id, id))).catch(
        () => undefined,
      );
    }
    await undoPairing(db, {
      workspaceId,
      pairing,
      apiKeyId: null,
      createdOwner: false,
      ownerId,
    });
    throw error;
  }

  const owner = ownerId;
  const [ownerRow] = await db
    .select({ name: schema.users.name })
    .from(schema.users)
    .where(eq(schema.users.id, owner));
  await inWorkspace(workspaceId, async () => {
    await recordAudit(db, {
      workspaceId,
      actor: { type: 'user', id: owner },
      action: 'device.paired',
      targetType: 'device',
      targetId: device.id,
      metadata: {
        name: device.name,
        platform: device.platform,
        pairingId: pairing.id,
        via: 'app_sign_in',
        createdOwner: false,
      },
    });
    await publishEvent(
      infra.bus,
      wsEvent(
        'device.paired',
        {
          device: {
            id: device.id,
            name: device.name,
            platform: device.platform,
            createdAt: device.createdAt.toISOString(),
            revokedAt: null,
          },
        },
        { user_id: owner, workspace_id: workspaceId },
      ),
    );
  });
  return {
    device: {
      id: device.id,
      name: device.name,
      platform: 'desktop',
      createdAt: device.createdAt.toISOString(),
    },
    user: { id: owner, name: ownerRow?.name ?? '' },
    cookies,
  };
}

/**
 * The organization of the device that holds this session
 * (openbots_session_device_workspace(), drizzle/0051), or null: a Mac's
 * session may switch to another organization, and its device stays in the
 * one it was made in. Ask it only with a session the server has in hand (a
 * request's own, or one being deleted); the device is then read and changed
 * in that organization, checked against the session's user there.
 */
export async function sessionDeviceWorkspace(db: Db, sessionId: string): Promise<string | null> {
  const result = await db.execute<{ id: string | null }>(
    sql`select openbots_session_device_workspace(${sessionId}::uuid) as id`,
  );
  return rowsOf<{ id: string | null }>(result)[0]?.id ?? null;
}

const touched = new Map<string, number>();

/**
 * When a Mac signed in through the browser was last seen, as the core's
 * `touchDevice` does for a device key: at most once a minute per session
 * (per process here). The device is found in its own organization, which
 * the session may have switched away from, and only as the session's user's.
 */
export async function touchSessionDevice(
  db: Db,
  { sessionId, userId }: { sessionId: string; userId: string },
  now = Date.now(),
): Promise<void> {
  const key = `session:${sessionId}`;
  const last = touched.get(key);
  if (last !== undefined && now - last < TOUCH_INTERVAL_MS) return;
  if (touched.size > 10_000) touched.clear();
  touched.set(key, now);
  const workspaceId = await sessionDeviceWorkspace(db, sessionId);
  if (!workspaceId) return;
  const cutoff = new Date(now - TOUCH_INTERVAL_MS);
  await inWorkspace(workspaceId, () =>
    db
      .update(schema.devices)
      .set({ lastSeenAt: new Date(now) })
      .where(
        and(
          eq(schema.devices.workspaceId, workspaceId),
          eq(schema.devices.sessionId, sessionId),
          eq(schema.devices.ownerId, userId),
          isNull(schema.devices.revokedAt),
          or(isNull(schema.devices.lastSeenAt), lte(schema.devices.lastSeenAt, cutoff)),
        ),
      ),
  );
}

/**
 * Marks the device that held this session revoked, in the device's own
 * organization: the one it was made in, whichever the session has switched
 * to since. Only the session's own user's device. The device row keeps its
 * name for the Devices list's history; the foreign key clears its session
 * once the row is gone.
 *
 * Never throws: the session ends whatever happens here. A failure is logged
 * by its kind only, never with the session or its token.
 */
export async function revokeSessionDevices(
  db: Db,
  logger: Logger,
  session: { id: string; userId: string },
): Promise<void> {
  try {
    const workspaceId = await sessionDeviceWorkspace(db, session.id);
    if (!workspaceId) return;
    await inWorkspace(workspaceId, () =>
      db.transaction(async (tx) => {
        const revoked = await tx
          .update(schema.devices)
          .set({ revokedAt: new Date() })
          .where(
            and(
              eq(schema.devices.workspaceId, workspaceId),
              eq(schema.devices.sessionId, session.id),
              eq(schema.devices.ownerId, session.userId),
              isNull(schema.devices.revokedAt),
            ),
          )
          .returning({
            id: schema.devices.id,
            name: schema.devices.name,
            platform: schema.devices.platform,
          });
        for (const device of revoked) {
          await recordAudit(tx as unknown as Db, {
            workspaceId,
            actor: { type: 'user', id: session.userId },
            action: 'device.revoked',
            targetType: 'device',
            targetId: device.id,
            metadata: { name: device.name, platform: device.platform, via: 'session_ended' },
          });
        }
      }),
    );
  } catch (error) {
    logger.error(
      {
        error: error instanceof Error ? error.name : typeof error,
        code: (error as { code?: unknown } | null)?.code ?? null,
      },
      'revoking the device of an ended session failed',
    );
  }
}
