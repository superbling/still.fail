// The worker holding stillfail-core owns one instance. The Web Lock and the routing of each tab's
// messages stay in worker.ts. Nothing in this adapter is shared by two owners.
import { checkShutdown } from "./pion-directory.ts";
import { pionCapabilities } from "./pion-capabilities.ts";

type PionRuntime = {
  imports: {
    pion_rt: WebAssembly.ModuleImports & {
      pion_ptr_alloc(size: bigint): bigint;
      pion_ptr_free(ptr: bigint): void;
      pion_rc_inc(obj: bigint): void;
      pion_rc_dec(obj: bigint): void;
    };
  };
  bindExports(exports: WebAssembly.Exports): void;
};

// core_runtime.pion's extern "C" functions. Even on wasm32, Pion passes a Ptr as an i64.
type CoreExports = WebAssembly.Exports & {
  memory: WebAssembly.Memory;
  pion_core_runtime_start(dir: bigint, dlen: bigint, origin: bigint, olen: bigint, beta: number): number;
  pion_core_runtime_send(json: bigint, len: bigint, bytes: bigint, blen: bigint): void;
  pion_core_runtime_on_wake(): bigint;
  pion_core_runtime_stop(): void;
};

type View = (ptr: bigint, len: bigint) => Uint8Array<ArrayBuffer>;

export type PionMemory = {
  readonly suspending: boolean;
  view: View;
  cstr(ptr: bigint): string;
  alloc(len: bigint): bigint;
  free(ptr: bigint): void;
  answer(bytes: Uint8Array | undefined, outLen: bigint): bigint;
};

/** createPionRuntime comes from the compiler's pion_wasm_rt.mjs. The remaining host functions
 * (shell, storage, etc.) are supplied together by this worker, before the module is instantiated.
 * A view borrows the current buffer only until the next call into Wasm or its allocator. */
