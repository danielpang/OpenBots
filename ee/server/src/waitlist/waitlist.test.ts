import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { schema } from '@openbots/server/db/client';
import { ORIGIN, createTestApp, type TestApp } from '@openbots/server/test-app';
import { managedExtensions } from '../index.js';
import { emailTo, mailbox, post, signIn, signUpByEmail, sessionOf } from '../testing.js';
import { runWaitlist, WAITLIST_USAGE } from './command.js';
import { DEFAULT_POSTHOG_HOST, DEFAULT_WAITLIST_FLAG, waitlistFromEnv } from './config.js';
import { HELD_MS } from './index.js';
import { evaluateFlag } from './posthog.js';

// The waitlist (index.ts): open sign-up, a held account refused everything
// but itself and a teammate's invitation, and who is let in and when.
// PostHog is faked at the fetch boundary.

const KEY = 'phc_testprojectkey123';
const CONFIG = { apiKey: KEY, host: 'https://posthog.test', flag: 'cloud-waitlist' };

/** A PostHog that answers the flag per user id, or not at all. */
function fakePosthog() {
  const state = {
    on: new Set<string>(),
    down: false as boolean | number,
    requests: [] as { url: string; body: Record<string, unknown> }[],
  };
  const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    state.requests.push({ url: String(input), body });
    if (state.down === true) throw new TypeError('fetch failed');
    if (typeof state.down === 'number') return new Response('nope', { status: state.down });
    const id = body.distinct_id as string;
    return Response.json({
      flags: { 'cloud-waitlist': { key: 'cloud-waitlist', enabled: state.on.has(id) } },
      errorsWhileComputingFlags: false,
    });
  });
  return { state, fetch };
}

