// scripts/check-listeners.ts: each listening call is read with its arguments, so a socket on every interface fails
// whatever else its line says, and this machine's own (127.0.0.1, a Unix socket, the launcher's fd) passes.
import assert from "node:assert/strict";
import { test } from "node:test";
import { listenClasses, scanFile, scanTunnels, scannedFiles } from "../scripts/check-listeners.ts";

const ts = (body: string) => scanFile("cloud/src/x.ts", body);
const rs = (body: string) => scanFile("station/native/x/src/lib.rs", body);
const DGRAM = 'import dgram from "node:dgram";\n';

const REFUSED: [string, string][] = [
  ["a port alone", "server.listen(8080);"],
  ["a port and a callback", "server.listen(8080, () => ready());"],
  ["options by name", "server.listen(opts);"],
  ["options by name with a callback", "server.listen(opts, () => ready());"],
  ["no arguments", "server.listen();"],
  ["every interface by name", 'server.listen(getPort(), "0.0.0.0");'],
  ["every IPv6 interface", 'server.listen(port, "::");'],
  ["a host computed with a local fallback", 'server.listen({ host: env.H ?? "127.0.0.1", port });'],
  ["a host computed on a line naming 127.0.0.1", 'server.listen(port, env.H ?? "127.0.0.1");'],
  ["an object without a host", "server.listen({ port: 0 }, () => ready());"],
  ["an object with 0.0.0.0", 'server.listen({ host: "0.0.0.0", port });'],
  ["a numeric string is a port", 'server.listen("8080");'],
  ["a line that only says fd in a comment", "server.listen(port); // fd"],
  ["a line that only says path in a word", "server.listen(port, () => log(path));"],
  ["a WebSocketServer on a port", "const wss = new WebSocketServer({ port });"],
  ["a WebSocketServer on every interface", 'const wss = new WebSocketServer({ port: 9000, host: "0.0.0.0" });'],
  ["a UDP bind to every interface", `${DGRAM}sock.bind(0);`],
  ["a UDP bind with a callback", `${DGRAM}sock.bind(0, () => send());`],
  ["a UDP bind to 0.0.0.0", `${DGRAM}sock.bind({ port: 0, address: "0.0.0.0" });`],
  ["a listen split over lines", "server.listen(\n  port,\n  () => ready(),\n);"],
  ["a spread's arguments", "server.listen(...args);"],
  ["a port by a const of the file", "const p = 8080;\nsrv.listen(p);"],
  ["a host by a const of the file that is every interface", 'const h = "0.0.0.0";\nsrv.listen(8080, h);'],
  ["a bracketed call", 'srv["listen"](8080);'],
  ["a space before the arguments", "srv.listen (8080);"],
  ["an optional call", "srv?.listen(8080);"],
  ["a port and a host the file does not hold", "server.listen(port, host);"],
  ["a parameter not typed as a function", "function on(cloud: Cloud, sweep: Sweep) {\n  return cloud.listen(sweep);\n}"],
  ["a callback's name the file does not declare", "const off = cloud.listen(look);"],
  ["a Unix socket's path the file does not hold", "server.listen(socketPath);"],
  ["options spread", 'server.listen({ ...opts, host: "127.0.0.1" });'],
  ["Deno.serve on a port", "Deno.serve({ port }, handler);"],
  ["Deno.serve with a handler alone", "Deno.serve(handler);"],
  ["Bun.serve on every interface", 'Bun.serve({ port, hostname: "0.0.0.0", fetch });'],
  ["Bun.listen without a hostname", "Bun.listen({ port, socket });"],
  ["a WebSocketServer's options by a name the file does not hold", "new WebSocketServer(opts);"],
  ["a UDP bind's port by a const and no address", `${DGRAM}const p = 5353;\nsock.bind(p);`],
  ["a local-listen mark in a string, not a comment", 'server.listen(port, "// local-listen: no");'],
  ["a host a destructured parameter shadows", 'const host = "127.0.0.1";\nconst start = ({ host }: Opts) => srv.listen(8080, host);'],
  ["a host a destructured parameter with a default shadows", 'const host = "127.0.0.1";\nfunction start({ host = "127.0.0.1" }: Opts) {\n  srv.listen(8080, host);\n}'],
  ["a host an array pattern's parameter shadows", 'const host = "127.0.0.1";\nfunction start([port, host]: [number, string]) {\n  srv.listen(port, host);\n}'],
  ["a host a destructured const shadows", 'const host = "127.0.0.1";\nfunction start(o: Opts) {\n  const { net: { host } } = o;\n  srv.listen(8080, host);\n}'],
  ["a host a for-of shadows", 'const host = "127.0.0.1";\nfor (const host of hosts) srv.listen(8080, host);'],
  ["a host a catch binding shadows", 'const host = "127.0.0.1";\ntry { f(); } catch (host) { srv.listen(8080, host); }'],
  ["a WebSocketServer's options spread, which may hold a server or not", "new WebSocketServer({ ...opts });"],
  ["a WebSocketServer's options spread after a port", "new WebSocketServer({ port, ...opts });"],
  ["a host of the same name in another function, every interface here", 'function b() {\n  const host = "0.0.0.0";\n  server.listen(8080, host);\n}\nfunction a() {\n  const host = "127.0.0.1";\n}'],
  ["a host of the same name in another function, none here", 'function a() {\n  const host = "127.0.0.1";\n  return host;\n}\nfunction b(host: string) {\n  server.listen(8080, host);\n}'],
];