async function instantiatePionCore(
  module: WebAssembly.Module,
  createPionRuntime: () => PionRuntime,
  emit: (message: unknown) => void,
  host: (view: View, memory: PionMemory, storage?: PendingStorage) => WebAssembly.ModuleImports,
  jspi?: JSPI,
  storage?: PendingStorage,
) {
  const rt = createPionRuntime();
  const api = rt.imports.pion_rt;
  let memory: WebAssembly.Memory | undefined;
  function buffer() {
    if (!memory) throw new Error("Pion core memory is not bound");
    return memory.buffer;
  }
  function view(ptr: bigint, len: bigint) {
    const buf = buffer();
    if (typeof ptr !== "bigint" || typeof len !== "bigint" || ptr < 0n || len < 0n ||
        (ptr === 0n && len !== 0n) || ptr + len > BigInt(buf.byteLength)) {
      throw new RangeError("Invalid Pion core memory range");
    }
    return new Uint8Array(buf, Number(ptr), Number(len));
  }

  // core_worker_slot.h: the worker holds one reference. A read transfers a second one to a
  // Pion array slot, releasing the placeholder the caller put there. A drop may call back into Wasm.
  let root = 0n;
  function replace(next: bigint) {
    if (next === root) return;
    const old = root;
    if (next) api.pion_rc_inc(next);
    root = next;
    if (old) api.pion_rc_dec(old);
  }
  function slot(ptr: bigint) {
    const bytes = view(ptr, 8n);
    return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }

  const decoder = new TextDecoder("utf-8", { fatal: true });
  // One stable address for the lifetime of this instance, like core_pion.c's g_queued.
  // A send may arrive before start requests the word, or while the Wasm stack is suspended.
  // Only publish to an existing allocation here. Never enter the allocator on enqueue.
  let word = 0n, waiting = 0n, openWaiting = 0n, takenMs = 0n;
  function publish() {
    if (word) slot(word).setBigInt64(0, waiting, true);
  }
  // `opens`: the message opens a chat, counted apart too, like core_pion.c's g_open_waiting.
  function enqueueSend(sentAt?: number, opens = false) {
    // After sleep, the page and a new worker can have different clock origins. Use wall time only between them.
    const preDispatch = typeof sentAt === "number" && Number.isFinite(sentAt) ? Math.max(0, Date.now() - sentAt) : 0;
    const at = performance.now();
    waiting++;
    if (opens) openWaiting++;
    publish();
    return async (send: () => Promise<void>) => {
      waiting--;
      if (opens) openWaiting--;
      publish();
      const wait = Math.floor(preDispatch + (performance.now() - at));
      takenMs = BigInt(wait > 0 ? wait : 0);
      try { await send() } finally { takenMs = 0n }
    };
  }
  const local = {
    mb_core_queued_word() {
      if (!word) {
        word = mem.alloc(8n);
        publish();
      }
      return word;
    },
    mb_core_open_waiting: () => openWaiting,
    // No statement gives way to it here: SQLite runs in this thread, so none can come while one runs.
    mb_core_open_waiting_word: () => 0n,
    mb_core_taken_wait_ms: () => takenMs,
    pion_core_wall_now_ms: () => BigInt(Date.now()),
    pion_core_mono_us: () => BigInt(Math.floor(performance.now() * 1000)),
    pion_core_utc_offset_min(ms: bigint) {
      const offset = new Date(Number(ms / 1000n) * 1000).getTimezoneOffset();
      return offset ? -offset : 0; // core_runtime_bridge.c reports zero if localtime fails.
    },
    mb_core_emit(json: bigint, len: bigint, bytes: bigint, blen: bigint) {
      const frame = JSON.parse(decoder.decode(view(json, len)));
      const payload = view(bytes, blen);
      // worker.ts can transfer the payload to the page as soon as we return.
      emit(blen ? { ...frame, bytes: payload.slice() } : frame);
      return 1;
    },
    pion_core_worker_root_has: () => Number(root !== 0n),
    pion_core_worker_root_clear: () => replace(0n),
    pion_core_worker_root_set_from(ptr: bigint) {
      replace(ptr === 0n ? 0n : slot(ptr).getBigUint64(0, true));
    },
    pion_core_worker_root_read_into(ptr: bigint) {
      if (ptr === 0n || !root) return 0;
      const dst = slot(ptr);
      const old = dst.getBigUint64(0, true);
      if (old !== root) {
        api.pion_rc_inc(root);
        dst.setBigUint64(0, root, true);
        if (old) api.pion_rc_dec(old);
      }
      return 1;
    },
  };

  const mem: PionMemory = {
    suspending: !!jspi,
    view,
    cstr(ptr) {
      const tail = view(ptr, BigInt(buffer().byteLength) - ptr);
      const end = tail.indexOf(0);
      if (end < 0) throw new RangeError("Unterminated Pion string");
      return decoder.decode(tail.subarray(0, end));
    },
    alloc: size => api.pion_ptr_alloc(size),
    free: ptr => api.pion_ptr_free(ptr),
    answer(bytes, outLen) {
      const len = BigInt(bytes?.length ?? 0);
      slot(outLen).setBigInt64(0, len, true);
      if (!bytes?.length) return 0n;
      const ptr = api.pion_ptr_alloc(len);
      view(ptr, len).set(bytes);
      return ptr;
    },
  };
  for (const group of [local, pionCapabilities(mem), host(view, mem, storage)]) {
    for (const [name, fn] of Object.entries(group)) {
      if (name in api) throw new Error(`Duplicate Pion core import: ${name}`);
      api[name] = fn;
    }
  }
  const missing = WebAssembly.Module.imports(module).filter(({ module, name, kind }) =>
    module !== "pion_rt" || kind !== "function" || !Object.hasOwn(api, name) || typeof api[name] !== "function");
  if (missing.length) throw new Error(`Missing Pion core imports: ${missing.map(i => i.module + "." + i.name).join(", ")}`);

  // Validate the actual functions first. A Suspending wrapper is an object.
  // In particular, a Promise returned directly to an i32 import converts to 0 (success).
  if (jspi) {
    for (const name of ["bsh_wait", "bsh_ask", "pion_core_accounts_sync_dir", "pion_core_accounts_read",
      "pion_core_accounts_write_atomic", "pion_core_accounts_remove_atomic"]) {
      api[name] = new jspi.Suspending(api[name] as Function);
    }
  }
  const instance = await WebAssembly.instantiate(module, rt.imports);
  const core = instance.exports as CoreExports;
  rt.bindExports(core);
  memory = core.memory;

  return { core, mem, enqueueSend };
}

type JSPI = {
  Suspending: new (fn: Function) => WebAssembly.ImportValue;
  promising<A extends unknown[], R>(fn: (...args: A) => R): (...args: A) => Promise<R>;
};

