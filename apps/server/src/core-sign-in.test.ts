import { createHash, randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPairing } from './services/devices.js';
import { SYSTEM_ACTOR } from './services/audit.js';
import { ORIGIN, createTestApp, type TestApp } from './test-app.js';

// The core alone, with no managed extensions: app sign-in through the
// browser and Sign in with Apple are the managed build's (ee/server), so a
// self-hosted server serves neither, reports neither, and its QR code
// pairing takes no PKCE verifier and spends no app sign-in code.

const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64url');

let peers = 0;
const freshPeer = () => `198.51.100.${(peers++ % 250) + 1}`;

function request(t: TestApp, method: string, path: string, body?: unknown, cookie?: string) {
  return t.app.request(
    path,
    {
      method,
      headers: {
        origin: ORIGIN,
        ...(cookie ? { cookie } : {}),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    },
    {
      incoming: {
        socket: { remoteAddress: freshPeer(), remotePort: 50_000, remoteFamily: 'IPv4' },
      },
    },
  );
}

const pairBody = (code: string, extra: Record<string, unknown> = {}) => ({
  code,
  name: "Ada's iPhone",
  platform: 'ios',
  publicKey: b64(randomBytes(32)),
  pushKey: b64(randomBytes(32)),
  ...extra,
});

describe('sign-in on the core alone', () => {
  let t: TestApp;
  let cookie: string;

  beforeAll(async () => {
    t = await createTestApp();
    cookie = (await t.signUp('ada@example.com')).cookie!;
  });
  afterAll(() => t.close());

  it('serves no app sign-in routes', async () => {
    const verifier = b64(randomBytes(32));
    for (const [path, body] of [
      ['/api/v1/app-sign-in/codes', { platform: 'ios', codeChallenge: b64(randomBytes(32)) }],
      ['/api/v1/app-sign-in/pair', pairBody(b64(randomBytes(32)), { codeVerifier: verifier })],
      ['/api/v1/app-sign-in/session', { code: b64(randomBytes(32)), codeVerifier: verifier }],
    ] as const) {
      const res = await request(t, 'POST', path, body, cookie);
      expect(res.status, path).toBe(404);
    }
  });

  it('reports neither app sign-in nor Apple in the capabilities', async () => {
    const caps = (await (await t.app.request('/api/v1/capabilities')).json()) as Record<
      string,
      unknown
    >;
    expect(caps.oauth).toEqual({ github: false, google: false });
    expect(caps).not.toHaveProperty('appSignIn');
    expect(caps).not.toHaveProperty('nativeAppleSignIn');
  });

  it('has no Apple provider, and takes no cross-site post at its callback', async () => {
    const social = await request(t, 'POST', '/api/auth/sign-in/social', {
      provider: 'apple',
      callbackURL: '/',
    });
    expect(social.status).toBeGreaterThanOrEqual(400);
    expect(social.headers.get('location')).toBeNull();

    const callback = await t.app.request('/api/auth/callback/apple', {
      method: 'POST',
      headers: {
        origin: 'https://appleid.apple.com',
        cookie,
        'content-type': 'application/x-www-form-urlencoded',
      },
      body: 'state=x&code=y',
    });
    // A cross-site post that carries a cookie is refused, as at any other path.
    expect(callback.status).toBe(403);
  });

  it('pairs from a QR code with no verifier only, and never spends a code with a challenge', async () => {
    const withVerifier = await request(t, 'POST', '/api/v1/devices/pair', {
      ...pairBody(b64(randomBytes(32))),
      codeVerifier: b64(randomBytes(32)),
    });
    expect(withVerifier.status).toBe(400);

    // A pairing stored with a challenge (as the managed build's app sign-in
    // makes) is not a QR code: the core's route refuses it.
    const workspaceId = await t.defaultOrganization();
    const ownerId = await t.userId('ada@example.com');
    const verifier = b64(randomBytes(32));
    const pairing = await t.inOrganization(() =>
      createPairing({
        db: t.deps.db,
        config: t.deps.config,
        workspaceId,
        ownerId,
        createdBy: 'app',
        actor: SYSTEM_ACTOR,
        codeChallenge: createHash('sha256').update(verifier).digest('base64url'),
        appPlatform: 'ios',
      }),
    );
    const refused = await request(t, 'POST', '/api/v1/devices/pair', pairBody(pairing.qr.code));
    expect(refused.status).toBe(401);
    expect(await refused.json()).toMatchObject({ code: 'PAIRING_INVALID' });
  });
});
