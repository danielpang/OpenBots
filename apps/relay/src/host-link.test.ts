import { ed25519 } from '@noble/curves/ed25519.js';
import { describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { fromBase64Url, helloMessage, hostIdFor, toBase64Url } from './identity.js';
import { MemoryRegistry } from './registry.js';
import { hello, hostPath, linkHost, makeHost, Peer, startRelay, wsUrl } from './test/helpers.js';

describe('host link', () => {
  it('challenges on open and links a host whose hello verifies', async () => {
    const relay = await startRelay();
    const host = makeHost();
    const peer = await Peer.open(wsUrl(relay, hostPath(host)));
    const challenge = await peer.text();
    expect(challenge).toMatchObject({ type: 'challenge', v: 1 });
    expect(fromBase64Url(String(challenge.nonce))).toHaveLength(32);
    peer.send(hello(host, challenge));
    expect(await peer.text()).toEqual({ type: 'linked', v: 1, hostId: host.hostId });
  });

  it('closes 4401 for a signature that does not verify', async () => {
    const relay = await startRelay();
    const host = makeHost();
    const peer = await Peer.open(wsUrl(relay, hostPath(host)));
    const challenge = await peer.text();
    // A signature over some other nonce.
    const sig = ed25519.sign(helloMessage(new Uint8Array(32)), host.secretKey);
    peer.send({ ...hello(host, challenge), sig: toBase64Url(sig) });
    expect(await peer.text()).toMatchObject({ type: 'error', code: 'unauthorized' });
    expect((await peer.closed).code).toBe(4401);
  });

  it('closes 4401 for a host id that is not the hash of the key', async () => {
    const relay = await startRelay();
    const host = makeHost();
    const other = makeHost();
    const peer = await Peer.open(wsUrl(relay, hostPath(makeHost())));
    const challenge = await peer.text();
    peer.send({ ...hello(host, challenge), hostId: other.hostId });
    expect(other.hostId).not.toBe(hostIdFor(host.publicKey));
    expect((await peer.closed).code).toBe(4401);
  });

  it('closes 4400 for a hello whose host id is malformed', async () => {
    const relay = await startRelay();
    const host = makeHost();
    const peer = await Peer.open(wsUrl(relay, hostPath(host)));
    const challenge = await peer.text();
    peer.send({ ...hello(host, challenge), hostId: 'NOT-A-HOST' });
    expect(await peer.text()).toMatchObject({ type: 'error', code: 'protocol' });
    expect((await peer.closed).code).toBe(4400);
  });

  it('refuses an upgrade without a host id, or with a malformed one, with 400', async () => {
    const relay = await startRelay();
    for (const path of ['/v1/host', '/v1/host?hostId=', '/v1/host?hostId=NOT-A-HOST']) {
      const socket = new WebSocket(wsUrl(relay, path));
      const status = await new Promise<number | undefined>((resolve) => {
        socket.on('unexpected-response', (_req, res) => resolve(res.statusCode));
        socket.on('error', () => resolve(undefined));
      });
      expect(status).toBe(400);
    }
  });

  it('closes 4401 for a hello that proves another host id than the URL', async () => {
    const relay = await startRelay();
    const host = makeHost();
    const peer = await Peer.open(wsUrl(relay, hostPath(makeHost())));
    peer.send(hello(host, await peer.text()));
    expect(await peer.text()).toMatchObject({ type: 'error', code: 'unauthorized' });
    expect((await peer.closed).code).toBe(4401);
  });

  it('takes the lease once linked and gives it up when the link goes', async () => {
    const registry = new MemoryRegistry();
    const relay = await startRelay({ registry });
    const host = makeHost();
    const peer = await linkHost(relay, host);
    expect(await registry.owner(host.hostId)).toMatchObject({
      nodeId: relay.nodeId,
      streams: true,
    });
    peer.socket.close();
    await peer.closed;
    await vi.waitFor(async () => expect(await registry.owner(host.hostId)).toBeNull());
  });

  it('closes 4400 when no hello comes in time', async () => {
    const relay = await startRelay({ timing: { helloTimeoutMs: 50 } });
    const peer = await Peer.open(wsUrl(relay, hostPath(makeHost())));
    await peer.text();
    expect(await peer.text()).toMatchObject({ type: 'error', code: 'protocol' });
    expect((await peer.closed).code).toBe(4400);
  });

  it('closes 4400 for a binary frame before linked', async () => {
    const relay = await startRelay();
    const peer = await Peer.open(wsUrl(relay, hostPath(makeHost())));
    await peer.text();
    peer.send(Buffer.from([0, 0, 0, 1, 42]));
    expect((await peer.closed).code).toBe(4400);
  });

  it('closes 4400 for a malformed hello', async () => {
    const relay = await startRelay();
    const host = makeHost();
    const peer = await Peer.open(wsUrl(relay, hostPath(host)));
    const challenge = await peer.text();
    peer.send({ ...hello(host, challenge), publicKey: 'not base64url!' });
    expect((await peer.closed).code).toBe(4400);
  });

  it('closes 4400 for an unknown frame type once linked', async () => {
    const relay = await startRelay();
    const peer = await linkHost(relay, makeHost());
    peer.send({ type: 'subscribe' });
    expect(await peer.text()).toMatchObject({ type: 'error', code: 'protocol' });
    expect((await peer.closed).code).toBe(4400);
  });

  it('closes 1009 for a binary frame over 65,540 bytes', async () => {
    const relay = await startRelay();
    const peer = await linkHost(relay, makeHost());
    peer.send(Buffer.alloc(65_541));
    expect((await peer.closed).code).toBe(1009);
  });

  it('closes 1009 for a text frame over 64 KiB', async () => {
    const relay = await startRelay();
    const peer = await linkHost(relay, makeHost());
    peer.send(JSON.stringify({ type: 'close', pad: 'x'.repeat(65_536) }));
    expect((await peer.closed).code).toBe(1009);
  });

  it('pings the link and closes 1001 when the pongs stop', async () => {
    // The relay and this peer share one event loop, so a stall in it delays the peer's pongs too.
    // The pong timeout is a full second so that a stall on a busy machine is not taken for a
    // link that stopped answering before the test pauses it.
    const relay = await startRelay({ timing: { pingIntervalMs: 20, pongTimeoutMs: 1_000 } });
    const peer = await linkHost(relay, makeHost());
    let pings = 0;
    peer.socket.on('ping', () => (pings += 1));
    // ws answers pings by itself; pausing the socket stops it reading them.
    await vi.waitFor(() => expect(pings).toBeGreaterThan(0), { timeout: 5_000 });
    peer.socket.pause();
    // Three times the pong timeout, so a busy machine still runs a keepalive tick in it.
    await new Promise((resolve) => setTimeout(resolve, 3_000));
    peer.socket.resume();
    expect((await peer.closed).code).toBe(1001);
  }, 15_000);
});
