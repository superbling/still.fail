// A workspace's relays of still.fail's turned off, its own kept (its ways' `off: ["ours"]`), on real iroh-relays (n0's,
// scripts/native.ts `iroh-relay`) and the endpoint a station has: the mesh front (`stillfail-pion --builder mesh`), asked
// in its own words what the Pion station asks of it: a relay left (`removeRelay`, pion/station-host/host_mesh/src/
// ways_relays.pion), a station dialed with what is off (`disabledRelays`, station_mesh's `station_addr`), and what is off
// for a peer it is connected to (`disabledRelays`, peer_relays.pion). That it asks so is held by those files' own tests.
// Real processes, sockets and time: the side run's. Before zzj3720/iroh#17 the relay transport home on still.fail's
// relay was never told it was removed: the station stayed home there, named it, and was reached through it.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { JsonLineProc, RawFrontClient, encodeFrames, readFramedStream, resolvePionReader } from "../../pion/station-host/tests/e2e/builders-front-serve-helpers.ts";
import { freePort } from "../test/free-port.ts";

const ALPN = Buffer.from("stillfail/test/1").toString("hex");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = async (what: () => Promise<boolean>, why: string, ms = 30_000) => {
  for (const by = Date.now() + ms; !(await what()); await sleep(50)) assert.ok(Date.now() < by, why);
};
/// A relay's URL as compared: no trailing slash.
const bare = (url: string) => url.replace(/\/+$/, "");

/// iroh-relay in dev mode (plain HTTP) on `port`: its URL, how many datagrams it was sent to pass on and how many it had
/// nobody to give to, and what stops it.
async function relay(t: TestContext, port: number) {
  const program = process.env.STILLFAIL_RELAY_BIN;
  assert.ok(program, "no iroh-relay here (node ../scripts/native.ts run … iroh-relay)");
  const metrics = await freePort();
  const dir = mkdtempSync(join(tmpdir(), "relay-off-relay-"));
  const config = join(dir, "relay.toml");
  writeFileSync(config, `enable_relay = true\nhttp_bind_addr = "127.0.0.1:${port}"\nenable_metrics = true\nmetrics_bind_addr = "127.0.0.1:${metrics}"\nenable_quic_addr_discovery = false\n`);
  const child = spawn(program, ["--dev", "--config-path", config], { stdio: "ignore" });
  const stop = () => child.kill("SIGKILL");
  t.after(() => {
    stop();
    rmSync(dir, { recursive: true, force: true });
  });
  const url = `http://127.0.0.1:${port}`;
  await until(() => fetch(url).then(() => true, () => false), "the relay is up");
  const counted = async (name: string) => {
    const said = await (await fetch(`http://127.0.0.1:${metrics}/metrics`)).text();
    const counter = new RegExp(`^relayserver_send_packets_${name}_total\\s+(\\d+)$`, "m").exec(said);
    assert.ok(counter, `no such count of the relay's: ${name} in ${said}`);
    return Number(counter[1]);
  };
  return { url, sent: () => counted("recv"), dropped: () => counted("dropped"), stop };
}

/// The two relays: still.fail's the one iroh puts after the other (a relay transport of its own with
/// `home_on_every_relay`, the one upstream never told of a removal).
async function relays(t: TestContext) {
  const ports = [await freePort(), await freePort()].sort((a, b) => String(a).localeCompare(String(b)));
  return { own: await relay(t, ports[0]!), ours: await relay(t, ports[1]!) };
}

type Path = { ip?: string; relay?: string; selected: boolean };
type End = { station: Station; conn: number; came: number };

/// An endpoint in a front of its own, as a station has it.
class Station {
  readonly front: RawFrontClient;
  readonly id: string;
  readonly sockets: string[];
  private constructor(front: RawFrontClient, said: { id: string; sockets: string[] }) {
    [this.front, this.id, this.sockets] = [front, said.id, said.sockets];
  }
  static async bind(t: TestContext, options: Record<string, unknown>): Promise<Station> {
    const dir = mkdtempSync(join(tmpdir(), "relay-off-"));
    const socket = join(dir, "front.sock");
    const process = new JsonLineProc(resolvePionReader(), ["--builder", "mesh", "--socket", socket, "--shell-dir", join(dir, "shell")]);
    t.after(async () => {
      await process.close();
      rmSync(dir, { recursive: true, force: true });
    });
    assert.equal((await process.next()).listening, socket);
    const front = await RawFrontClient.open(socket, join(dir, "streams.sock"));
    t.after(() => front.close());
    return new Station(front, await front.ask("bind", { streams: front.streamsPath, key: randomBytes(32).toString("hex"), options: { alpns: [ALPN], discovery: false, ...options } }));
  }
  /// The relays it is home on now.
  async homes(): Promise<string[]> {
    return (await this.front.ask("relayStatus")).map((r: { url: string }) => bare(r.url)).sort();
  }
  /// A connection to `to` at `addr`: its two ends.
  async dial(to: Station, addr: { relays: string[]; disabledRelays?: string[]; ips?: string[] }): Promise<[End, End]> {
    const accepted = to.front.ask("accept");
    const { conn } = await this.front.ask("connect", { alpn: ALPN, addr: { id: to.id, ...addr } });
    return [{ station: this, conn, came: 0 }, { station: to, conn: (await accepted).conn, came: 0 }];
  }
}

