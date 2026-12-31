import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import test from "node:test";
import { createServer } from "node:http";
import { HyperbotHttpError } from "../../packages/sdk/dist/index.js";
import { mountEventMultiplexer, openLocalApp } from "../../packages/local-app/dist/index.js";
import { createEventHub } from "../../packages/local-app/dist/ui/view.js";

function createFakeTransport() {
  const channels = new Map();
  const openedSources = [];
  const activeSources = new Set();

  class FakeBroadcastChannel {
    constructor(name) {
      this.name = name;
      this.onmessage = null;
      this.closed = false;
      let peers = channels.get(name);
      if (!peers) {
        peers = new Set();
        channels.set(name, peers);
      }
      peers.add(this);
    }
    postMessage(data) {
      if (this.closed) return;
      const peers = channels.get(this.name);
      if (!peers) return;
      const payload = structuredClone(data);
      for (const peer of [...peers]) {
        if (peer === this || peer.closed) continue;
        queueMicrotask(() => {
          if (!peer.closed) peer.onmessage?.({ data: structuredClone(payload) });
        });
      }
    }
    close() {
      this.closed = true;
      channels.get(this.name)?.delete(this);
    }
  }

  class FakeEventSource {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSED = 2;
    constructor(url) {
      this.url = String(url);
      this.readyState = FakeEventSource.CONNECTING;
      this.onopen = null;
      this.onerror = null;
      this.onmessage = null;
      this.listeners = new Map();
      openedSources.push(this);
      activeSources.add(this);
      queueMicrotask(() => {
        if (this.readyState === FakeEventSource.CLOSED) return;
        this.readyState = FakeEventSource.OPEN;
        this.onopen?.({});
      });
    }
    addEventListener(type, fn) {
      let set = this.listeners.get(type);
      if (!set) {
        set = new Set();
        this.listeners.set(type, set);
      }
      set.add(fn);
    }
    emitMessage(channel, event) {
      if (this.readyState !== FakeEventSource.OPEN) return;
      this.onmessage?.({ data: JSON.stringify({ channel, event }) });
    }
    emitUnavailable(channel) {
      if (this.readyState !== FakeEventSource.OPEN) return;
      for (const fn of this.listeners.get("channel_unavailable") ?? []) {
        fn({ data: JSON.stringify({ channel }) });
      }
    }
    fail(closed = true) {
      if (closed) {
        this.readyState = FakeEventSource.CLOSED;
        activeSources.delete(this);
      }
      this.onerror?.({});
    }
    close() {
      this.readyState = FakeEventSource.CLOSED;
      activeSources.delete(this);
    }
  }

  return { FakeBroadcastChannel, FakeEventSource, openedSources, activeSources };
}

test("EventHub acknowledges every tab joining an already open stream in the same batch", async (t) => {
  const { FakeBroadcastChannel, FakeEventSource, openedSources } = createFakeTransport();
  const connected = [];
  function join(tabId) {
    const hub = createEventHub("/api/events/stream", {
      EventSource: FakeEventSource, BroadcastChannel: FakeBroadcastChannel, tabId,
      discoveryMs: 20, debounceMs: 10, isOnline: () => true,
    });
    t.after(() => hub.destroy());
    hub.observe("/api/actions/events", 0, () => {}, (status) => {
      if (status === "connected") connected.push(tabId);
    });
  }

  join("leader");
  await t.waitFor(() => assert.deepEqual(connected, ["leader"]));
  join("second");
  join("third");
  await t.waitFor(() => assert.deepEqual([...connected].sort(), ["leader", "second", "third"]));
  assert.equal(openedSources.length, 1);
});