const PASSED: [string, string][] = [
  ["127.0.0.1 after a port", 'server.listen(0, "127.0.0.1", () => resolve());'],
  ["::1 after a port", 'server.listen(port, "::1");'],
  ["localhost after a port", "server.listen(port, 'localhost');"],
  ["127.0.0.1 in options", 'door.listen({ host: "127.0.0.1", port: 0 }, () => {});'],
  ["127.0.0.1 in options over lines", 'server.listen({\n  host: "127.0.0.1",\n  port,\n  exclusive: true,\n}, cb);'],
  ["the launcher's fd", "server.listen({ fd: control.loopbackFd });"],
  ["a Unix socket in options", "server.once(\"error\", reject).listen({ path: streamsPath, backlog: 8 }, () => resolve());"],
  ["a Unix socket as a string", 'server.listen("/run/x.sock");'],
  ["an event's listen with an arrow", "const off = cloud.listen(() => f());"],
  ["an event's listen with a parameter typed as a function", "export function on(cloud: Cloud, sweep: () => void) {\n  return cloud.listen(sweep);\n}"],
  ["an event's listen with either of two functions", "const tell = on ? () => a() : () => {};\ncloud.listen(tell);"],
  ["an event's listen with a const arrow", "const look = () => {};\nconst off = cloud.listen(look);"],
  ["a loopback host of the same name in this function, every interface in another", 'function a() {\n  const host = "127.0.0.1";\n  server.listen(8080, host);\n}\nfunction b() {\n  const host = "0.0.0.0";\n  return host;\n}'],
  ["a port and host by consts of the file", 'const PORT = 0;\nconst HOST = "127.0.0.1";\nserver.listen(PORT, HOST);'],
  ["options by a const of the file", 'const opts = { host: "::1", port: 0 };\nserver.listen(opts);'],
  ["a Unix socket's path the line says is local", "server.listen(socketPath); // local-listen: a Unix socket in the data directory"],
  ["Deno.serve on loopback", 'Deno.serve({ port, hostname: "127.0.0.1" }, handler);'],
  ["Deno.serve on a Unix socket", "Deno.serve({ path: sock }, handler);"],
  ["Bun.serve on a Unix socket", "Bun.serve({ unix: sock, fetch });"],
  ["an event's listen with a declared function", "function look() {}\nconst off = config.listen(look, true);"],
  ["a WebSocketServer without a server of its own", "new WebSocketServer({ noServer: true, maxPayload: 1 });"],
  ["a WebSocketServer sharing a server", "new WebSocketServer({ server });"],
  ["a UDP bind to loopback", `${DGRAM}sock.bind(0, "127.0.0.1");`],
  ["a function's bind where dgram is not imported", "const f = g.bind(this);"],
  ["a listen named only in a comment", "// server.listen(8080)\nconst x = 1;"],
  ["a listen named only in a string", 'const s = "server.listen(8080)";'],
];

for (const [name, body] of REFUSED) {
  test(`refused: ${name}`, () => assert.notDeepEqual(ts(body), [], body));
}
for (const [name, body] of PASSED) {
  test(`passed: ${name}`, () => assert.deepEqual(ts(body), [], body));
}

test("local-discovery: exempts the UDP bind on its own line, and no other", () => {
  const marked = `${DGRAM}sock.bind(0, () => { // local-discovery: an mDNS query's unicast answers\n  send();\n});\nother.bind(0);`;
  const hits = ts(marked);
  assert.equal(hits.length, 1);
  assert.equal(hits[0]!.line, 5);
  // On the line before or after, it exempts nothing.
  assert.equal(ts(`${DGRAM}// local-discovery: the next line\nsock.bind(0);`).length, 1);
  assert.equal(ts(`${DGRAM}sock.bind(0);\n// local-discovery: the line before`).length, 1);
  // Nor does it exempt a TCP listener.
  assert.equal(ts("server.listen(8080); // local-discovery: not a discovery").length, 1);
});

