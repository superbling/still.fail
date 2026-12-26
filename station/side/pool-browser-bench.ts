// Same-condition Xvfb benchmark for Linux zero-CDP pool browser input and capture:
//   1. Input latency: `xdotool mousemove` (single event + 50-step CAPTCHA slider drag)
//      vs `stillfail-screen-linux` persistent XTest (`IN_INPUT`, with Wayland env explicitly unset).
//   2. Capture/encode: `ffmpeg -f x11grab -framerate 15 -c:v mjpeg` (exact `pool-x11-browser.ts` args)
//      vs `stillfail-screen-linux` MIT-SHM + XDamage JPEG and H.264 on the same animated X11 scene.
//
// Usage:
//   node station/side/pool-browser-bench.ts --rounds 5
//   node station/side/pool-browser-bench.ts --rounds 20 --frames 30 --out /path/to/baseline-w0.json
import { execFile, execFileSync, spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { accessSync, constants as fsConstants, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const IN_NEXT = 1;
const IN_INPUT = 3;
const OUT_INFO = 1;
const OUT_CONFIG = 2;
const OUT_FRAME = 3;

const DISPLAY_MIN = 140;
const DISPLAY_MAX = 199;
const MAX_MJPEG_FRAME = 16 * 1024 * 1024;

type Stats = {
  count: number;
  min: number;
  p50: number;
  p95: number;
  p99: number;
  max: number;
  mean: number;
};

type CliOptions = {
  rounds: number;
  dragRounds: number;
  frames: number;
  width: number;
  height: number;
  outPath: string | null;
  screenLinuxPath: string | null;
};

function parseArgs(argv: string[]): CliOptions {
  let rounds = 20;
  let dragRounds: number | null = null;
  let frames: number | null = null;
  let width = 1280;
  let height = 900;
  let outPath: string | null = null;
  let screenLinuxPath: string | null = null;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    const next = () => {
      const v = argv[++i];
      if (v === undefined) throw new Error(`missing value for ${arg}`);
      return v;
    };
    if (arg === "--rounds") rounds = Math.max(1, Number.parseInt(next(), 10));
    else if (arg === "--drag-rounds") dragRounds = Math.max(1, Number.parseInt(next(), 10));
    else if (arg === "--frames") frames = Math.max(5, Number.parseInt(next(), 10));
    else if (arg === "--width") width = Math.max(320, Number.parseInt(next(), 10));
    else if (arg === "--height") height = Math.max(240, Number.parseInt(next(), 10));
    else if (arg === "--out") outPath = resolve(next());
    else if (arg === "--screen-linux") screenLinuxPath = resolve(next());
    else if (arg === "--help" || arg === "-h") {
      console.log(
        "Usage: node station/side/pool-browser-bench.ts [--rounds N] [--drag-rounds N] [--frames N] [--width W] [--height H] [--screen-linux PATH] [--out FILE]",
      );
      process.exit(0);
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }

  return {
    rounds,
    dragRounds: dragRounds ?? Math.min(rounds, 10),
    frames: frames ?? Math.max(15, Math.min(45, rounds * 3)),
    width,
    height,
    outPath,
    screenLinuxPath,
  };
}

const round2 = (n: number) => (Number.isFinite(n) ? +n.toFixed(2) : 0);

function summarize(values: number[]): Stats {
  if (values.length === 0) {
    return { count: 0, min: 0, p50: 0, p95: 0, p99: 0, max: 0, mean: 0 };
  }
  const sorted = [...values].sort((a, b) => a - b);
  const at = (p: number) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))]!;
  const sum = sorted.reduce((acc, v) => acc + v, 0);
  return {
    count: sorted.length,
    min: round2(sorted[0]!),
    p50: round2(at(0.5)),
    p95: round2(at(0.95)),
    p99: round2(at(0.99)),
    max: round2(sorted[sorted.length - 1]!),
    mean: round2(sum / sorted.length),
  };
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms)); // timer: benchmark pacing and external Xvfb startup retry backoff

/// Builds a binary `.Xauthority` (MIT-MAGIC-COOKIE-1) with FamilyLocal + FamilyWild entries.
function buildXauthBuffer(host: string, displayNum: number, cookie: Buffer): Buffer {
  const numStr = String(displayNum);
  const proto = Buffer.from("MIT-MAGIC-COOKIE-1", "ascii");
  const entry = (family: number, addr: Buffer): Buffer => {
    const num = Buffer.from(numStr, "ascii");
    const out = Buffer.alloc(2 + 2 + addr.length + 2 + num.length + 2 + proto.length + 2 + cookie.length);
    let o = 0;
    out.writeUInt16BE(family, o); o += 2;
    out.writeUInt16BE(addr.length, o); o += 2;
    addr.copy(out, o); o += addr.length;
    out.writeUInt16BE(num.length, o); o += 2;
    num.copy(out, o); o += num.length;
    out.writeUInt16BE(proto.length, o); o += 2;
    proto.copy(out, o); o += proto.length;
    out.writeUInt16BE(cookie.length, o); o += 2;
    cookie.copy(out, o);
    return out;
  };
  return Buffer.concat([entry(256, Buffer.from(host, "utf8")), entry(65535, Buffer.alloc(0))]);
}