test("EventHub multiplexes per-tab streams and shares one EventSource across 5 tabs with leader failover", async (t) => {
  const { FakeBroadcastChannel, FakeEventSource, openedSources, activeSources } = createFakeTransport();
  const hubs = [];
  let online = true;
  const onlineListeners = new Set();
  const offlineListeners = new Set();

  function makeHub(tabId) {
    const hub = createEventHub("/api/events/stream", {
      EventSource: FakeEventSource,
      BroadcastChannel: FakeBroadcastChannel,
      origin: "http://127.0.0.1:8710",
      tabId,
      isOnline: () => online,
      onOnline: (fn) => { onlineListeners.add(fn); return () => onlineListeners.delete(fn); },
      onOffline: (fn) => { offlineListeners.add(fn); return () => offlineListeners.delete(fn); },
      onPageHide: () => () => {},
      onVisibilityVisible: () => () => {},
      discoveryMs: 25,
      debounceMs: 10,
      heartbeatMs: 60,
      leaderTimeoutMs: 180,
      followerTimeoutMs: 600,
    });
    hubs.push(hub);
    t.after(() => hub.destroy());
    return hub;
  }

  // Tab 1 opens 2 subscriptions (inbox + conversation 1) -> should coalesce into 1 EventSource.
  const tab1 = makeHub("tab-1");
  const received1 = [];
  const statuses1 = [];
  const inbox1 = tab1.observe("/api/actions/events", 0, (e) => received1.push(["inbox", e.id]), (s, r) => statuses1.push([s, Boolean(r)]));
  const conv1 = tab1.observe("/api/conversations/c1/events", 5, (e) => received1.push(["c1", e.id]), (s, r) => statuses1.push([s, Boolean(r)]));

  await sleep(60);
  assert.equal(tab1.isLeader(), true);
  assert.equal(activeSources.size, 1);
  assert.equal(openedSources.length, 1);
  const firstSubs = new URL(openedSources[0].url).searchParams.getAll("sub");
  assert.deepEqual(firstSubs, ["/api/actions/events|0", "/api/conversations/c1/events|5"]);

  // Open 4 more tabs viewing overlapping and distinct conversations/groups.
  const followerLogs = [];
  const followerHubs = [];
  const targets = [
    "/api/conversations/c2/events",
    "/api/groups/g1/events",
    "/api/conversations/c1/events",
    "/api/conversations/c3/events",
  ];
  for (let i = 0; i < targets.length; i++) {
    const hub = makeHub(`tab-${i + 2}`);
    followerHubs.push(hub);
    const events = [];
    const statuses = [];
    followerLogs.push({ path: targets[i], events, statuses });
    hub.observe("/api/actions/events", 0, (e) => events.push(["inbox", e.id]), () => {});
    hub.observe(targets[i], 0, (e) => events.push([targets[i], e.id]), (s, r) => statuses.push([s, Boolean(r)]));
  }

  await sleep(80);
  // Across 5 tabs with 10 total subscriptions, only ONE EventSource is active.
  assert.equal(activeSources.size, 1);
  assert.equal(hubs.filter((h) => h.isLeader()).length, 1);
  const currentSource = [...activeSources][0];
  const muxSubs = new URL(currentSource.url).searchParams.getAll("sub");
  assert.equal(muxSubs.length, 5); // inbox + c1 + c2 + c3 + g1

  // Fan-out: leader emits events for c1 and c3 -> delivered to the right tabs without duplicates.
  currentSource.emitMessage("/api/conversations/c1/events", { id: 6, type: "run.state_changed" });
  currentSource.emitMessage("/api/conversations/c3/events", { id: 1, type: "run.state_changed" });
  currentSource.emitMessage("/api/actions/events", { id: 10, type: "action.created" });
  await sleep(20);

  assert.deepEqual(received1, [["c1", 6], ["inbox", 10]]);
  assert.deepEqual(followerLogs[2].events, [["/api/conversations/c1/events", 6], ["inbox", 10]]);
  assert.deepEqual(followerLogs[3].events, [["/api/conversations/c3/events", 1], ["inbox", 10]]);
  assert.ok(followerLogs.every((log) => log.statuses.some(([s]) => s === "connected")));

  // Repeatedly switching conversations on Tab 1 must never leak EventSource connections.
  let activeConv = conv1;
  for (let i = 0; i < 15; i++) {
    activeConv.close();
    activeConv = tab1.observe(`/api/conversations/switch-${i}/events`, 0, () => {}, () => {});
  }
  await sleep(40);
  assert.equal(activeSources.size, 1);
  activeConv.close();
  inbox1.close();

  // Leader closes -> a follower automatically takes over with 1 EventSource and preserves cursors.
  tab1.destroy();
  await sleep(140);
  assert.equal(followerHubs.filter((h) => h.isLeader()).length, 1);
  assert.equal(activeSources.size, 1);
  const failoverSource = [...activeSources][0];
  const failoverSubs = new URL(failoverSource.url).searchParams.getAll("sub");
  assert.ok(failoverSubs.includes("/api/conversations/c1/events|6"));
  assert.ok(failoverSubs.includes("/api/conversations/c3/events|1"));
  failoverSource.emitMessage("/api/conversations/c1/events", { id: 7, type: "run.state_changed" });
  await sleep(20);
  assert.deepEqual(followerLogs[2].events.at(-1), ["/api/conversations/c1/events", 7]);

  // Offline -> closes EventSource, notifies tabs; Online -> reconnects with preserved cursors.
  online = false;
  for (const fn of offlineListeners) fn();
  assert.equal(activeSources.size, 0);
  assert.equal(followerLogs[2].statuses.at(-1)[0], "offline");

  online = true;
  for (const fn of onlineListeners) fn();
  await sleep(30);
  assert.equal(activeSources.size, 1);
  const resumedSubs = new URL([...activeSources][0].url).searchParams.getAll("sub");
  assert.ok(resumedSubs.includes("/api/conversations/c1/events|7"));
  assert.deepEqual(followerLogs[2].statuses.at(-1), ["connected", true]);
});