export function hasPionJSPI(): boolean {
  const js = WebAssembly as unknown as Partial<JSPI>;
  return typeof js.Suspending === "function" && typeof js.promising === "function";
}

type Inputs = [
  module: WebAssembly.Module,
  createPionRuntime: () => PionRuntime,
  emit: (message: unknown) => void,
  host: (view: View, memory: PionMemory, storage?: PendingStorage) => WebAssembly.ModuleImports,
];

const encoder = new TextEncoder();

function borrowText<T>(mem: PionMemory, text: string, use: (ptr: bigint, len: bigint) => T): T {
  return borrow(mem, text ? encoder.encode(text) : undefined, use);
}

// core_runtime.pion send_now: NULL alone means no payload. An empty file needs
// a valid address for the duration of the call, even though its length stays zero.
function borrow<T>(mem: PionMemory, data: Uint8Array | undefined, use: (ptr: bigint, len: bigint) => T): T {
  if (data === undefined) return use(0n, 0n);
  const len = BigInt(data.length);
  const size = len || 1n;
  const ptr = mem.alloc(size);
  let deferred = false;
  try {
    mem.view(ptr, size).set(data);
    const value = use(ptr, len);
    if (value instanceof Promise) {
      deferred = true;
      return value.finally(() => mem.free(ptr)) as T;
    }
    return value;
  } finally {
    if (!deferred) mem.free(ptr);
  }
}

export async function loadPionCore(...args: Inputs) {
  const { core, mem } = await instantiatePionCore(...args);
  // Synchronous callers have no pending sends. An emit must not start another turn on this stack.
  let active = false;
  function enter<T>(call: () => T): T {
    if (active) throw new Error("Reentrant Pion core call");
    active = true;
    try { return call() } finally { active = false }
  }
  return {
    start(dir: string, origin: string, beta: boolean) {
      return enter(() => borrowText(mem, dir, (d, dl) => borrowText(mem, origin, (o, ol) =>
        core.pion_core_runtime_start(d, dl, o, ol, Number(beta)))));
    },
    send(json: string, bytes?: Uint8Array) {
      enter(() => borrowText(mem, json, (j, jl) =>
        borrow(mem, bytes, (b, bl) => core.pion_core_runtime_send(j, jl, b, bl))));
    },
    onWake: () => enter(() => core.pion_core_runtime_on_wake()),
    stop: () => enter(() => core.pion_core_runtime_stop()),
  };
}

// Keep a storage operation until its reply reaches the core. Once stop is requested,
// even a reply taken by the core's own flush belongs to this stop. No new calls can
// enter after the Wasm stop returns, so one snapshot then covers the entire flush.
export class PendingStorage {
  readonly #calls = new Set<Promise<unknown>>();
  #stops = 0;