function isExecutable(p: string): boolean {
  try {
    accessSync(p, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function resolveScreenLinuxBinary(explicitPath: string | null): string {
  const repoRoot = resolve(import.meta.dirname, "../..");
  const candidates = [
    explicitPath,
    process.env.STILLFAIL_SCREEN_LINUX ?? null,
    join(repoRoot, "station/native/screen-linux/target/release/stillfail-screen-linux"),
    "/data/station/app/station/stillfail-screen-linux",
  ].filter((p): p is string => Boolean(p));

  for (const candidate of candidates) {
    if (isExecutable(candidate)) return candidate;
  }

  try {
    const fromPath = execFileSync("which", ["stillfail-screen-linux"], { encoding: "utf8" }).trim();
    if (fromPath && isExecutable(fromPath)) return fromPath;
  } catch {}

  const manifest = join(repoRoot, "station/native/screen-linux/Cargo.toml");
  if (!existsSync(manifest)) {
    throw new Error("stillfail-screen-linux binary not found and Cargo.toml missing");
  }
  console.error("[bench] building stillfail-screen-linux (release)...");
  execFileSync("cargo", ["build", "--release", "--manifest-path", manifest], { stdio: "inherit" });
  const built = join(repoRoot, "station/native/screen-linux/target/release/stillfail-screen-linux");
  if (!isExecutable(built)) throw new Error(`built binary missing at ${built}`);
  return built;
}

/// Gracefully stops a child process by its exact PID (never pkill/killall/pid<=0).
async function stopProcess(child: ChildProcess | null, gracefulMs = 2_000): Promise<void> {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const pid = child.pid;
  if (pid === undefined || pid <= 0) return;
  const exited = new Promise<void>((resolveExit) => {
    child.once("exit", () => resolveExit());
  });
  try {
    process.kill(pid, "SIGTERM");
  } catch {
    return;
  }
  await Promise.race([exited, sleep(gracefulMs)]);
  if (child.exitCode === null && child.signalCode === null) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {}
    await Promise.race([exited, sleep(1_000)]);
  }
}

/// Allocates and starts an isolated Xvfb server with its own MIT-MAGIC-COOKIE-1 `.Xauthority`.
async function startIsolatedXvfb(width: number, height: number): Promise<{
  displayNum: number;
  display: string;
  tmpDir: string;
  xauthPath: string;
  xvfb: ChildProcess;
  env: NodeJS.ProcessEnv;
}> {
  const tmpDir = mkdtempSync(join(tmpdir(), "pool-browser-bench-"));
  const xauthPath = join(tmpDir, "xauth");
  const span = DISPLAY_MAX - DISPLAY_MIN + 1;
  const startOffset = Math.floor(Math.random() * span);

  for (let i = 0; i < span; i++) {
    const displayNum = DISPLAY_MIN + ((startOffset + i) % span);
    if (existsSync(`/tmp/.X11-unix/X${displayNum}`) || existsSync(`/tmp/.X${displayNum}-lock`)) continue;

    const cookie = randomBytes(16);
    writeFileSync(xauthPath, buildXauthBuffer(hostname(), displayNum, cookie), { mode: 0o600 });

    const display = `:${displayNum}`;
    const env: NodeJS.ProcessEnv = { ...process.env, DISPLAY: display, XAUTHORITY: xauthPath };
    // Explicitly strip Wayland variables so stillfail-screen-linux always selects X11 backend.
    delete env.XDG_SESSION_TYPE;
    delete env.WAYLAND_DISPLAY;

    let stderr = "";
    const xvfb = spawn(
      "Xvfb",
      [display, "-screen", "0", `${width}x${height}x24`, "-nolisten", "tcp", "-auth", xauthPath, "-noreset"],
      { env, stdio: ["ignore", "ignore", "pipe"] },
    );
    xvfb.stderr?.on("data", (c: Buffer) => {
      stderr = (stderr + c.toString("utf8")).slice(-2048);
    });

    const deadline = performance.now() + 5_000;
    let ready = false;
    while (performance.now() < deadline) {
      if (xvfb.exitCode !== null || xvfb.signalCode !== null) break;
      if (existsSync(`/tmp/.X11-unix/X${displayNum}`)) {
        try {
          await execFileAsync("xdotool", ["getdisplaygeometry"], { env, timeout: 1_500 });
          ready = true;
          break;
        } catch {}
      }
      await sleep(50);
    }

    if (ready) {
      return { displayNum, display, tmpDir, xauthPath, xvfb, env };
    }
    await stopProcess(xvfb, 1_000);
    if (i === span - 1) {
      rmSync(tmpDir, { recursive: true, force: true });
      throw new Error(`failed to start Xvfb: ${stderr.trim()}`);
    }
  }

  rmSync(tmpDir, { recursive: true, force: true });
  throw new Error(`no free X11 display in :${DISPLAY_MIN}..:${DISPLAY_MAX}`);
}

/// Persistent libX11 pointer observer (via python3 + ctypes) that verifies XTest pointer coordinates
/// directly on the Xvfb server over a single persistent Unix socket connection.
class X11PointerObserver {
  readonly child: ChildProcess;
  #carry = "";
  #waiters: ((line: string) => void)[] = [];
  #closed = false;

  private constructor(child: ChildProcess) {
    this.child = child;
    child.stdout?.on("data", (chunk: Buffer) => {
      this.#carry += chunk.toString("utf8");
      for (;;) {
        const nl = this.#carry.indexOf("\n");
        if (nl < 0) break;
        const line = this.#carry.slice(0, nl).trim();
        this.#carry = this.#carry.slice(nl + 1);
        const w = this.#waiters.shift();
        if (w) w(line);
      }
    });
    child.once("exit", () => {
      this.#closed = true;
      for (const w of this.#waiters.splice(0)) w("ERR closed");
    });
  }

  static async start(env: NodeJS.ProcessEnv): Promise<X11PointerObserver> {
    const py = `
import ctypes, sys, time
x11 = ctypes.CDLL("libX11.so.6")
x11.XOpenDisplay.argtypes = [ctypes.c_char_p]
x11.XOpenDisplay.restype = ctypes.c_void_p
x11.XDefaultRootWindow.argtypes = [ctypes.c_void_p]
x11.XDefaultRootWindow.restype = ctypes.c_ulong
x11.XQueryPointer.argtypes = [
    ctypes.c_void_p, ctypes.c_ulong,
    ctypes.POINTER(ctypes.c_ulong), ctypes.POINTER(ctypes.c_ulong),
    ctypes.POINTER(ctypes.c_int), ctypes.POINTER(ctypes.c_int),
    ctypes.POINTER(ctypes.c_int), ctypes.POINTER(ctypes.c_int),
    ctypes.POINTER(ctypes.c_uint),
]
x11.XQueryPointer.restype = ctypes.c_int
dpy = x11.XOpenDisplay(None)
if not dpy:
    sys.stderr.write("XOpenDisplay failed\\n")
    sys.exit(2)
root = x11.XDefaultRootWindow(dpy)
rr = ctypes.c_ulong()
cr = ctypes.c_ulong()
rx = ctypes.c_int()
ry = ctypes.c_int()
wx = ctypes.c_int()
wy = ctypes.c_int()
mask = ctypes.c_uint()
sys.stdout.write("READY\\n")
sys.stdout.flush()
for raw in sys.stdin:
    parts = raw.strip().split()
    if not parts:
        continue
    cmd = parts[0]
    if cmd == "GET":
        x11.XQueryPointer(dpy, root, ctypes.byref(rr), ctypes.byref(cr), ctypes.byref(rx), ctypes.byref(ry), ctypes.byref(wx), ctypes.byref(wy), ctypes.byref(mask))
        sys.stdout.write(f"POS {rx.value} {ry.value}\\n")
        sys.stdout.flush()
    elif cmd == "WAIT":
        tx, ty = int(parts[1]), int(parts[2])
        tol = int(parts[3]) if len(parts) > 3 else 1
        deadline = time.monotonic() + 2.0
        spin_until = time.monotonic() + 0.005
        ok = False
        while time.monotonic() < deadline:
            x11.XQueryPointer(dpy, root, ctypes.byref(rr), ctypes.byref(cr), ctypes.byref(rx), ctypes.byref(ry), ctypes.byref(wx), ctypes.byref(wy), ctypes.byref(mask))
            if abs(rx.value - tx) <= tol and abs(ry.value - ty) <= tol:
                ok = True
                break
            if time.monotonic() < spin_until:
                time.sleep(0)
            else:
                time.sleep(0.0005)
        sys.stdout.write(f"{'OK' if ok else 'TIMEOUT'} {rx.value} {ry.value}\\n")
        sys.stdout.flush()
`;
    const child = spawn("python3", ["-u", "-c", py], { env, stdio: ["pipe", "pipe", "pipe"] });
    const obs = new X11PointerObserver(child);
    const ready = await obs.#nextLine();
    if (ready !== "READY") {
      await stopProcess(child, 500);
      throw new Error(`X11PointerObserver failed to start: ${ready}`);
    }
    return obs;
  }

  #nextLine(): Promise<string> {
    if (this.#closed) return Promise.resolve("ERR closed");
    return new Promise((resolveLine) => this.#waiters.push(resolveLine));
  }

  async waitFor(tx: number, ty: number, tol = 1): Promise<{ ok: boolean; x: number; y: number }> {
    this.child.stdin!.write(`WAIT ${tx} ${ty} ${tol}\n`);
    const line = await this.#nextLine();
    const parts = line.split(" ");
    return { ok: parts[0] === "OK", x: Number(parts[1] ?? -1), y: Number(parts[2] ?? -1) };
  }

  async close(): Promise<void> {
    try {
      this.child.stdin?.end();
    } catch {}
    await stopProcess(this.child, 1_000);
  }
}

/// Draws a realistic animated 1280x900 UI/CAPTCHA scene on Xvfb so both ffmpeg x11grab
/// and stillfail-screen-linux (MIT-SHM + XDamage) capture identical live changing frames.
async function startSceneAnimator(env: NodeJS.ProcessEnv, width: number, height: number): Promise<ChildProcess> {
  const py = `
import ctypes, sys, time
x11 = ctypes.CDLL("libX11.so.6")
x11.XOpenDisplay.argtypes = [ctypes.c_char_p]
x11.XOpenDisplay.restype = ctypes.c_void_p
x11.XDefaultScreen.argtypes = [ctypes.c_void_p]
x11.XDefaultScreen.restype = ctypes.c_int
x11.XDefaultRootWindow.argtypes = [ctypes.c_void_p]
x11.XDefaultRootWindow.restype = ctypes.c_ulong
x11.XCreateGC.argtypes = [ctypes.c_void_p, ctypes.c_ulong, ctypes.c_ulong, ctypes.c_void_p]
x11.XCreateGC.restype = ctypes.c_void_p
x11.XSetForeground.argtypes = [ctypes.c_void_p, ctypes.c_void_p, ctypes.c_ulong]
x11.XFillRectangle.argtypes = [ctypes.c_void_p, ctypes.c_ulong, ctypes.c_void_p, ctypes.c_int, ctypes.c_int, ctypes.c_uint, ctypes.c_uint]
x11.XFlush.argtypes = [ctypes.c_void_p]

W, H = ${width}, ${height}
dpy = x11.XOpenDisplay(None)
if not dpy:
    sys.exit(2)
root = x11.XDefaultRootWindow(dpy)
gc = x11.XCreateGC(dpy, root, 0, None)

# Draw static browser-like backdrop + grid so JPEG/H.264 encode non-trivial visual detail.
x11.XSetForeground(dpy, gc, 0xF5F7FA)
x11.XFillRectangle(dpy, root, gc, 0, 0, W, H)
x11.XSetForeground(dpy, gc, 0x1F2937)
x11.XFillRectangle(dpy, root, gc, 0, 0, W, 56)
for row in range(6):
    for col in range(8):
        color = 0xE5E7EB if (row + col) % 2 == 0 else 0xD1D5DB
        x11.XSetForeground(dpy, gc, color)
        x11.XFillRectangle(dpy, root, gc, 40 + col * 150, 90 + row * 120, 130, 96)
# CAPTCHA card region
x11.XSetForeground(dpy, gc, 0xFFFFFF)
x11.XFillRectangle(dpy, root, gc, 320, 260, 640, 360)
x11.XSetForeground(dpy, gc, 0x3B82F6)
x11.XFillRectangle(dpy, root, gc, 340, 280, 600, 220)
x11.XFlush(dpy)
sys.stdout.write("SCENE_READY\\n")
sys.stdout.flush()

frame = 0
while True:
    # Animate slider handle + progress bar inside the CAPTCHA card at ~60 Hz.
    t = frame % 120
    pos = t if t < 60 else (120 - t)
    x = 350 + pos * 8
    x11.XSetForeground(dpy, gc, 0xE5E7EB)
    x11.XFillRectangle(dpy, root, gc, 340, 520, 600, 56)
    x11.XSetForeground(dpy, gc, 0x10B981)
    x11.XFillRectangle(dpy, root, gc, 340, 520, max(10, x - 340), 56)
    x11.XSetForeground(dpy, gc, 0x111827)
    x11.XFillRectangle(dpy, root, gc, x, 514, 44, 68)
    # Also animate a small moving badge inside the CAPTCHA image area.
    bx = 360 + (frame * 7) % 520
    by = 300 + (frame * 3) % 160
    x11.XSetForeground(dpy, gc, 0x2563EB if (frame & 1) == 0 else 0x1D4ED8)
    x11.XFillRectangle(dpy, root, gc, 340, 280, 600, 220)
    x11.XSetForeground(dpy, gc, 0xF59E0B)
    x11.XFillRectangle(dpy, root, gc, bx, by, 48, 48)
    x11.XFlush(dpy)
    frame += 1
    time.sleep(1.0 / 60.0)
`;
  const child = spawn("python3", ["-u", "-c", py], { env, stdio: ["ignore", "pipe", "pipe"] });
  await new Promise<void>((resolveReady, rejectReady) => {
    let out = "";
    const timer = setTimeout(() => rejectReady(new Error("scene animator timed out")), 5_000); // timer: external X11 scene animator startup timeout
    child.stdout?.on("data", (chunk: Buffer) => {
      out += chunk.toString("utf8");
      if (out.includes("SCENE_READY")) {
        clearTimeout(timer);
        resolveReady();
      }
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      rejectReady(new Error(`scene animator exited early (${code})`));
    });
  });
  return child;
}

/// Framed binary pipe client for `stillfail-screen-linux view`.
class ScreenLinuxClient {
  readonly child: ChildProcess;
  readonly info: Record<string, unknown>;
  #carry: Buffer = Buffer.alloc(0);
  #queue: { kind: number; payload: Buffer }[] = [];
  #waiters: ((msg: { kind: number; payload: Buffer } | null) => void)[] = [];
  #ended = false;
  #stderr = "";

  private constructor(child: ChildProcess) {
    this.child = child;
    this.info = {};
    child.stderr?.on("data", (c: Buffer) => {
      this.#stderr = (this.#stderr + c.toString("utf8")).slice(-2048);
    });
    child.stdout?.on("data", (chunk: Buffer) => this.#onData(chunk));
    child.once("exit", () => {
      this.#ended = true;
      for (const w of this.#waiters.splice(0)) w(null);
    });
  }

  static async open(
    binary: string,
    env: NodeJS.ProcessEnv,
    request: { codec: "jpeg" | "h264"; maxWidth: number; maxHeight: number; fps: number; bitrate?: number },
  ): Promise<ScreenLinuxClient> {
    const cleanEnv: NodeJS.ProcessEnv = { ...env };
    delete cleanEnv.XDG_SESSION_TYPE;
    delete cleanEnv.WAYLAND_DISPLAY;
    const child = spawn(binary, ["view"], { env: cleanEnv, stdio: ["pipe", "pipe", "pipe"] });
    const client = new ScreenLinuxClient(child);
    child.stdin!.write(`${JSON.stringify(request)}\n`);
    const first = await client.nextMessage(5_000);
    if (!first || first.kind !== OUT_INFO) {
      await client.close();
      throw new Error(`stillfail-screen-linux did not emit OUT_INFO: ${client.#stderr}`);
    }
    const info = JSON.parse(first.payload.toString("utf8")) as Record<string, unknown>;
    if (info.error) {
      await client.close();
      throw new Error(`stillfail-screen-linux error: ${JSON.stringify(info)}`);
    }
    Object.assign(client.info, info);
    return client;
  }

  #onData(chunk: Buffer): void {
    this.#carry = this.#carry.length === 0 ? chunk : Buffer.concat([this.#carry, chunk]);
    while (this.#carry.length >= 5) {
      const kind = this.#carry[0]!;
      const len = this.#carry.readUInt32BE(1);
      if (this.#carry.length < 5 + len) return;
      const payload = Buffer.from(this.#carry.subarray(5, 5 + len));
      this.#carry = this.#carry.subarray(5 + len);
      const waiter = this.#waiters.shift();
      if (waiter) waiter({ kind, payload });
      else this.#queue.push({ kind, payload });
    }
  }

  sendMessage(kind: number, payload: Buffer = Buffer.alloc(0)): void {
    const head = Buffer.alloc(5);
    head[0] = kind;
    head.writeUInt32BE(payload.length, 1);
    this.child.stdin!.write(payload.length > 0 ? Buffer.concat([head, payload]) : head);
  }

  sendInput(op: Record<string, unknown>): void {
    this.sendMessage(IN_INPUT, Buffer.from(JSON.stringify(op), "utf8"));
  }

  requestNextFrame(): void {
    this.sendMessage(IN_NEXT);
  }

  async nextMessage(timeoutMs = 5_000): Promise<{ kind: number; payload: Buffer } | null> {
    if (this.#queue.length > 0) return this.#queue.shift()!;
    if (this.#ended) return null;
    return await new Promise((resolveMsg) => {
      const timer = setTimeout(() => { // timer: stillfail-screen-linux IPC message response timeout
        const idx = this.#waiters.indexOf(onMsg);
        if (idx >= 0) this.#waiters.splice(idx, 1);
        resolveMsg(null);
      }, timeoutMs);
      const onMsg = (msg: { kind: number; payload: Buffer } | null) => {
        clearTimeout(timer);
        resolveMsg(msg);
      };
      this.#waiters.push(onMsg);
    });
  }

  async nextVideoFrame(timeoutMs = 5_000): Promise<{ key: boolean; tsUs: number; bytes: number } | null> {
    const deadline = performance.now() + timeoutMs;
    while (performance.now() < deadline) {
      const left = Math.max(50, deadline - performance.now());
      const msg = await this.nextMessage(left);
      if (msg === null) return null;
      if (msg.kind === OUT_CONFIG) continue;
      if (msg.kind === OUT_FRAME && msg.payload.length >= 9) {
        return {
          key: (msg.payload[0]! & 1) === 1,
          tsUs: Number(msg.payload.readBigUInt64BE(1)),
          bytes: msg.payload.length - 9,
        };
      }
    }
    return null;
  }

  async close(): Promise<void> {
    try {
      this.child.stdin?.end();
    } catch {}
    await stopProcess(this.child, 2_000);
  }
}

async function benchXdotoolSingleMove(env: NodeJS.ProcessEnv, width: number, height: number, rounds: number) {
  const samples: number[] = [];
  for (let i = 0; i < rounds; i++) {
    const x = 100 + ((i * 53) % (width - 200));
    const y = 100 + ((i * 37) % (height - 200));
    const t0 = performance.now();
    await execFileAsync("xdotool", ["mousemove", String(x), String(y)], { env, timeout: 3_000 });
    samples.push(performance.now() - t0);
  }
  return { latencyMs: summarize(samples) };
}

async function benchXdotoolSlider50(env: NodeJS.ProcessEnv, width: number, height: number, dragRounds: number) {
  const startX = Math.round(0.25 * (width - 1));
  const endX = Math.round(0.75 * (width - 1));
  const y = Math.round(0.55 * (height - 1));
  const totalMs: number[] = [];
  const stepMs: number[] = [];
  let freezeOver200ms = 0;

  for (let r = 0; r < dragRounds; r++) {
    const dragStart = performance.now();
    await execFileAsync("xdotool", ["mousemove", String(startX), String(y)], { env, timeout: 3_000 });
    await execFileAsync("xdotool", ["mousedown", "1"], { env, timeout: 3_000 });
    for (let step = 1; step <= 50; step++) {
      const x = Math.round(startX + ((endX - startX) * step) / 50);
      const t0 = performance.now();
      await execFileAsync("xdotool", ["mousemove", String(x), String(y)], { env, timeout: 3_000 });
      const dt = performance.now() - t0;
      stepMs.push(dt);
      if (dt > 200) freezeOver200ms++;
    }
    await execFileAsync("xdotool", ["mouseup", "1"], { env, timeout: 3_000 });
    totalMs.push(performance.now() - dragStart);
  }

  return {
    drags: dragRounds,
    stepsPerDrag: 50,
    totalMs: summarize(totalMs),
    stepMs: summarize(stepMs),
    freezeOver200ms,
  };
}

async function benchXTestInput(
  binary: string,
  env: NodeJS.ProcessEnv,
  observer: X11PointerObserver,
  width: number,
  height: number,
  rounds: number,
  dragRounds: number,
) {
  const client = await ScreenLinuxClient.open(binary, env, {
    codec: "jpeg",
    maxWidth: width,
    maxHeight: height,
    fps: 60,
  });
  try {
    // Warm up X11InputDriver thread so open() latency is separated from steady-state input latency.
    client.sendInput({ op: "mouse", type: "move", x: 0.1, y: 0.1 });
    await observer.waitFor(Math.round(0.1 * (width - 1)), Math.round(0.1 * (height - 1)), 2);

    const dispatchMs: number[] = [];
    const appliedMs: number[] = [];
    let verifiedCount = 0;

    for (let i = 0; i < rounds; i++) {
      const px = 100 + ((i * 53) % (width - 200));
      const py = 100 + ((i * 37) % (height - 200));
      const nx = px / (width - 1);
      const ny = py / (height - 1);
      const t0 = performance.now();
      client.sendInput({ op: "mouse", type: "move", x: nx, y: ny });
      const tDispatch = performance.now() - t0;
      const res = await observer.waitFor(px, py, 1);
      const tApplied = performance.now() - t0;
      dispatchMs.push(tDispatch);
      appliedMs.push(tApplied);
      if (res.ok) verifiedCount++;
    }

    // 50-step CAPTCHA slider drag (verified per-step + uncoalesced relative burst).
    const startX = Math.round(0.25 * (width - 1));
    const endX = Math.round(0.75 * (width - 1));
    const y = Math.round(0.55 * (height - 1));
    const ny = y / (height - 1);

    const verifiedDragTotalMs: number[] = [];
    const verifiedStepMs: number[] = [];
    let verifiedFreezeOver200ms = 0;
    let verifiedStepsLanded = 0;

    for (let r = 0; r < dragRounds; r++) {
      const dragStart = performance.now();
      client.sendInput({ op: "mouse", type: "down", x: startX / (width - 1), y: ny, button: 0 });
      await observer.waitFor(startX, y, 1);
      for (let step = 1; step <= 50; step++) {
        const px = Math.round(startX + ((endX - startX) * step) / 50);
        const t0 = performance.now();
        client.sendInput({ op: "mouse", type: "move", x: px / (width - 1), y: ny });
        const res = await observer.waitFor(px, y, 1);
        const dt = performance.now() - t0;
        verifiedStepMs.push(dt);
        if (dt > 200) verifiedFreezeOver200ms++;
        if (res.ok) verifiedStepsLanded++;
      }
      client.sendInput({ op: "mouse", type: "up", x: endX / (width - 1), y: ny, button: 0 });
      verifiedDragTotalMs.push(performance.now() - dragStart);
    }

    const burstDragTotalMs: number[] = [];
    let burstVerified = 0;
    for (let r = 0; r < dragRounds; r++) {
      client.sendInput({ op: "mouse", type: "move", x: startX / (width - 1), y: ny });
      await observer.waitFor(startX, y, 1);
      const dragStart = performance.now();
      client.sendInput({ op: "mouse", type: "down", x: startX / (width - 1), y: ny, button: 0 });
      let prevX = startX;
      for (let step = 1; step <= 50; step++) {
        const px = Math.round(startX + ((endX - startX) * step) / 50);
        const dx = px - prevX;
        prevX = px;
        // Relative moves are never coalesced by InputQueue, so all 50 steps execute on XTest.
        client.sendInput({ op: "mouse", type: "move", x: px / (width - 1), y: ny, dx, dy: 0, relative: true });
      }
      client.sendInput({ op: "mouse", type: "up", x: endX / (width - 1), y: ny, button: 0, relative: true });
      const res = await observer.waitFor(endX, y, 2);
      burstDragTotalMs.push(performance.now() - dragStart);
      if (res.ok) burstVerified++;
    }

    return {
      backendInfo: client.info,
      singleMove: {
        dispatchMs: summarize(dispatchMs),
        appliedMs: summarize(appliedMs),
        verifiedCount,
      },
      sliderDrag50Verified: {
        drags: dragRounds,
        stepsPerDrag: 50,
        totalMs: summarize(verifiedDragTotalMs),
        stepMs: summarize(verifiedStepMs),
        freezeOver200ms: verifiedFreezeOver200ms,
        verifiedStepsLanded,
      },
      sliderDrag50Burst: {
        drags: dragRounds,
        stepsPerDrag: 50,
        totalMs: summarize(burstDragTotalMs),
        verifiedDrags: burstVerified,
      },
    };
  } finally {
    await client.close();
  }
}

async function benchFfmpegMjpeg(env: NodeJS.ProcessEnv, display: string, width: number, height: number, targetFrames: number) {
  const args = [
    "-nostdin",
    "-loglevel",
    "error",
    "-f",
    "x11grab",
    "-draw_mouse",
    "0",
    "-framerate",
    "15",
    "-video_size",
    `${width}x${height}`,
    "-i",
    display,
    "-vf",
    `scale=${width}:${height}:flags=fast_bilinear`,
    "-c:v",
    "mjpeg",
    "-q:v",
    "5",
    "-threads",
    "1",
    "-f",
    "image2pipe",
    "pipe:1",
  ];
  const child = spawn("ffmpeg", args, { env, stdio: ["pipe", "pipe", "pipe"] });
  child.stdin?.end();
  let stderr = "";
  child.stderr?.on("data", (c: Buffer) => {
    stderr = (stderr + c.toString("utf8")).slice(-2048);
  });

  const warmup = 2;
  const needed = targetFrames + warmup;
  const arrivalMs: number[] = [];
  const frameSizes: number[] = [];
  let carry: Buffer = Buffer.alloc(0);

  try {
    await new Promise<void>((resolveDone, rejectDone) => {
      const timer = setTimeout(() => rejectDone(new Error(`ffmpeg x11grab timed out (${frameSizes.length}/${needed}): ${stderr}`)), 15_000); // timer: external ffmpeg x11grab capture timeout
      child.once("error", (err) => {
        clearTimeout(timer);
        rejectDone(err);
      });
      child.once("exit", (code) => {
        if (frameSizes.length < needed) {
          clearTimeout(timer);
          rejectDone(new Error(`ffmpeg exited early (${code}): ${stderr}`));
        }
      });
      child.stdout?.on("data", (chunk: Buffer) => {
        carry = carry.length === 0 ? chunk : Buffer.concat([carry, chunk]);
        while (carry.length > 0 && frameSizes.length < needed) {
          const start = carry.indexOf(Buffer.from([0xff, 0xd8]));
          if (start < 0) {
            carry = carry.subarray(Math.max(0, carry.length - 1));
            return;
          }
          if (start > 0) carry = carry.subarray(start);
          const end = carry.indexOf(Buffer.from([0xff, 0xd9]), 2);
          if (end < 0) {
            if (carry.length > MAX_MJPEG_FRAME) carry = Buffer.alloc(0);
            return;
          }
          const frameBytes = end + 2;
          carry = carry.subarray(frameBytes);
          arrivalMs.push(performance.now());
          frameSizes.push(frameBytes);
          if (frameSizes.length >= needed) {
            clearTimeout(timer);
            resolveDone();
            return;
          }
        }
      });
    });
  } finally {
    await stopProcess(child, 2_000);
  }

  const countedArrival = arrivalMs.slice(warmup);
  const countedSizes = frameSizes.slice(warmup);
  const intervals = countedArrival.slice(1).map((t, i) => t - countedArrival[i]!);
  const spanSec = Math.max(0.001, (countedArrival[countedArrival.length - 1]! - countedArrival[0]!) / 1000);
  const totalBytes = countedSizes.reduce((a, b) => a + b, 0);

  return {
    capture: "x11grab (ffmpeg)",
    encoder: "mjpeg -q:v 5",
    requestedFps: 15,
    frames: countedSizes.length,
    fps: round2((countedSizes.length - 1) / spanSec),
    intervalMs: summarize(intervals),
    freezeOver200ms: intervals.filter((g) => g > 200).length,
    bytesPerFrame: summarize(countedSizes),
    totalBytes,
    mbps: round2((totalBytes * 8) / spanSec / 1e6),
  };
}

async function benchScreenLinuxCapture(
  binary: string,
  env: NodeJS.ProcessEnv,
  width: number,
  height: number,
  codec: "jpeg" | "h264",
  targetFrames: number,
) {
  const client = await ScreenLinuxClient.open(binary, env, {
    codec,
    maxWidth: width,
    maxHeight: height,
    fps: 60,
    ...(codec === "h264" ? { bitrate: 4_000_000 } : {}),
  });
  const warmup = 2;
  const needed = targetFrames + warmup;
  const arrivalMs: number[] = [];
  const frameSizes: number[] = [];
  const reqLatencyMs: number[] = [];
  let keyframes = 0;

  try {
    for (let i = 0; i < needed; i++) {
      const t0 = performance.now();
      client.requestNextFrame();
      const frame = await client.nextVideoFrame(5_000);
      if (!frame) throw new Error(`stillfail-screen-linux (${codec}) timed out on frame ${i + 1}/${needed}`);
      const now = performance.now();
      arrivalMs.push(now);
      frameSizes.push(frame.bytes);
      reqLatencyMs.push(now - t0);
      if (i >= warmup && frame.key) keyframes++;
    }
  } finally {
    await client.close();
  }

  const countedArrival = arrivalMs.slice(warmup);
  const countedSizes = frameSizes.slice(warmup);
  const countedReq = reqLatencyMs.slice(warmup);
  const intervals = countedArrival.slice(1).map((t, i) => t - countedArrival[i]!);
  const spanSec = Math.max(0.001, (countedArrival[countedArrival.length - 1]! - countedArrival[0]!) / 1000);
  const totalBytes = countedSizes.reduce((a, b) => a + b, 0);

  return {
    capture: String(client.info.capture ?? "X11 (MIT-SHM + XDamage)"),
    encoder: String(client.info.encoder ?? codec),
    codec,
    requestedFps: 60,
    frames: countedSizes.length,
    keyframes,
    fps: round2((countedSizes.length - 1) / spanSec),
    intervalMs: summarize(intervals),
    requestToFrameMs: summarize(countedReq),
    freezeOver200ms: intervals.filter((g) => g > 200).length,
    bytesPerFrame: summarize(countedSizes),
    totalBytes,
    mbps: round2((totalBytes * 8) / spanSec / 1e6),
  };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const screenLinuxBin = resolveScreenLinuxBinary(opts.screenLinuxPath);
  const startedAt = new Date().toISOString();
  const wallStart = performance.now();

  const xvfbCtx = await startIsolatedXvfb(opts.width, opts.height);
  let observer: X11PointerObserver | null = null;
  let animator: ChildProcess | null = null;

  const cleanup = async () => {
    await observer?.close().catch(() => {});
    observer = null;
    await stopProcess(animator, 1_000).catch(() => {});
    animator = null;
    await stopProcess(xvfbCtx.xvfb, 2_000).catch(() => {});
    rmSync(xvfbCtx.tmpDir, { recursive: true, force: true });
  };

  const onSignal = (sig: NodeJS.Signals) => {
    void cleanup().finally(() => process.exit(sig === "SIGINT" ? 130 : 143));
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);

  try {
    observer = await X11PointerObserver.start(xvfbCtx.env);

    // 1. Input benchmarks on isolated Xvfb.
    const xdotoolSingle = await benchXdotoolSingleMove(xvfbCtx.env, opts.width, opts.height, opts.rounds);
    const xdotoolSlider = await benchXdotoolSlider50(xvfbCtx.env, opts.width, opts.height, opts.dragRounds);
    const xtest = await benchXTestInput(
      screenLinuxBin,
      xvfbCtx.env,
      observer,
      opts.width,
      opts.height,
      opts.rounds,
      opts.dragRounds,
    );

    // 2. Capture & encode benchmarks on the same animated X11 scene.
    animator = await startSceneAnimator(xvfbCtx.env, opts.width, opts.height);
    const ffmpegMjpeg = await benchFfmpegMjpeg(xvfbCtx.env, xvfbCtx.display, opts.width, opts.height, opts.frames);
    const screenLinuxJpeg = await benchScreenLinuxCapture(
      screenLinuxBin,
      xvfbCtx.env,
      opts.width,
      opts.height,
      "jpeg",
      opts.frames,
    );
    const screenLinuxH264 = await benchScreenLinuxCapture(
      screenLinuxBin,
      xvfbCtx.env,
      opts.width,
      opts.height,
      "h264",
      opts.frames,
    );

    let gitRev = "unknown";
    try {
      gitRev = execFileSync("git", ["rev-parse", "--short", "HEAD"], {
        cwd: resolve(import.meta.dirname, "../.."),
        encoding: "utf8",
      }).trim();
    } catch {}

    const speedup = {
      singleMoveAppliedP50x:
        xtest.singleMove.appliedMs.p50 > 0 ? round2(xdotoolSingle.latencyMs.p50 / xtest.singleMove.appliedMs.p50) : null,
      singleMoveAppliedP95x:
        xtest.singleMove.appliedMs.p95 > 0 ? round2(xdotoolSingle.latencyMs.p95 / xtest.singleMove.appliedMs.p95) : null,
      slider50VerifiedTotalP50x:
        xtest.sliderDrag50Verified.totalMs.p50 > 0
          ? round2(xdotoolSlider.totalMs.p50 / xtest.sliderDrag50Verified.totalMs.p50)
          : null,
      slider50BurstTotalP50x:
        xtest.sliderDrag50Burst.totalMs.p50 > 0
          ? round2(xdotoolSlider.totalMs.p50 / xtest.sliderDrag50Burst.totalMs.p50)
          : null,
      h264VsFfmpegBytesPerFrameReductionPct:
        ffmpegMjpeg.bytesPerFrame.mean > 0
          ? round2(((ffmpegMjpeg.bytesPerFrame.mean - screenLinuxH264.bytesPerFrame.mean) / ffmpegMjpeg.bytesPerFrame.mean) * 100)
          : null,
    };

    const result = {
      meta: {
        startedAt,
        durationMs: round2(performance.now() - wallStart),
        host: hostname(),
        gitRev,
        nodeVersion: process.version,
        display: xvfbCtx.display,
        resolution: `${opts.width}x${opts.height}`,
        rounds: opts.rounds,
        dragRounds: opts.dragRounds,
        frames: opts.frames,
        screenLinuxBinary: screenLinuxBin,
      },
      input: {
        xdotoolSingle,
        xdotoolSlider50: xdotoolSlider,
        xtest,
        speedup,
      },
      capture: {
        ffmpegMjpeg,
        screenLinuxJpeg,
        screenLinuxH264,
      },
    };

    if (opts.outPath) {
      mkdirSync(dirname(opts.outPath), { recursive: true });
      writeFileSync(opts.outPath, `${JSON.stringify(result, null, 2)}\n`, "utf8");
    }

    console.log(JSON.stringify(result, null, 2));
    console.error(
      `[bench] done in ${result.meta.durationMs} ms | singleMove p50: xdotool=${xdotoolSingle.latencyMs.p50}ms vs xtest=${xtest.singleMove.appliedMs.p50}ms (${speedup.singleMoveAppliedP50x}x) | slider50 p50: xdotool=${xdotoolSlider.totalMs.p50}ms vs xtest-verified=${xtest.sliderDrag50Verified.totalMs.p50}ms / burst=${xtest.sliderDrag50Burst.totalMs.p50}ms | bytes/frame mean: ffmpeg-mjpeg=${Math.round(ffmpegMjpeg.bytesPerFrame.mean)}B vs screen-linux-jpeg=${Math.round(screenLinuxJpeg.bytesPerFrame.mean)}B vs screen-linux-h264=${Math.round(screenLinuxH264.bytesPerFrame.mean)}B`,
    );
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    await cleanup();
  }
}

await main();