test("EventHub resolves simultaneous leader election deterministically to one EventSource", async (t) => {
  const { FakeBroadcastChannel, FakeEventSource, activeSources } = createFakeTransport();
  const make = (tabId) => {
    const hub = createEventHub("/api/events/stream", {
      EventSource: FakeEventSource,
      BroadcastChannel: FakeBroadcastChannel,
      origin: "http://127.0.0.1:8710",
      tabId,
      isOnline: () => true,
      onOnline: () => () => {},
      onOffline: () => () => {},
      onPageHide: () => () => {},
      onVisibilityVisible: () => () => {},
      discoveryMs: 20,
      debounceMs: 10,
      heartbeatMs: 100,
    });
    t.after(() => hub.destroy());
    return hub;
  };
  const a = make("a-tab");
  const b = make("b-tab");
  a.observe("/api/actions/events", 0, () => {}, () => {});
  b.observe("/api/actions/events", 0, () => {}, () => {});
  await sleep(80);
  assert.equal(a.isLeader(), true);
  assert.equal(b.isLeader(), false);
  assert.equal(activeSources.size, 1);
});

test("mountEventMultiplexer merges channels over one SSE response and isolates unavailable channels", async (t) => {
  const upstream = createServer((req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ id: "u1", name: "Tester", kind: "human" }));
  });
  t.after(() => new Promise((resolve) => upstream.close(resolve)));
  const baseUrl = await new Promise((resolve) => upstream.listen(0, "127.0.0.1", () =>
    resolve(`http://127.0.0.1:${upstream.address().port}`)));
  const accessKey = "hyperbot-mux-unit-test-access-key";
  const { app } = openLocalApp({ baseUrl, credential: "cred", accessKey }, "hyperbot_mux_test");
  t.after(() => app.close());

  mountEventMultiplexer(app, (_request, channel) => {
    if (channel === "/api/actions/events") {
      return async function* (cursor) {
        yield { id: cursor + 1, type: "action.created" };
      };
    }
    if (channel === "/api/conversations/c1/events") {
      return async function* (cursor) {
        yield { id: cursor + 2, type: "run.state_changed" };
      };
    }
    if (channel === "/api/conversations/missing/events") {
      return async function* () {
        throw new HyperbotHttpError(404, "not_found");
      };
    }
    return undefined;
  });

  const address = await app.listen({ host: "127.0.0.1", port: 0 });
  const signIn = await fetch(`${address}/api/sign-in`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: address },
    body: JSON.stringify({ key: accessKey }),
  });
  assert.equal(signIn.status, 204);
  const cookie = signIn.headers.get("set-cookie").split(";")[0];
  const headers = { cookie };

  // Invalid requests return 400.
  const badChannel = await fetch(`${address}/api/events/stream?sub=/api/unknown/events|0`, { headers });
  assert.equal(badChannel.status, 400);
  const badCursor = await fetch(`${address}/api/events/stream?sub=/api/actions/events|abc`, { headers });
  assert.equal(badCursor.status, 400);

  // Valid multiplexed request delivers events from both live channels + channel_unavailable for missing.
  const res = await fetch(
    `${address}/api/events/stream?sub=${encodeURIComponent("/api/actions/events|0")}&sub=${encodeURIComponent("/api/conversations/c1/events|10")}&sub=${encodeURIComponent("/api/conversations/missing/events|0")}`,
    { headers },
  );
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type") ?? "", /text\/event-stream/);
  const body = await res.text();
  assert.match(body, /retry: 900/);
  assert.ok(body.includes(JSON.stringify({ channel: "/api/actions/events", event: { id: 1, type: "action.created" } })));
  assert.ok(body.includes(JSON.stringify({ channel: "/api/conversations/c1/events", event: { id: 12, type: "run.state_changed" } })));
  assert.ok(body.includes(`event: channel_unavailable\ndata: ${JSON.stringify({ channel: "/api/conversations/missing/events" })}`));
});