test("Rust: TcpListener/UdpSocket bind a loopback literal, or are refused", () => {
  assert.equal(rs('let l = TcpListener::bind(("127.0.0.1", port))?;').length, 0);
  assert.equal(rs('let l = TcpListener::bind("127.0.0.1:0")?;').length, 0);
  assert.equal(rs('let l = tokio::net::UdpSocket::bind("[::1]:0").await?;').length, 0);
  assert.equal(rs("let l = TcpListener::bind((Ipv4Addr::LOCALHOST, 0))?;").length, 0);
  assert.equal(rs("let l = UnixListener::bind(&socket)?;").length, 0);
  assert.equal(rs("let l = TcpListener::bind(addr)?;").length, 1);
  assert.equal(rs("let l = TcpListener::bind(sock_addr)?; // 127.0.0.1").length, 1);
  assert.equal(rs('let l = TcpListener::bind("0.0.0.0:8080")?;').length, 1);
  assert.equal(rs('let l = UdpSocket::bind(("::", 0))?;').length, 1);
  assert.equal(rs("let l = std::net::TcpListener::bind((Ipv4Addr::UNSPECIFIED, 0))?;").length, 1);
});

test("Rust: a #[cfg(test)] module's binds are the tests'", () => {
  const body = "fn real() {}\n#[cfg(all(test, target_os = \"linux\"))]\nmod tests {\n    fn f(ip: IpAddr) { let s = UdpSocket::bind((ip, 0)).unwrap(); { } }\n}\nfn after() { TcpListener::bind(addr); }";
  const hits = rs(body);
  assert.equal(hits.length, 1);
  assert.equal(hits[0]!.line, 6);
  assert.equal(rs("#[cfg(not(test))]\nmod real {\n fn f() { TcpListener::bind(addr); }\n}").length, 1);
});

test("Swift and C: bind( names a Unix socket's address on its line", () => {
  assert.equal(scanFile("station/native/helper/x.swift", "bind(server, $0, socklen_t(MemoryLayout<sockaddr_un>.size))").length, 0);
  assert.equal(scanFile("station/native/helper/x.swift", "bind(server, $0, socklen_t(MemoryLayout<sockaddr_in>.size))").length, 1);
});

test("tunnels: named with any whitespace, as words, ordinary words left alone", () => {
  const t = (s: string) => scanTunnels("cloud/src/x.ts", s).length;
  assert.equal(t('spawn("ngrok", ["http", port])'), 1);
  assert.equal(t("// tailscale   funnel"), 1);
  assert.equal(t("// tailscale\n//   funnel 443"), 1);
  assert.equal(t('const url = "https://x.serveo.net"'), 1);
  assert.equal(t('spawn("bore", ["local", "8080", "--to", "bore.pub"])'), 1);
  assert.equal(t('spawn("frpc", ["-c", conf])'), 1);
  assert.equal(t("run(frp)"), 1);
  assert.equal(t("a zrok share"), 1);
  assert.equal(t("// the boredom of waiting; a borer; frappe; a server we serve over a tunnel of our own words"), 0);
  assert.equal(t("const ngrokish = 1"), 0);
  const where = scanTunnels("cloud/src/x.ts", "a\nb\n  c ngrok");
  assert.equal(where[0]!.line, 3);
});

test("a class's own listen(): its objects' calls are its, read inside it; another object's are not", () => {
  const proxy = 'class Proxy {\n  async listen(): Promise<void> {\n    this.#server.listen(this.socketPath); // local-listen: a Unix socket\n  }\n}\nclass Other { close() {} }';
  assert.deepEqual(listenClasses(proxy), ["Proxy"]);
  assert.deepEqual(scanFile("cloud/src/p.ts", proxy, new Set(["Proxy"])), []);
  const own = new Set(listenClasses(proxy));
  assert.deepEqual(scanFile("cloud/src/x.ts", "this.#proxy = new Proxy({ socketPath });\nawait this.#proxy.listen();", own), []);
  assert.notDeepEqual(scanFile("cloud/src/x.ts", "this.#proxy = new Other();\nawait this.#proxy.listen();", own), []);
  assert.notDeepEqual(scanFile("cloud/src/x.ts", "const server = createServer();\nserver.listen();", own), []);
  assert.notDeepEqual(scanFile("cloud/src/p.ts", "class Bad {\n  listen() {\n    this.#server.listen(8080);\n  }\n}", own), []);
});

test("tunnels: every text file of the roots is read, the tests' aside", () => {
  assert.deepEqual(
    scannedFiles(["cloud/src/a.ts", "cloud/src/AGENTS.md", "cloud/src/x.json", "station/native/b/run.sh", "station/native/c/Cargo.toml", "cloud/src/d.yml", "cloud/src/a.test.ts", "station/native/x/tests/t.rs", "web/src/y.ts"]),
    ["cloud/src/a.ts", "cloud/src/AGENTS.md", "cloud/src/x.json", "station/native/b/run.sh", "station/native/c/Cargo.toml", "cloud/src/d.yml"],
  );
  assert.equal(scanTunnels("cloud/src/README.md", "Expose it with `ngrok http 8080`.").length, 1);
  assert.equal(scanTunnels("station/native/x/run.sh", "bore local 8080 --to bore.pub").length, 2);
  // A bare `bore` is an English word, and stays one.
  assert.equal(scanTunnels("cloud/src/x.md", "a bore of a wait").length, 0);
});