describe('the waitlist', () => {
  let t: TestApp;
  const mail = mailbox();
  const posthog = fakePosthog();
  const clock = { now: Date.parse('2026-12-10T12:00:00Z') };
  let owner: string;
  let orgId: string;

  const call = (cookie: string, method: string, path: string, body?: unknown) =>
    t.app.request(`/api/v1${path}`, {
      method,
      headers: {
        origin: ORIGIN,
        cookie,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });

  const admittedAt = async (email: string) =>
    (
      await t.db
        .select({ at: schema.users.admittedAt })
        .from(schema.users)
        .where(eq(schema.users.email, email))
    )[0]?.at ?? null;

  /** Signs up with the flag on for them, so they start held. */
  async function heldAccount(email: string) {
    posthog.state.on.add(await idAfterSignUp(email));
    const cookie = sessionOf(await signIn(t, email))!;
    return { cookie, id: await t.userId(email) };
  }

  async function idAfterSignUp(email: string) {
    // The flag is asked on the first request, not at sign-up.
    const { res } = await signUpByEmail(t, mail, email);
    expect(res.status).toBe(200);
    return t.userId(email);
  }

  beforeAll(async () => {
    t = await createTestApp(
      { OPENBOTS_DEPLOYMENT: 'managed' },
      {
        extensions: managedExtensions({
          email: emailTo(mail),
          waitlist: CONFIG,
          waitlistOptions: { fetch: posthog.fetch, now: () => clock.now },
        }),
      },
    );
    const first = await signUpByEmail(t, mail, 'owner@example.com');
    owner = first.cookie!;
    const org = await call(owner, 'POST', '/organizations', { name: 'Team' });
    expect(org.status).toBe(201);
    orgId = ((await org.json()) as { id: string }).id;
  });
  afterAll(() => t.close());
  beforeEach(() => {
    posthog.state.down = false;
    clock.now += HELD_MS + 1;
  });

  it('lets anyone sign up and sign in, and tells a held account it is waiting', async () => {
    const { cookie } = await heldAccount('held@example.com');
    const me = await call(cookie, 'GET', '/me');
    expect(me.status).toBe(200);
    expect(await me.json()).toMatchObject({
      user: { email: 'held@example.com' },
      workspace: null,
      waitlisted: true,
    });
    // No organization of their own, so no Bots either.
    const created = await call(cookie, 'POST', '/organizations', { name: 'Mine' });
    expect(created.status).toBe(403);
    expect(await created.json()).toMatchObject({ code: 'WAITLISTED' });
    expect(await admittedAt('held@example.com')).toBeNull();
    // Signing out still works.
    expect((await post(t, '/api/auth/sign-out', {}, cookie)).status).toBe(200);
  });

  it('refuses a held member Bots, the computer, a trial and API keys, by session or key', async () => {
    const { cookie, id } = await heldAccount('member@example.com');
    // As though they were in an organization already: the hold is checked first.
    await t.addMember(id, orgId, 'admin');
    await t.switchOrganization(cookie, orgId);
    const refused: [string, string, unknown?][] = [
      ['POST', '/bots', { name: 'Helper' }],
      ['POST', '/computer/start'],
      ['POST', '/billing/checkout', { plan: 'pro' }],
      ['POST', '/api-keys', { name: 'mine' }],
      ['POST', '/devices/pairings', { name: 'Phone' }],
      ['POST', '/app-sign-in/codes', { platform: 'desktop', codeChallenge: 'a'.repeat(43) }],
      ['GET', '/bots'],
    ];
    for (const [method, path, body] of refused) {
      const res = await call(cookie, method, path, body);
      expect(res.status, `${method} ${path}`).toBe(403);
      expect(await res.json(), `${method} ${path}`).toMatchObject({ code: 'WAITLISTED' });
    }
    // Nor through better-auth's own key endpoint.
    const direct = await post(t, '/api/auth/api-key/create', { name: 'direct' }, cookie);
    expect(direct.status).toBe(403);
    expect(await direct.json()).toMatchObject({ code: 'WAITLISTED' });
    expect(
      await t.db.select().from(schema.apikeys).where(eq(schema.apikeys.referenceId, id)),
    ).toEqual([]);
    // A key made by the server itself is held all the same.
    const key = await t.deps.auth.api.createApiKey({
      body: { userId: id, name: 'held', expiresIn: null },
    });
    const byKey = await t.app.request('/api/v1/bots', {
      method: 'POST',
      headers: { authorization: `Bearer ${key.key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Helper' }),
    });
    expect(byKey.status).toBe(403);
    expect(await byKey.json()).toMatchObject({ code: 'WAITLISTED' });
    const bots = await t.db.select().from(schema.bots).where(eq(schema.bots.ownerId, id));
    expect(bots).toEqual([]);
  });

  it('lets a person in when the flag turns off, and keeps them in when it turns on again', async () => {
    const { cookie, id } = await heldAccount('later@example.com');
    expect((await call(cookie, 'GET', '/bots')).status).toBe(403);
    posthog.state.on.delete(id);
    // Within the minute the held answer is kept.
    expect((await call(cookie, 'GET', '/bots')).status).toBe(403);
    clock.now += HELD_MS + 1;
    const me = await call(cookie, 'GET', '/me');
    expect(await me.json()).toMatchObject({ waitlisted: false });
    expect(await admittedAt('later@example.com')).toBeInstanceOf(Date);
    // Let in for good: the flag and PostHog no longer matter.
    posthog.state.on.add(id);
    posthog.state.down = true;
    const asked = posthog.state.requests.length;
    clock.now += HELD_MS + 1;
    expect(await (await call(cookie, 'GET', '/me')).json()).toMatchObject({ waitlisted: false });
    const created = await call(cookie, 'POST', '/organizations', { name: 'Later Co' });
    expect(created.status).toBe(201);
    expect(posthog.state.requests.length).toBe(asked);
  });

  it('holds someone PostHog cannot answer for, stores nothing, and asks again after a minute', async () => {
    const id = await idAfterSignUp('unknown@example.com');
    const cookie = sessionOf(await signIn(t, 'unknown@example.com'))!;
    for (const down of [true, 500] as const) {
      posthog.state.down = down;
      clock.now += HELD_MS + 1;
      const before = posthog.state.requests.length;
      const res = await call(cookie, 'POST', '/organizations', { name: 'Nope' });
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ code: 'WAITLISTED' });
      expect(await (await call(cookie, 'GET', '/me')).json()).toMatchObject({ waitlisted: true });
      // One question for both requests: the held answer is kept.
      expect(posthog.state.requests.length).toBe(before + 1);
      expect(await admittedAt('unknown@example.com')).toBeNull();
    }
    posthog.state.down = false;
    clock.now += HELD_MS + 1;
    expect(posthog.state.on.has(id)).toBe(false);
    expect(await (await call(cookie, 'GET', '/me')).json()).toMatchObject({ waitlisted: false });
    expect(await admittedAt('unknown@example.com')).toBeInstanceOf(Date);
  });

  it('lets in someone who joins through a teammate invitation', async () => {
    const { cookie, id } = await heldAccount('teammate@example.com');
    const invitation = (await (
      await call(owner, 'POST', '/organization/invitations', { email: 'teammate@example.com' })
    ).json()) as { id: string };
    expect((await call(cookie, 'GET', `/invitations/${invitation.id}`)).status).toBe(200);
    const joined = await call(cookie, 'POST', `/invitations/${invitation.id}/accept`);
    expect(joined.status).toBe(200);
    expect(await admittedAt('teammate@example.com')).toBeInstanceOf(Date);
    // At once, though the held answer was kept a moment ago and the flag is still on.
    expect(posthog.state.on.has(id)).toBe(true);
    const me = await call(cookie, 'GET', '/me');
    expect(await me.json()).toMatchObject({ waitlisted: false, workspace: { id: orgId } });
    expect((await call(cookie, 'GET', '/bots')).status).toBe(200);
  });

  it('sends PostHog the user id alone, with the flag and the key', async () => {
    const { cookie, id } = await heldAccount('private@example.com');
    expect((await call(cookie, 'GET', '/me')).status).toBe(200);
    const mine = posthog.state.requests.filter((r) => r.body.distinct_id === id);
    expect(mine.length).toBeGreaterThan(0);
    for (const request of mine) {
      expect(request.url).toBe('https://posthog.test/flags?v=2');
      expect(request.body).toEqual({
        api_key: KEY,
        distinct_id: id,
        flag_keys_to_evaluate: ['cloud-waitlist'],
        geoip_disable: true,
      });
      expect(JSON.stringify(request.body)).not.toContain('private@example.com');
    }
  });

  it('lets the operator admit one person by id or email', async () => {
    const { cookie, id } = await heldAccount('vip@example.com');
    expect((await call(cookie, 'POST', '/organizations', { name: 'VIP' })).status).toBe(403);
    const lines: string[] = [];
    const write = (line: string) => lines.push(line);
    expect(await runWaitlist(['admit', 'VIP@example.com'], { db: t.db, write })).toBe(0);
    expect(lines.at(-1)).toBe(`Account ${id} is let in. Their next request goes through.`);
    expect(lines.join('\n')).not.toContain('vip@');
    expect(await (await call(cookie, 'GET', '/me')).json()).toMatchObject({ waitlisted: false });
    expect((await call(cookie, 'POST', '/organizations', { name: 'VIP' })).status).toBe(201);
    expect(await runWaitlist(['admit', id], { db: t.db, write })).toBe(0);
    expect(lines.at(-1)).toBe(`Account ${id} was already let in.`);
    expect(await runWaitlist(['admit', 'nobody@example.com'], { db: t.db, write })).toBe(1);
    expect(await runWaitlist(['let-in', id], { db: t.db, write })).toBe(2);
    expect(lines.at(-1)).toBe(WAITLIST_USAGE);
  });
});

describe('without a waitlist', () => {
  let t: TestApp;
  const mail = mailbox();
  const fetch = vi.fn<typeof globalThis.fetch>();

  beforeAll(async () => {
    t = await createTestApp(
      { OPENBOTS_DEPLOYMENT: 'managed' },
      {
        extensions: managedExtensions({
          email: emailTo(mail),
          waitlist: null,
          waitlistOptions: { fetch },
        }),
      },
    );
  });
  afterAll(() => t.close());

  it('holds nobody, asks nobody, and counts everyone seen as let in', async () => {
    const { cookie } = await signUpByEmail(t, mail, 'free@example.com');
    const me = await t.app.request('/api/v1/me', { headers: { cookie: cookie! } });
    expect(await me.json()).toMatchObject({ waitlisted: false });
    const org = await post(t, '/api/v1/organizations', { name: 'Free' }, cookie);
    expect(org.status).toBe(201);
    expect(fetch).not.toHaveBeenCalled();
    // So turning the waitlist on later locks out nobody already using the service.
    const [user] = await t.db
      .select({ at: schema.users.admittedAt })
      .from(schema.users)
      .where(eq(schema.users.email, 'free@example.com'));
    expect(user!.at).toBeInstanceOf(Date);
  });
});

describe('a self-hosted server', () => {
  it('says nothing about a waitlist', async () => {
    const t = await createTestApp({});
    try {
      const { cookie } = await t.signUp('owner@example.com');
      const me = await t.app.request('/api/v1/me', { headers: { cookie: cookie! } });
      expect(me.status).toBe(200);
      expect(await me.json()).not.toHaveProperty('waitlisted');
    } finally {
      await t.close();
    }
  });
});

describe('the flag', () => {
  const answer = (body: unknown, status = 200) =>
    evaluateFlag(CONFIG, 'u1', {
      fetch: async () =>
        typeof body === 'string' ? new Response(body, { status }) : Response.json(body, { status }),
    });

  it('is on, off, or unknown when PostHog cannot say', async () => {
    expect((await answer({ flags: { 'cloud-waitlist': { enabled: true } } })).answer).toBe('on');
    expect((await answer({ flags: { 'cloud-waitlist': { enabled: false } } })).answer).toBe('off');
    for (const body of [
      { flags: {} },
      { flags: { other: { enabled: false } } },
      { flags: { 'cloud-waitlist': { enabled: false } }, errorsWhileComputingFlags: true },
      { flags: { 'cloud-waitlist': { enabled: false } }, quotaLimited: ['feature_flags'] },
      'not json',
    ]) {
      expect((await answer(body)).answer, JSON.stringify(body)).toBe('unknown');
    }
    expect(await answer({}, 503)).toEqual({
      answer: 'unknown',
      failure: { reason: 'status', status: 503 },
    });
  });

  it('gives up after its timeout', async () => {
    const result = await evaluateFlag(CONFIG, 'u1', {
      timeoutMs: 10,
      fetch: (_url, init) =>
        new Promise((_resolve, reject) =>
          init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason)),
        ),
    });
    expect(result).toEqual({ answer: 'unknown', failure: { reason: 'TimeoutError' } });
  });
});

describe('waitlistFromEnv', () => {
  it('is off without a key, and defaults the host and the flag', () => {
    expect(waitlistFromEnv({})).toBeUndefined();
    expect(waitlistFromEnv({ OPENBOTS_WAITLIST_POSTHOG_KEY: '' })).toBeUndefined();
    expect(waitlistFromEnv({ OPENBOTS_WAITLIST_FLAG: 'other' })).toBeUndefined();
    expect(waitlistFromEnv({ OPENBOTS_WAITLIST_POSTHOG_KEY: KEY })).toEqual({
      apiKey: KEY,
      host: DEFAULT_POSTHOG_HOST,
      flag: DEFAULT_WAITLIST_FLAG,
    });
    expect(
      waitlistFromEnv({
        OPENBOTS_WAITLIST_POSTHOG_KEY: KEY,
        OPENBOTS_WAITLIST_POSTHOG_HOST: 'https://eu.i.posthog.com/',
        OPENBOTS_WAITLIST_FLAG: 'hold-new',
      }),
    ).toEqual({ apiKey: KEY, host: 'https://eu.i.posthog.com', flag: 'hold-new' });
  });

  it('names the setting that is wrong, never the key', () => {
    const bad = 'phc_has spaces in it';
    expect(() => waitlistFromEnv({ OPENBOTS_WAITLIST_POSTHOG_KEY: bad })).toThrow(
      /OPENBOTS_WAITLIST_POSTHOG_KEY/,
    );
    try {
      waitlistFromEnv({ OPENBOTS_WAITLIST_POSTHOG_KEY: bad });
    } catch (error) {
      expect((error as Error).message).not.toContain(bad);
    }
    for (const host of ['http://posthog.example.com', 'https://posthog.example.com/x', 'nope']) {
      expect(
        () =>
          waitlistFromEnv({
            OPENBOTS_WAITLIST_POSTHOG_KEY: KEY,
            OPENBOTS_WAITLIST_POSTHOG_HOST: host,
          }),
        host,
      ).toThrow(/OPENBOTS_WAITLIST_POSTHOG_HOST/);
    }
    expect(() =>
      waitlistFromEnv({ OPENBOTS_WAITLIST_POSTHOG_KEY: KEY, OPENBOTS_WAITLIST_FLAG: 'a b' }),
    ).toThrow(/OPENBOTS_WAITLIST_FLAG/);
  });
});