  issued(call: Promise<unknown>) { this.#calls.add(call) }
  delivered(call: Promise<unknown>) {
    if (!this.#stops) this.#calls.delete(call);
  }

  stop(run: (action: () => Promise<void>) => Promise<void>, flush: () => Promise<void>) {
    this.#stops++;
    return run(async () => {
      const errors: unknown[] = [];
      try {
        try { await flush() } catch (error) { errors.push(error) }
        for (const result of await Promise.allSettled(this.#calls)) {
          if (result.status === "rejected") errors.push(result.reason);
        }
      } finally {
        this.#calls.clear();
        this.#stops--;
      }
      checkShutdown(errors);
    });
  }
}

// Match core_pion.c. A chat cannot observe writes to these preferences.
const BARRIER = 0, OTHER_SUB = 1, CHAT_SUB = 2, CHAT_WINDOW = 3, SUB_BYPASS_CAP = 4, MSG_FIRST_CAP = 8;
const uiKeys = new Set([
  "barsBy", "sidebars", "listFilter", "listScope", "onlyMine", "onlyWatching", "jobsSeen", "trouble", "remoteTabs",
  "boardViews", "boardGroups", "boardShowEmpty", "driveViews", "driveFavorites", "driveFavoritesHidden", "reader",
  "terminalZoom", "cpuDial", "shareLook", "workspaceWindows", "workspacePinned", "workspaceOrder", "loneWindows",
  "dropFiles", "monoidHintDismissed", "gardenAsksClosed", "christmasRecapSeen", "appearance", "fonts", "typography", "badge",
  "badgeKinds", "screenQuality", "screenFps", "screenBitrate", "screenTouch", "screenKeepCtrl", "screenKeyMap",
  "screenHoldMenu", "screenChroma444", "screenGamepadMouse",
]);
type Order = { prio: number; id?: number; from?: number };
const barrier = { prio: BARRIER };
const object = (v: unknown) => v !== null && typeof v === "object" && !Array.isArray(v);
const validId = (v: unknown) => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;

function classifySend(json: string, hasBytes: boolean): Order {
  if (hasBytes || !json || json.length > 4096 || (!json.includes('"subscribe"') && !json.includes('"call"'))) return barrier;
  let m;
  try { m = JSON.parse(json) } catch { return barrier }
  // The worker uses JSON.stringify. Reject ambiguous input such as duplicate keys.
  if (!object(m) || JSON.stringify(m) !== json || Object.hasOwn(m, "unsubscribe") || Object.hasOwn(m, "cancel") ||
      !Object.hasOwn(m, "id") || !validId(m.id)) return barrier;
  const { id, call, params, subscribe } = m;
  const from = Object.hasOwn(m, "from") ? m.from : undefined;
  if (Object.hasOwn(m, "call")) {
    if (from !== undefined || Object.hasOwn(m, "subscribe")) return barrier;
    if (call === "inbox.keep") return { prio: OTHER_SUB, id };
    if (!object(params)) return barrier;
    if (call === "chat.window") return { prio: CHAT_WINDOW, id };
    if (call !== "prefs.set" || json.includes("\\")) return barrier;
    const keys = Object.keys(params);
    return keys.some(k => uiKeys.has(k)) && keys.every(k => uiKeys.has(k) || (k === "fill" && typeof params.fill === "boolean"))
      ? { prio: OTHER_SUB, id } : barrier;
  }
  if ((from !== undefined && !validId(from)) || !Object.hasOwn(m, "subscribe") || !object(subscribe) ||
      typeof subscribe.topic !== "string" || !subscribe.topic) return barrier;
  return { prio: subscribe.topic === "chat" ? CHAT_SUB : OTHER_SUB, id, from };
}

type Send = Order & { kind: "send"; bypassCount: number; run(): Promise<void> };
type Task = Send | { kind: "barrier"; run(): Promise<void> };
function mayPass(cur: Send, node: Send) {
  return cur.prio === OTHER_SUB && cur.bypassCount < SUB_BYPASS_CAP &&
    cur.id !== node.id && cur.id !== node.from && cur.from !== node.id;
}
function insertSend(tasks: Task[], node: Send) {
  if (node.prio !== CHAT_SUB) return tasks.push(node);
  const tail = tasks.at(-1);
  const win = tail?.kind === "send" && tail.prio === CHAT_WINDOW && tail.id !== node.id && tail.id !== node.from ? tail : undefined;
  // Only pass a contiguous suffix. Charge each skipped entry once for the pair.
  let at = tasks.length - (win ? 1 : 0);
  while (at > 0) {
    const cur = tasks[at - 1]!;
    if (cur.kind !== "send" || !mayPass(cur, node) || (win && !mayPass(cur, win))) break;
    cur.bypassCount++;
    at--;
  }
  if (win) { tasks.pop(); tasks.splice(at, 0, win, node) }
  else tasks.splice(at, 0, node);
}

// Only the worker owning this instance enters Wasm. Promise integration can suspend any
// entry at a storage or SQL import. Queue even timer and microtask wakes behind that suspended stack.
// Any throw out of a live entry (a trap, or a host import's own Error unwinding the Wasm stack) leaves the instance
// unusable: onTrap is told once, so the worker can give up the Web Lock rather than hold it with a dead core.
export async function loadAsyncPionCore(...args: [...Inputs, onTrap?: (error: unknown) => void]) {
  if (!hasPionJSPI()) throw new Error("Asynchronous Pion storage requires WebAssembly JSPI");
  const js = WebAssembly as unknown as JSPI;
  const storage = new PendingStorage();
  const [module, createPionRuntime, emit, host, onTrap] = args;
  const { core, mem, enqueueSend } = await instantiatePionCore(module, createPionRuntime, emit, host, js, storage);
  const start = js.promising(core.pion_core_runtime_start);
  const send = js.promising(core.pion_core_runtime_send);
  const wake = js.promising(core.pion_core_runtime_on_wake);
  const stop = js.promising(core.pion_core_runtime_stop);
  const tasks: Task[] = [];
  let pumping = false, sentSinceWake = 0, generation = 0, live = false;
  let wakeSlot: { ticket: number; promise: Promise<bigint>; run(): Promise<void> } | undefined;
  let stopped: Promise<void> | undefined;
  let trap: { error: unknown } | undefined;
  // A failed entry may leave the runtime halfway through a start or stop.
  // Drain the queue, but never call that instance again.
  async function enter<T>(action: () => Promise<T>, starting = false): Promise<T> {
    if (trap) throw trap.error;
    try { return await action() }
    catch (error) {
      if (!trap && (starting || live || error instanceof WebAssembly.RuntimeError)) {
        trap = { error };
        try { onTrap?.(error) } catch { /* the caller's own failure never hides this one */ }
      }
      throw error;
    }
  }
  // Let the worker receive page messages between microtask-chained wakes.
  const yieldTurn = () => typeof MessageChannel === "function" ? new Promise<void>(resolve => {
    const channel = new MessageChannel();
    channel.port1.onmessage = () => { channel.port1.close(); channel.port2.close(); resolve(); };
    channel.port2.postMessage(0);
  }) : typeof setTimeout === "function" ? new Promise<void>(resolve => setTimeout(resolve, 0)) : Promise.resolve();
  async function pump() {
    if (pumping) return;
    pumping = true;
    await Promise.resolve(); // Collect this turn's sends before entering Wasm.
    while (tasks.length || wakeSlot) {
      if (tasks.length && (!wakeSlot || tasks[0]!.kind !== "send" || sentSinceWake < MSG_FIRST_CAP)) {
        const task = tasks.shift()!;
        sentSinceWake = task.kind === "send" ? sentSinceWake + 1 : 0;
        await task.run();
      } else {
        const w = wakeSlot!;
        wakeSlot = undefined;
        sentSinceWake = 0;
        await w.run();
        if (!tasks.length && wakeSlot) await yieldTurn();
      }
    }
    pumping = false;
  }
  function pending<T>(action: () => Promise<T>) {
    let run!: () => Promise<void>;
    const promise = new Promise<T>((resolve, reject) => {
      run = async () => { try { resolve(await action()) } catch (error) { reject(error) } };
    });
    return { promise, run };
  }
  function enqueueBarrier<T>(action: () => Promise<T>) {
    const task = pending(action);
    tasks.push({ kind: "barrier", run: task.run });
    void pump();
    return task.promise;
  }
  return {
    isTrapped: () => trap !== undefined,
    start(dir: string, origin: string, beta: boolean) {
      if (trap) return Promise.reject(trap.error);
      stopped = undefined;
      return enqueueBarrier(() => enter(async () => {
        const result = await borrowText(mem, dir, (d, dl) => borrowText(mem, origin, (o, ol) =>
          start(d, dl, o, ol, Number(beta))));
        if (result) live = true;
        return result;
      }, true));
    },
    send(json: string, bytes?: Uint8Array, sentAt?: number) {
      const payload = bytes?.slice();
      const order = classifySend(json, bytes !== undefined);
      const take = enqueueSend(sentAt, order.prio === CHAT_SUB);
      const task = pending(() => take(() => enter(() => borrowText(mem, json, (j, jl) =>
        borrow(mem, payload, (b, bl) => send(j, jl, b, bl))))));
      insertSend(tasks, { kind: "send", ...order, bypassCount: 0, run: task.run });
      void pump();
      return task.promise;
    },
    // Capture this callback when scheduling the timer, before a possible stop and restart.
    get onWake() {
      const ticket = generation;
      return () => {
        if (trap || ticket !== generation) return Promise.resolve(-1n);
        if (wakeSlot?.ticket === ticket) return wakeSlot.promise;
        wakeSlot = { ticket, ...pending(async () => live && !trap && ticket === generation ? enter(wake) : -1n) };
        void pump();
        return wakeSlot.promise;
      };
    },
    stop: () => stopped ??= storage.stop(enqueueBarrier, async () => {
      try {
        if (trap) throw trap.error;
        if (live) await enter(stop);
      } finally {
        live = false;
        generation++;
        void wakeSlot?.run();
        wakeSlot = undefined;
      }
    }),
  };
}