const paths = async (end: End): Promise<Path[]> => (await end.station.front.ask("conn.seen", { conn: end.conn })).paths;
/// The relays a connection has a path through now.
const relayed = async (end: End) => (await paths(end)).flatMap((p) => (p.relay ? [bare(p.relay)] : []));

/// What one end says heard at the other, and then the other way, each on a stream of its own.
async function round([a, b]: [End, End], said: string) {
  for (const [from, to] of [[a, b], [b, a]] as const) {
    const { stream } = await from.station.front.ask("openBi", { conn: from.conn });
    const socket = await from.station.front.waitHand(from.conn, stream);
    socket.write(encodeFrames(Buffer.from(said)));
    const came = await to.station.front.nextIncoming(to.conn, to.came++);
    assert.equal(String(await readFramedStream(came.sock!, came.initial)), said);
    socket.destroy();
  }
}

test("still.fail's relays turned off: two stations talk through the workspace's relay alone", { timeout: 120_000 }, async (t) => {
  const { ours, own } = await relays(t);
  const options = { relayUrls: [ours.url, own.url], relayOnly: true };
  const target = await Station.bind(t, options);
  const dialer = await Station.bind(t, options);
  for (const station of [target, dialer]) await until(async () => (await station.homes()).length === 2, "home on both at first");
  assert.deepEqual(await target.homes(), [ours.url, own.url].sort());

  // The workspace turns still.fail's relays off: each station takes them off.
  for (const station of [target, dialer]) await station.front.ask("removeRelay", { args: { url: ours.url } });
  await until(async () => !(await target.homes()).includes(ours.url), "no longer home on still.fail's relay");
  assert.deepEqual(await target.homes(), [own.url], "home on the workspace's relay alone");

  // Not reached through still.fail's relay any more: an endpoint there alone dials it in vain, the relay having nobody
  // to give what it says to.
  const prober = await Station.bind(t, { relayUrls: [ours.url], relayOnly: true });
  await prober.front.ask("online");
  const dropped = await ours.dropped();
  let dial = 0;
  const probed = prober.front.ask("connect", { alpn: ALPN, addr: { id: target.id, relays: [ours.url] } }, (id) => (dial = id)).then(() => "reached", (e: Error) => e.message);
  await until(async () => (await ours.dropped()) >= dropped + 3, "the relay passes on none of the dial");
  await prober.front.ask("giveUp", { of: dial });
  assert.match(await probed, /cancel/i, "reached through still.fail's relay, turned off");

  // Dialed as a station dials it, an old address naming still.fail's relay too (as the DHT may).
  await dialer.front.ask("addAddr", { addr: { id: target.id, relays: [ours.url, own.url] } });
  const ends = await dialer.dial(target, { relays: [own.url], disabledRelays: [ours.url] });
  await round(ends, "first");
  for (const by = Date.now() + 3_000; Date.now() < by; await sleep(100)) {
    const through = await relayed(ends[0]);
    assert.ok(!through.includes(ours.url), `a path through still.fail's relay: ${through.join(", ")}`);
  }
  assert.deepEqual(await relayed(ends[0]), [own.url], "through the workspace's relay");

  // still.fail's relay gone: nothing changes.
  ours.stop();
  for (let i = 0; i < 5; i++) await round(ends, `after ${i}`);
});

test("a relay turned off for a peer: the connection to it gives up its path there at once, and goes on", { timeout: 120_000 }, async (t) => {
  const { ours, own } = await relays(t);
  const options = { relayUrls: [ours.url, own.url], bindAddr: "127.0.0.1:0" };
  const target = await Station.bind(t, options);
  const dialer = await Station.bind(t, options);
  await Promise.all([target, dialer].map((station) => station.front.ask("online")));
  const ends = await dialer.dial(target, { relays: [ours.url, own.url], ips: target.sockets });
  await until(async () => {
    const through = await relayed(ends[0]);
    return through.includes(ours.url) && through.includes(own.url) && (await paths(ends[0])).some((p) => p.selected && p.ip);
  }, "the direct path chosen, a backup through each relay");
  await round(ends, "before");

  await dialer.front.ask("disabledRelays", { args: { peer: target.id, relays: [ours.url], public: false } });
  assert.deepEqual(await relayed(ends[0]), [own.url], "the path through still.fail's relay given up as it is answered");
  // What was on its way passes; then nothing, in a window as long as the relay kept takes to be sent eight more.
  const from = await own.sent();
  await until(async () => (await own.sent()) >= from + 4, "the relay kept carries its backup path");
  const before = await ours.sent();
  const kept = await own.sent();
  await until(async () => (await own.sent()) >= kept + 8, "the relay kept carries its backup path");
  assert.equal(await ours.sent(), before, "still.fail's relay was sent datagrams after it was turned off");
  assert.ok((await paths(ends[0])).some((p) => p.ip), "the direct path kept");
  await round(ends, "after");
  assert.ok((await dialer.homes()).includes(ours.url), "still home there, for its other peers");
});
