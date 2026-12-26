// Pion WebAssembly (wasm32) Zero-Dependency Universal Runtime (Browser + Node.js)
// Exact byte-for-byte linear memory layout parity with runtime/pion_rt.h (64-bit ABI):
//   PionHeader  (24B @ payload - 24): owner_tid:u32@0, local_rc:u32@4, shared_rc:u32@8,
//                                     type_tag:u16@12, flags:u16@14, drop_fn_idx:u64@16
//   PionString  (8B+len): len:i64@0, data:u8[]@8
//   PionBytes   (24B):    len:i64@0, cap:i64@8, data_ptr:i64@16
//   PionStrBuf  (24B):    len:i64@0, cap:i64@8, data_ptr:i64@16
//   PionArray   (32B):    len:i64@0, cap:i64@8, elem_is_obj:i32@16, pad:i32@20, data_ptr:i64@24
//   PionMap     (32B):    len:i64@0, cap:i64@8, val_is_obj:i32@16, key_is_int:i32@20, entries_ptr:i64@24
//   PionMapEntry(32B):    key:i64@0, hash:u64@8, val:i64@16, state:u8@24

export const PION_WASM_RT_ABI = 6;

const TAG_STRING  = 1;
const TAG_BYTES   = 2;
const TAG_ARRAY   = 3;
const TAG_STRUCT  = 4;
const TAG_ENUM    = 5;
const TAG_CLOSURE = 6;
const TAG_MAP     = 7;
const TAG_CHANNEL = 8;
const TAG_MUTEX   = 9;
const TAG_ATOMIC  = 10;
const TAG_STRBUF  = 11;
const TAG_SCOPE   = 12;
const TAG_WORLD   = 13;

const FLAG_FROZEN   = 1;
const FLAG_IMMORTAL = 2;

const HEADER_SIZE = 24;
const PAGE_SIZE = 65536;

// 9 small slab size classes (<= 512 B) shared with Wasm at __pion_slab_ctl+0..35.
const SMALL_CLASSES = [32, 48, 64, 96, 128, 192, 256, 384, 512];
const SMALL_CLASS_IDX = new Map(SMALL_CLASSES.map((sz, i) => [sz, i]));
const ALLOC_MAGIC = 0x50494f4e; // "PION"
const FREE_MAGIC  = 0x46524545; // "FREE"

const IS_NODE_ENV = typeof process !== "undefined" && Boolean(process.versions && process.versions.node);
const HAS_GET_BUILTIN = IS_NODE_ENV && typeof process.getBuiltinModule === "function";
function getBuiltin(name) {
  return HAS_GET_BUILTIN ? process.getBuiltinModule(name) : null;
}

const textDecoder = new TextDecoder("utf-8", { fatal: false });
const textEncoder = new TextEncoder();

const _f64Buf = new ArrayBuffer(8);
const _f64Arr = new Float64Array(_f64Buf);
const _u64Arr = new BigUint64Array(_f64Buf);

function c99Pow(x, y) {
  if (y === 0) return 1.0;
  if (x === 1) return 1.0;
  if (x === -1 && (y === Infinity || y === -Infinity)) return 1.0;
  return Math.pow(x, y);
}

function c99Round(x) {
  if (!Number.isFinite(x) || x === 0) return x;
  const ax = Math.abs(x);
  const fl = Math.floor(ax);
  const res = (ax - fl >= 0.5) ? (fl + 1) : fl;
  return x < 0 ? -res : res;
}

export function formatG(v, sigDigits) {
  if (Number.isNaN(v)) return "nan";
  if (v === Infinity) return "inf";
  if (v === -Infinity) return "-inf";
  if (v === 0) return Object.is(v, -0) ? "-0" : "0";
  _f64Arr[0] = v;
  const bits = _u64Arr[0];
  const sign = (bits >> 63n) !== 0n;
  const rawExp = Number((bits >> 52n) & 0x7ffn);
  const frac = bits & 0xfffffffffffffn;
  const mant = rawExp === 0 ? frac : ((1n << 52n) | frac);
  const e2 = rawExp === 0 ? -1074 : (rawExp - 1075);
  const p = sigDigits > 0 ? sigDigits : 1;
  let e10 = Math.floor(Math.log10(Math.abs(v)));
  const num = e2 >= 0 ? (mant << BigInt(e2)) : mant;
  const den = e2 >= 0 ? 1n : (1n << BigInt(-e2));
  const shift = (p - 1) - e10;
  let sNum = shift >= 0 ? (num * (10n ** BigInt(shift))) : num;
  let sDen = shift >= 0 ? den : (den * (10n ** BigInt(-shift)));
  const low = 10n ** BigInt(p - 1);
  const high = low * 10n;
  while (sNum < low * sDen) {
    e10 -= 1;
    sNum *= 10n;
  }
  while (sNum >= high * sDen) {
    e10 += 1;
    sDen *= 10n;
  }
  let q = sNum / sDen;
  const rem = sNum % sDen;
  const twiceRem = rem << 1n;
  if (twiceRem > sDen || (twiceRem === sDen && (q & 1n) === 1n)) {
    q += 1n;
  }
  if (q === high) {
    q = low;
    e10 += 1;
  }
  const digits = q.toString();
  const pfx = sign ? "-" : "";
  if (e10 < -4 || e10 >= p) {
    const trimmed = digits.replace(/0+$/, "");
    const mantStr = trimmed.length === 1 ? trimmed : (trimmed[0] + "." + trimmed.slice(1));
    const expSign = e10 >= 0 ? "+" : "-";
    const expAbs = Math.abs(e10).toString().padStart(2, "0");
    return pfx + mantStr + "e" + expSign + expAbs;
  }
  if (e10 < 0) {
    const trimmed = digits.replace(/0+$/, "");
    return pfx + "0." + "0".repeat(-e10 - 1) + trimmed;
  }
  const intPart = digits.slice(0, e10 + 1);
  const fracPart = digits.slice(e10 + 1).replace(/0+$/, "");
  return fracPart.length > 0 ? (pfx + intPart + "." + fracPart) : (pfx + intPart);
}

function splitmix64(x) {
  let z = BigInt.asUintN(64, x + 0x9e3779b97f4a7c15n);
  z = BigInt.asUintN(64, (z ^ (z >> 30n)) * 0xbf58476d1ce4e5b9n);
  z = BigInt.asUintN(64, (z ^ (z >> 27n)) * 0x94d049bb133111ebn);
  return BigInt.asUintN(64, z ^ (z >> 31n));
}

function wymix64(a, b) {
  const r = BigInt.asUintN(64, a) * BigInt.asUintN(64, b);
  return BigInt.asUintN(64, r ^ (r >> 64n));
}

function hashBytes64(u8, dv, off, len, seed1, seed2) {
  const K = 0x9e3779b97f4a7c15n;
  const s1 = BigInt.asUintN(64, seed1 ^ 0x517cc1b727220a95n);
  const s2 = BigInt.asUintN(64, seed2 ^ K);
  const origLen = BigInt(len);
  let h = BigInt.asUintN(64, s1 ^ BigInt.asUintN(64, origLen * K));
  let p = off;
  let rem = len;
  while (rem > 8) {
    const w = dv.getBigUint64(p, true);
    h = wymix64(w ^ s1, h ^ s2);
    p += 8;
    rem -= 8;
  }
  let tail = 0n;
  if (rem >= 4) {
    tail = BigInt(dv.getUint32(p, true)) | (BigInt(dv.getUint32(p + rem - 4, true)) << 32n);
  } else if (rem >= 2) {
    tail = BigInt(dv.getUint16(p, true)) | (BigInt(u8[p + rem - 1]) << 16n);
  } else if (rem === 1) {
    tail = BigInt(u8[p]);
  }
  h = wymix64(tail ^ s1, h ^ s2);
  h = wymix64(h ^ origLen, s2 ^ 0x94d049bb133111ebn);
  return h === 0n ? 1n : h;
}

function hashInt64(k, seed1, seed2) {
  const s1 = BigInt.asUintN(64, seed1 ^ 0x517cc1b727220a95n);
  const s2 = BigInt.asUintN(64, seed2 ^ 0x9e3779b97f4a7c15n);
  const h = wymix64(BigInt.asUintN(64, k) ^ s1, s2);
  return h === 0n ? 1n : h;
}

function parseWasmNameSection(bytes) {
  const names = new Map();
  if (!bytes || bytes.byteLength < 8) return names;
  const buf = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (buf[0] !== 0x00 || buf[1] !== 0x61 || buf[2] !== 0x73 || buf[3] !== 0x6d) return names;
  let pos = 8;
  const len = buf.length;
  function readU32(limit) {
    let res = 0;
    let shift = 0;
    while (pos < limit) {
      const b = buf[pos++];
      if (shift === 28 && (b & 0xf0) !== 0) return -1;
      res |= (b & 0x7f) << shift;
      if ((b & 0x80) === 0) return res >>> 0;
      shift += 7;
      if (shift > 28) return -1;
    }
    return -1;
  }
  while (pos < len) {
    const secId = buf[pos++];
    const secLen = readU32(len);
    if (secLen < 0 || secLen > len - pos) break;
    const secEnd = pos + secLen;
    if (secId === 0) {
      const nameLen = readU32(secEnd);
      if (nameLen >= 0 && nameLen <= secEnd - pos) {
        const secName = textDecoder.decode(buf.subarray(pos, pos + nameLen));
        pos += nameLen;
        if (secName === "name") {
          while (pos < secEnd) {
            const subId = buf[pos++];
            const subLen = readU32(secEnd);
            if (subLen < 0 || subLen > secEnd - pos) break;
            const subEnd = pos + subLen;
            if (subId === 1) {
              const count = readU32(subEnd);
              if (count < 0) break;
              for (let i = 0; i < count && pos < subEnd; i++) {
                const fnIdx = readU32(subEnd);
                const fnNameLen = readU32(subEnd);
                if (fnIdx < 0 || fnNameLen < 0 || fnNameLen > subEnd - pos) break;
                const fnName = textDecoder.decode(buf.subarray(pos, pos + fnNameLen));
                pos += fnNameLen;
                names.set(fnIdx, fnName);
              }
            }
            pos = subEnd;
          }
        }
      }
    }
    pos = secEnd;
  }
  return names;
}

function writeFileAtomicExclusive(fs, destPath, content, label) {
  let tmpPath = "";
  let fd = -1;
  let lastErr = null;
  for (let attempt = 0; attempt < 32; attempt++) {
    tmpPath = `${destPath}.tmp.${process.pid}.${Date.now()}.${attempt}`;
    try {
      fd = fs.openSync(tmpPath, "wx", 0o600);
      break;
    } catch (e) {
      lastErr = e;
      if (!e || e.code !== "EEXIST") break;
    }
  }
  if (fd < 0) {
    if (typeof process !== "undefined" && process.stderr) {
      process.stderr.write(`pion_prof: failed to create temp file for ${label} (${destPath}): ${lastErr ? lastErr.message : "unknown"}\n`);
    }
    return false;
  }
  try {
    fs.writeFileSync(fd, content, "utf8");
    fs.closeSync(fd);
    fd = -1;
    fs.renameSync(tmpPath, destPath);
    return true;
  } catch (e) {
    if (fd >= 0) {
      try { fs.closeSync(fd); } catch {}
    }
    try { fs.unlinkSync(tmpPath); } catch {}
    if (typeof process !== "undefined" && process.stderr) {
      process.stderr.write(`pion_prof: failed to write ${label} (${destPath}): ${e ? e.message : "unknown"}\n`);
    }
    return false;
  }
}

const PROF_LIVE_MAX = 500000;

function createWasmProfiler(options, isNode, nodeFs) {
  const env = isNode && typeof process !== "undefined" && process.env ? process.env : null;
  const outPath = options.profOut || (env && env.PION_PROF_OUT ? env.PION_PROF_OUT : "");
  if (!outPath) return null;

  const parseIntOr = (v, dflt) => {
    if (v === undefined || v === null || v === "") return dflt;
    const n = Number.parseInt(String(v), 10);
    return Number.isFinite(n) ? n : dflt;
  };
  const modes = options.profModes !== undefined
    ? (options.profModes | 0)
    : parseIntOr(env && env.PION_PROF_MODES, 2);
  const explicitBuildModes = options.profBuildModes !== undefined
    ? (options.profBuildModes | 0)
    : (env && env.PION_PROF_BUILD_MODES !== undefined && env.PION_PROF_BUILD_MODES !== ""
      ? parseIntOr(env.PION_PROF_BUILD_MODES, 0)
      : null);
  const buildModes = explicitBuildModes !== null ? explicitBuildModes : 0;
  const cpuWinOut = env && env.PION_PROF_CPU_OUT ? env.PION_PROF_CPU_OUT : "";
  const cpuWinInterval = Math.max(100, parseIntOr(env && env.PION_PROF_CPU_INTERVAL, 1000));
  const sampleRate = Math.max(
    1,
    options.profSampleRate !== undefined
      ? (options.profSampleRate | 0)
      : parseIntOr(env && env.PION_PROF_SAMPLE_RATE, 64),
  );
  const retained = options.profRetained !== undefined
    ? Boolean(options.profRetained)
    : Boolean(env && env.PION_PROF_RETAINED === "1");
  const inheritEnv = env && env.PION_PROF_INHERIT === "1";

  if (env && !inheritEnv && !options.profOut) {
    delete env.PION_PROF_OUT;
    delete env.PION_PROF_MODES;
    delete env.PION_PROF_BUILD_MODES;
    delete env.PION_PROF_SAMPLE_RATE;
    delete env.PION_PROF_RETAINED;
    delete env.PION_PROF_HZ;
    delete env.PION_PROF_INHERIT;
    delete env.PION_PROF_CPU_OUT;
    delete env.PION_PROF_CPU_INTERVAL;
  }

  const wasmFuncNames = parseWasmNameSection(options.wasmBytes);
  const dropSymCache = new Map();

  const nowMsFn = () => (typeof performance !== "undefined" ? performance.now() : Date.now());
  const state = {
    outPath,
    modes,
    buildModes,
    hasExplicitBuildModes: explicitBuildModes !== null,
    cpuWinOut,
    cpuWinInterval,
    cpuSession: null,
    cpuProfile: null,
    sampleRate,
    retained,
    paused: false,
    flushed: false,
    inHook: false,
    wallAccumMs: 0,
    cpuAccumUs: 0,
    wallStartMs: nowMsFn(),
    cpuStart: isNode && typeof process.cpuUsage === "function" ? process.cpuUsage() : null,
    reservedBytes: 0,
    peakReservedBytes: 0,
    backingAllocBytes: 0,
    backingAllocCount: 0,
    backingFreeBytes: 0,
    backingInuseBytes: 0,
    allocSeq: 0,
    rcSeq: 0,
    backingSeq: 0,
    droppedAlloc: 0,
    droppedRc: 0,
    retainedTruncated: 0,
    tagStats: new Map(),
    typeStats: new Map(),
    allocStacks: new Map(),
    rcStacks: new Map(),
    backingStacks: new Map(),
    liveMap: retained ? new Map() : null,
  };

  function getTagStat(tag) {
    let st = state.tagStats.get(tag);
    if (!st) {
      st = {
        alloc_count: 0, alloc_bytes: 0,
        free_count: 0, free_bytes: 0,
        inuse_count: 0, inuse_bytes: 0,
        rc_inc: 0, rc_dec: 0,
        rc_atomic_inc: 0, rc_atomic_dec: 0,
        rc_destroy: 0, rc_immortal: 0,
      };
      state.tagStats.set(tag, st);
    }
    return st;
  }

  function resolveDropSym(dropIdx, exportsObj) {
    if (!dropIdx) return "0";
    let cached = dropSymCache.get(dropIdx);
    if (cached !== undefined) return cached;
    let sym;
    if ((dropIdx & 0x80000000) !== 0) {
      sym = "sym:pion_drop_slots_" + ((~dropIdx) >>> 0);
    } else if (exportsObj && exportsObj.__indirect_function_table) {
      const fn = exportsObj.__indirect_function_table.get(dropIdx);
      if (fn && fn.name !== undefined && fn.name !== "") {
        const fnIdx = Number(fn.name);
        if (Number.isInteger(fnIdx) && wasmFuncNames.has(fnIdx)) {
          sym = "sym:" + wasmFuncNames.get(fnIdx);
        } else {
          sym = "sym:wasm-function[" + fn.name + "]";
        }
      } else {
        sym = "sym:table_" + dropIdx;
      }
    } else {
      sym = "sym:table_" + dropIdx;
    }
    dropSymCache.set(dropIdx, sym);
    return sym;
  }

  function getTypeStat(tag, dropSym) {
    const key = tag + "\0" + dropSym;
    let st = state.typeStats.get(key);
    if (!st) {
      st = {
        tag, dropSym,
        alloc_count: 0, alloc_bytes: 0,
        free_count: 0, free_bytes: 0,
        inuse_count: 0, inuse_bytes: 0,
      };
      state.typeStats.set(key, st);
    }
    return st;
  }

  function captureStack(extraPrefix) {
    const frames = [];
    if (extraPrefix) frames.push("sym:" + extraPrefix);
    const prevLimit = Error.stackTraceLimit;
    const prevPrepare = Error.prepareStackTrace;
    let sites = null;
    try {
      Error.stackTraceLimit = 48;
      Error.prepareStackTrace = (_err, st) => st;
      const holder = {};
      Error.captureStackTrace(holder);
      sites = holder.stack;
    } finally {
      Error.prepareStackTrace = prevPrepare;
      Error.stackTraceLimit = prevLimit;
    }
    if (Array.isArray(sites)) {
      for (let i = 0; i < sites.length; i++) {
        const site = sites[i];
        const fileName = (typeof site.getFileName === "function" ? site.getFileName() : "") || "";
        const fnName = (typeof site.getFunctionName === "function" ? site.getFunctionName() : "") || "";
        let isWasm = fileName.startsWith("wasm://") || fnName.includes("wasm-function[");
        let siteStr = "";
        if (!isWasm && typeof site.isWasm === "function") {
          try { isWasm = Boolean(site.isWasm()); } catch {}
        }
        if (isWasm) {
          let m = fnName.match(/wasm-function\[(\d+)\]/);
          if (!m) {
            siteStr = String(site);
            m = siteStr.match(/wasm-function\[(\d+)\]/);
          }
          if (m) {
            const fnIdx = Number.parseInt(m[1], 10);
            const resolved = wasmFuncNames.get(fnIdx);
            frames.push("sym:" + (resolved || ("wasm-function[" + fnIdx + "]")));
          } else if (fnName.length > 0) {
            const clean = fnName.startsWith("$") ? fnName.slice(1) : fnName;
            frames.push("sym:" + clean);
          }
        }
      }
    }
    if (frames.length === 0) frames.push("sym:unknown");
    return frames.join(",");
  }

  function startCpuWindow() {
    if (!state.cpuWinOut || state.cpuSession || !isNode) return;
    const inspector = options.inspector || getBuiltin("node:inspector");
    if (!inspector || typeof inspector.Session !== "function") return;
    try {
      const sess = new inspector.Session();
      sess.connect();
      sess.post("Profiler.enable");
      sess.post("Profiler.setSamplingInterval", { interval: state.cpuWinInterval });
      sess.post("Profiler.start");
      state.cpuSession = sess;
    } catch {
      state.cpuSession = null;
    }
  }

  function stopCpuWindow() {
    if (!state.cpuSession) return;
    const sess = state.cpuSession;
    state.cpuSession = null;
    try {
      sess.post("Profiler.stop", (err, res) => {
        if (!err && res && res.profile) {
          state.cpuProfile = res.profile;
        }
      });
    } catch {}
    try { sess.disconnect(); } catch {}
  }

  return {
    state,
    setBuildModes(bm) {
      if (!state.hasExplicitBuildModes) {
        state.buildModes = bm | 0;
      }
    },
    updateReserved(bytes) {
      if (bytes > 0) {
        state.reservedBytes = bytes;
        if (bytes > state.peakReservedBytes) state.peakReservedBytes = bytes;
      }
    },
    pause() {
      if (!state.paused) {
        const dt = nowMsFn() - state.wallStartMs;
        if (dt > 0) state.wallAccumMs += dt;
        if (state.cpuStart && isNode && typeof process.cpuUsage === "function") {
          const u = process.cpuUsage(state.cpuStart);
          const dc = u.user + u.system;
          if (dc > 0) state.cpuAccumUs += dc;
        }
        stopCpuWindow();
        state.paused = true;
      }
    },
    resume() {
      if (state.paused && !state.flushed) {
        state.wallStartMs = nowMsFn();
        state.cpuStart = isNode && typeof process.cpuUsage === "function" ? process.cpuUsage() : null;
        state.paused = false;
        startCpuWindow();
      }
    },
    reset() {
      stopCpuWindow();
      state.cpuProfile = null;
      state.wallAccumMs = 0;
      state.cpuAccumUs = 0;
      state.wallStartMs = nowMsFn();
      state.cpuStart = isNode && typeof process.cpuUsage === "function" ? process.cpuUsage() : null;
      state.peakReservedBytes = state.reservedBytes;
      state.backingAllocBytes = 0;
      state.backingAllocCount = 0;
      state.backingFreeBytes = 0;
      state.backingInuseBytes = 0;
      state.allocSeq = 0;
      state.rcSeq = 0;
      state.backingSeq = 0;
      state.droppedAlloc = 0;
      state.droppedRc = 0;
      state.retainedTruncated = 0;
      state.tagStats.clear();
      state.typeStats.clear();
      state.allocStacks.clear();
      state.rcStacks.clear();
      state.backingStacks.clear();
      if (state.liveMap) state.liveMap.clear();
      if (!state.paused) startCpuWindow();
    },
    onManagedAlloc(hdr, allocSz, tag, dropIdx, exportsObj) {
      if (state.paused || state.inHook || (state.modes & 2) === 0) return;
      state.inHook = true;
      try {
        const ts = getTagStat(tag);
        ts.alloc_count += 1;
        ts.alloc_bytes += allocSz;
        ts.inuse_count += 1;
        ts.inuse_bytes += allocSz;

        const dropSym = resolveDropSym(dropIdx, exportsObj);
        const tys = getTypeStat(tag, dropSym);
        tys.alloc_count += 1;
        tys.alloc_bytes += allocSz;
        tys.inuse_count += 1;
        tys.inuse_bytes += allocSz;

        const seq = state.allocSeq++;
        const takeSample = (seq % state.sampleRate) === 0;
        let frames = null;
        if (takeSample) {
          frames = captureStack(null);
          const sk = tag + "\0" + frames;
          let se = state.allocStacks.get(sk);
          if (!se) {
            se = { tag, frames, count: 0, bytes: 0 };
            state.allocStacks.set(sk, se);
          }
          se.count += state.sampleRate;
          se.bytes += allocSz * state.sampleRate;
        }
        if (state.liveMap) {
          if (state.liveMap.size < PROF_LIVE_MAX) {
            if (frames === null) frames = captureStack(null);
            state.liveMap.set(hdr, { tag, bytes: allocSz, frames });
          } else {
            state.retainedTruncated = 1;
          }
        }
      } finally {
        state.inHook = false;
      }
    },
    onManagedRetire(hdr, allocSz, tag, dropIdx, exportsObj) {
      if (state.inHook) return;
      if (state.liveMap && (state.modes & 2) !== 0) {
        state.liveMap.delete(hdr);
      }
      if (state.paused) return;
      state.inHook = true;
      try {
        const ts = getTagStat(tag);
        if ((state.modes & 4) !== 0) {
          ts.rc_destroy += 1;
        }
        if ((state.modes & 2) !== 0) {
          ts.free_count += 1;
          ts.free_bytes += allocSz;
          ts.inuse_count -= 1;
          ts.inuse_bytes -= allocSz;

          const dropSym = resolveDropSym(dropIdx, exportsObj);
          const tys = getTypeStat(tag, dropSym);
          tys.free_count += 1;
          tys.free_bytes += allocSz;
          tys.inuse_count -= 1;
          tys.inuse_bytes -= allocSz;
        }
      } finally {
        state.inHook = false;
      }
    },
    onBackingAlloc(allocSz, backingTag) {
      if (state.paused || state.inHook || (state.modes & 2) === 0) return;
      state.inHook = true;
      try {
        state.backingAllocCount += 1;
        state.backingAllocBytes += allocSz;
        state.backingInuseBytes += allocSz;
        const seq = state.backingSeq++;
        if ((seq % state.sampleRate) === 0) {
          const frames = captureStack(backingTag);
          let se = state.backingStacks.get(frames);
          if (!se) {
            se = { frames, count: 0, bytes: 0 };
            state.backingStacks.set(frames, se);
          }
          se.count += state.sampleRate;
          se.bytes += allocSz * state.sampleRate;
        }
      } finally {
        state.inHook = false;
      }
    },
    onBackingFree(allocSz) {
      if (state.paused || state.inHook || (state.modes & 2) === 0) return;
      state.backingFreeBytes += allocSz;
      state.backingInuseBytes -= allocSz;
    },
    onRc(tag, isInc, isAtomic, isImmortal) {
      if (state.paused || state.inHook || (state.modes & 4) === 0) return;
      state.inHook = true;
      try {
        const ts = getTagStat(tag);
        if (isImmortal) {
          ts.rc_immortal += 1;
          return;
        }
        if (isInc) {
          if (isAtomic) ts.rc_atomic_inc += 1;
          else ts.rc_inc += 1;
        } else {
          if (isAtomic) ts.rc_atomic_dec += 1;
          else ts.rc_dec += 1;
        }
        const seq = state.rcSeq++;
        if ((seq % state.sampleRate) === 0) {
          const frames = captureStack(null);
          const sk = tag + "\0" + frames;
          let se = state.rcStacks.get(sk);
          if (!se) {
            se = { tag, frames, count: 0 };
            state.rcStacks.set(sk, se);
          }
          se.count += state.sampleRate;
        }
      } finally {
        state.inHook = false;
      }
    },
    flush(memoryBytes) {
      if (state.flushed) return;
      state.flushed = true;
      stopCpuWindow();
      const fs = nodeFs || getBuiltin("node:fs");
      if (!fs) return;
      if (memoryBytes > 0) {
        state.reservedBytes = memoryBytes;
        if (memoryBytes > state.peakReservedBytes) state.peakReservedBytes = memoryBytes;
      }
      if (!state.paused) {
        const dt = nowMsFn() - state.wallStartMs;
        if (dt > 0) state.wallAccumMs += dt;
        if (state.cpuStart && isNode && typeof process.cpuUsage === "function") {
          const u = process.cpuUsage(state.cpuStart);
          const dc = u.user + u.system;
          if (dc > 0) state.cpuAccumUs += dc;
        }
        state.paused = true;
      }
      const wallUs = Math.max(0, Math.round(state.wallAccumMs * 1000));
      const cpuUs = (state.cpuStart && isNode && typeof process.cpuUsage === "function")
        ? Math.max(0, Math.round(state.cpuAccumUs))
        : wallUs;
      let peakRssKb = 0;
      if (isNode && typeof process.resourceUsage === "function") {
        peakRssKb = Math.max(0, Math.round(process.resourceUsage().maxRSS));
      } else if (isNode && typeof process.memoryUsage === "function") {
        peakRssKb = Math.max(0, Math.round(process.memoryUsage().rss / 1024));
      }

      const lines = [];
      lines.push("PIONPROF 1");
      lines.push(
        `META target=wasm32 modes=${state.modes} build_modes=${state.buildModes} ` +
        `cpu_stack_mode=full sample_rate=${state.sampleRate} hz=0 retained=${state.retained ? 1 : 0} ` +
        `wall_us=${wallUs} cpu_us=${cpuUs} peak_rss_kb=${peakRssKb} ` +
        `dropped_cpu=0 dropped_alloc=${state.droppedAlloc} dropped_rc=${state.droppedRc} ` +
        `retained_truncated=${state.retainedTruncated}`,
      );
      lines.push(
        `META reserved_bytes=${state.reservedBytes} peak_reserved_bytes=${state.peakReservedBytes} ` +
        `backing_alloc_bytes=${state.backingAllocBytes} backing_alloc_count=${state.backingAllocCount} ` +
        `backing_free_bytes=${state.backingFreeBytes} backing_inuse_bytes=${Math.max(0, state.backingInuseBytes)}`,
      );

      const tagIds = Array.from(state.tagStats.keys()).sort((a, b) => a - b);
      for (const tid of tagIds) {
        const t = state.tagStats.get(tid);
        lines.push(
          `TAG ${tid} ${t.alloc_count} ${t.alloc_bytes} ${t.free_count} ${t.free_bytes} ` +
          `${Math.max(0, t.inuse_count)} ${Math.max(0, t.inuse_bytes)} ` +
          `${t.rc_inc} ${t.rc_dec} ${t.rc_atomic_inc} ${t.rc_atomic_dec} ${t.rc_destroy} ${t.rc_immortal}`,
        );
      }
      for (const ty of state.typeStats.values()) {
        lines.push(
          `TYPE ${ty.tag} ${ty.dropSym} ${ty.alloc_count} ${ty.alloc_bytes} ` +
          `${ty.free_count} ${ty.free_bytes} ${Math.max(0, ty.inuse_count)} ${Math.max(0, ty.inuse_bytes)}`,
        );
      }
      for (const se of state.allocStacks.values()) {
        lines.push(`STACK alloc ${se.tag} ${se.count} ${se.bytes} ${se.frames}`);
      }
      for (const se of state.rcStacks.values()) {
        lines.push(`STACK rc ${se.tag} ${se.count} 0 ${se.frames}`);
      }
      for (const se of state.backingStacks.values()) {
        lines.push(`STACK backing 0 ${se.count} ${se.bytes} ${se.frames}`);
      }
      if (state.liveMap && state.liveMap.size > 0) {
        const inuseAgg = new Map();
        for (const item of state.liveMap.values()) {
          const k = item.tag + "\0" + item.frames;
          let agg = inuseAgg.get(k);
          if (!agg) {
            agg = { tag: item.tag, frames: item.frames, count: 0, bytes: 0 };
            inuseAgg.set(k, agg);
          }
          agg.count += 1;
          agg.bytes += item.bytes;
        }
        for (const agg of inuseAgg.values()) {
          lines.push(`STACK inuse ${agg.tag} ${agg.count} ${agg.bytes} ${agg.frames}`);
        }
      }

      const content = lines.join("\n") + "\n";
      writeFileAtomicExclusive(fs, state.outPath, content, "raw profile");
      if (state.cpuWinOut && state.cpuProfile) {
        writeFileAtomicExclusive(fs, state.cpuWinOut, JSON.stringify(state.cpuProfile), "cpu profile");
      }
    },
  };
}

export function createPionRuntime(options = {}) {
  let memory = options.memory || null;
  let exportsObj = options.exports || null;
  let cachedBuf = null;
  let dv = null;
  let u8 = null;

  let heapBase = 0;
  let heapPtr = 0;
  let heapEnd = 0;
  let slabCtl = 0;
  let hashSeed = 0n;
  let hashSeed2 = 0n;
  const rcDeferQueue = [];
  let jsDropDepth = 0;

  const stdoutChunks = [];
  const stderrChunks = [];
  const isNode = IS_NODE_ENV;
  const nodeFs = options.fs || null;
  let nodeCrypto = options.crypto || null;
  const nodeCp = options.child_process || null;
  const cliArgs = Array.isArray(options.args) ? options.args.map(String) : [];
  const prof = createWasmProfiler(options, isNode, nodeFs);

  const printFn = options.print || (isNode
    ? (s) => process.stdout.write(s)
    : (s) => { stdoutChunks.push(s); if (typeof console !== "undefined") console.log(s); });
  const printlnFn = options.println || (isNode
    ? (s) => process.stdout.write(s + "\n")
    : (s) => { stdoutChunks.push(s + "\n"); if (typeof console !== "undefined") console.log(s); });
  const eprintlnFn = options.eprintln || (isNode
    ? (s) => process.stderr.write(s + "\n")
    : (s) => { stderrChunks.push(s + "\n"); if (typeof console !== "undefined") console.error(s); });

  function memEndCapped() {
    return (memory.buffer.byteLength >= 0xFFFF0000 ? 0xFFFF0000 : memory.buffer.byteLength) >>> 0;
  }

  function syncViews() {
    if (cachedBuf !== memory.buffer) {
      cachedBuf = memory.buffer;
      dv = new DataView(cachedBuf);
      u8 = new Uint8Array(cachedBuf);
      heapEnd = cachedBuf.byteLength;
      if (slabCtl > 0 && dv.getUint32(slabCtl + 280, true) <= dv.getUint32(slabCtl + 36, true)) {
        dv.setUint32(slabCtl + 40, memEndCapped(), true);
      }
    }
  }

  function getHeapPtr() {
    return slabCtl > 0 ? dv.getUint32(slabCtl + 36, true) : heapPtr;
  }

  function setHeapPtr(v) {
    heapPtr = v >>> 0;
    if (slabCtl > 0) {
      dv.setUint32(slabCtl + 36, heapPtr, true);
    }
  }

  function relinkHuge(prev, node) {
    if (prev !== 0) dv.setUint32(prev + 8, node >>> 0, true);
    else dv.setUint32(slabCtl + 276, node >>> 0, true);
  }

  function findCarveHole() {
    let prev = 0, cur = dv.getUint32(slabCtl + 276, true);
    let bestPrev = 0, bestCur = 0, bestSz = 0xFFFFFFFF, cnt = 0;
    while (cur !== 0) {
      cnt++;
      const s = dv.getUint32(cur, true);
      if (s < bestSz) { bestPrev = prev; bestCur = cur; bestSz = s; }
      prev = cur;
      cur = dv.getUint32(cur + 8, true);
    }
    return (cnt < 2 && bestSz > 1048576) ? null : (bestCur !== 0 ? [bestPrev, bestCur, bestSz] : null);
  }

  function donateRange(ptr, end) {
    let p = ptr >>> 0;
    let rem = (end - p) >>> 0;
    while (rem >= 32) {
      let csz, slotOff;
      if (rem >= 196624) {
        csz = 196624;
        slotOff = slabCtl + 164;
      } else if (rem >= 528) {
        const t = (rem - 16) >>> 0;
        const msb = 31 - Math.clz32(t);
        const hi2 = (t >>> (msb - 1)) & 3;
        csz = ((hi2 << (msb - 1)) + 16) >>> 0;
        slotOff = slabCtl + 96 + ((((msb - 9) << 1) | (hi2 & 1)) << 2);
      } else {
        const msb = 31 - Math.clz32(rem);
        const hi2 = (rem >>> (msb - 1)) & 3;
        csz = (hi2 << (msb - 1)) >>> 0;
        slotOff = slabCtl + ((((msb - 5) << 1) | (hi2 & 1)) << 2);
      }
      dv.setUint32(p, csz, true);
      dv.setUint32(p + 4, FREE_MAGIC, true);
      dv.setUint32(p + 8, dv.getUint32(slotOff, true), true);
      dv.setUint32(slotOff, p, true);
      p = (p + csz) >>> 0;
      rem = (rem - csz) >>> 0;
    }
    if (rem >= 16) {
      dv.setUint32(p, rem, true);
      dv.setUint32(p + 4, FREE_MAGIC, true);
    }
  }

  function growForEnd(newHp) {
    const curEnd = memEndCapped();
    if (newHp > curEnd) {
      const minGrow = (((newHp - curEnd - 1) >>> 16) + 1) >>> 0;
      memory.grow(minGrow);
      syncViews();
      if (prof) prof.updateReserved(memory.buffer.byteLength);
    }
    return memEndCapped();
  }

  function shrinkTop(newTop, bp, ht) {
    let nt = newTop >>> 0;
    let curHt = ht >>> 0;
    while (true) {
      let cur = dv.getUint32(slabCtl + 276, true);
      if (cur !== 0) {
        let prev = 0;
        while (true) {
          const nxt = dv.getUint32(cur + 8, true);
          if (nxt === 0) break;
          prev = cur;
          cur = nxt;
        }
        if (((cur + dv.getUint32(cur, true)) >>> 0) === nt) {
          nt = cur;
          relinkHuge(prev, 0);
        }
      }
      if (curHt > bp) {
        const be = dv.getUint32(slabCtl + 40, true);
        if (nt > be) {
          dv.setUint32(slabCtl + 280, nt, true);
          return;
        }
        if (nt === be) {
          nt = bp;
          curHt = bp;
          continue;
        }
      }
      break;
    }
    setHeapPtr(nt);
    dv.setUint32(slabCtl + 40, memEndCapped(), true);
    dv.setUint32(slabCtl + 280, nt, true);
  }

  function bindExports(exp) {
    exportsObj = exp;
    if (exp.memory) memory = exp.memory;
    slabCtl = 0;
    syncViews();
    const hb = exp.__heap_base;
    const base = typeof hb === "number" ? hb : (hb && typeof hb.value === "number" ? hb.value : 0x220000);
    heapBase = (base + 15) & ~15;
    heapPtr = heapBase;
    heapEnd = memory.buffer.byteLength;
    const sc = exp.__pion_slab_ctl;
    slabCtl = typeof sc === "number" ? sc : (sc && typeof sc.value === "number" ? sc.value : 0);
    const ra = exp.__pion_wasm_rt_abi;
    const modAbi = typeof ra === "number" ? ra : (ra && typeof ra.value === "number" ? ra.value : 0);
    if ((slabCtl > 0 || ra !== undefined) && modAbi !== PION_WASM_RT_ABI) {
      throw new Error(
        `Pion Wasm runtime ABI mismatch: runtime expects v${PION_WASM_RT_ABI}, module exports v${modAbi}. ` +
        `Sync runtime/pion_wasm_rt*.mjs with the pionc version that built this .wasm.`
      );
    }
    if (prof) {
      const bm = exp.__pion_prof_build_modes;
      const modBm = typeof bm === "number" ? bm : (bm && typeof bm.value === "number" ? bm.value : 0);
      prof.setBuildModes(modBm);
    }
    if (isNode && typeof process !== "undefined" && process.env && process.env.PION_HASH_SEED !== undefined && process.env.PION_HASH_SEED !== "") {
      hashSeed = BigInt.asUintN(64, BigInt(process.env.PION_HASH_SEED));
      hashSeed2 = splitmix64(hashSeed ^ 0x9e3779b97f4a7c15n);
    } else if (typeof globalThis.crypto !== "undefined" && typeof globalThis.crypto.getRandomValues === "function") {
      const seedBuf = new BigUint64Array(2);
      globalThis.crypto.getRandomValues(seedBuf);
      hashSeed = seedBuf[0];
      hashSeed2 = seedBuf[1];
    } else {
      hashSeed = BigInt.asUintN(64, (BigInt(Date.now()) * 0x9e3779b97f4a7c15n) ^ 0xbf58476d1ce4e5b9n);
      hashSeed2 = splitmix64(hashSeed ^ 0x9e3779b97f4a7c15n);
    }
    if (slabCtl > 0) {
      u8.fill(0, slabCtl, slabCtl + 288);
      dv.setUint32(slabCtl + 36, heapPtr >>> 0, true);
      dv.setUint32(slabCtl + 40, memEndCapped(), true);
      dv.setUint32(slabCtl + 44, heapBase >>> 0, true);
      dv.setUint32(slabCtl + 280, heapBase >>> 0, true);
      dv.setBigUint64(slabCtl + 64, hashSeed, true);
      dv.setBigUint64(slabCtl + 72, hashSeed2, true);
    }
    rcDeferQueue.length = 0;
    jsDropDepth = 0;
    if (prof && memory) prof.updateReserved(memory.buffer.byteLength);
  }

  function smallClassIdx(need) {
    let i = 0;
    while (i < SMALL_CLASSES.length && SMALL_CLASSES[i] < need) i++;
    return i < SMALL_CLASSES.length ? i : -1;
  }

  // Raw allocation: stores 8-byte block header (size:u32 @ base, magic:u32 @ base+4) at ptr - 8.
  function rawAlloc(size, isManaged = false, backingTag = null) {
    if (!Number.isFinite(size) || size < 0 || size > 0x7FFFFFE8) {
      pionDie("allocation size exceeds wasm32 limit");
    }
    syncViews();
    const need = Math.ceil(size / 8) * 8 + 8;
    const commit = (base, sz) => {
      dv.setUint32(base, sz >>> 0, true);
      dv.setUint32(base + 4, ALLOC_MAGIC, true);
      if (prof && !isManaged) prof.onBackingAlloc(sz, backingTag);
      return base + 8;
    };
    if (slabCtl === 0) {
      const asz = ((need + 15) & ~15) >>> 0;
      if (heapPtr >= 0xFFFF0000 || asz > ((0xFFFF0000 - heapPtr) >>> 0)) pionDie("wasm32 out of memory");
      const base = heapPtr;
      growForEnd((base + asz) >>> 0);
      heapPtr = (base + asz) >>> 0;
      return commit(base, asz);
    }
    const growCommit = (base, asz, mode) => {
      if (base >= 0xFFFF0000 || asz > ((0xFFFF0000 - base) >>> 0)) pionDie("wasm32 out of memory");
      const newHp = (base + asz) >>> 0;
      const mEnd = growForEnd(newHp);
      if (mode === 0) {
        setHeapPtr(newHp);
        dv.setUint32(slabCtl + 40, mEnd, true);
      } else if (mode === 2) {
        dv.setUint32(slabCtl + 40, base >>> 0, true);
      }
      dv.setUint32(slabCtl + 280, newHp, true);
      return commit(base, asz);
    };
    if (need <= 512) {
      const cls = smallClassIdx(need);
      const allocSz = SMALL_CLASSES[cls];
      const slotOff = slabCtl + (cls << 2);
      const head = dv.getUint32(slotOff, true);
      if (head !== 0) {
        dv.setUint32(slotOff, dv.getUint32(head + 8, true), true);
        return commit(head, allocSz);
      }
      const bp = dv.getUint32(slabCtl + 36, true);
      const be = dv.getUint32(slabCtl + 40, true);
      if (((be - bp) >>> 0) >= allocSz) {
        setHeapPtr(bp + allocSz);
        return commit(bp, allocSz);
      }
      let ht = dv.getUint32(slabCtl + 280, true);
      if (ht > bp) {
        donateRange(bp, be);
      } else {
        ht = bp;
        dv.setUint32(slabCtl + 280, ht, true);
        const mEnd = memEndCapped();
        if (mEnd >= bp && ((mEnd - bp) >>> 0) >= allocSz) return growCommit(bp, allocSz, 0);
      }
      const hole = findCarveHole();
      if (hole !== null) {
        const [bPrev, h, hSz] = hole;
        const hNext = dv.getUint32(h + 8, true);
        const rem = (hSz - 65536) >>> 0;
        if (rem >= 200704) {
          const h2 = (h + 65536) >>> 0;
          dv.setUint32(h2, rem, true);
          dv.setUint32(h2 + 4, FREE_MAGIC, true);
          dv.setUint32(h2 + 8, hNext, true);
          relinkHuge(bPrev, h2);
          dv.setUint32(slabCtl + 40, h2, true);
        } else {
          relinkHuge(bPrev, hNext);
          dv.setUint32(slabCtl + 40, (h + hSz) >>> 0, true);
        }
        setHeapPtr(h + allocSz);
        return commit(h, allocSz);
      }
      return growCommit(ht, allocSz, 0);
    }
    if (need <= 196624) {
      const target = need - 16;
      let p = 512;
      while (p < target && p < 0x80000000) p *= 2;
      const tq = (p >>> 1) + (p >>> 2);
      const clsPay = target <= tq ? tq : p;
      const allocSz = (clsPay + 16) >>> 0;
      const msb = 31 - Math.clz32(clsPay);
      const slotOff = slabCtl + 96 + ((((msb - 9) << 1) | ((clsPay >>> (msb - 1)) & 1)) << 2);
      const cur = dv.getUint32(slotOff, true);
      if (cur !== 0) {
        dv.setUint32(slotOff, dv.getUint32(cur + 8, true), true);
        return commit(cur, allocSz);
      }
      const bp = dv.getUint32(slabCtl + 36, true);
      const be = dv.getUint32(slabCtl + 40, true);
      const ht = dv.getUint32(slabCtl + 280, true);
      if (ht > bp && ((be - bp) >>> 0) >= allocSz) {
        setHeapPtr(bp + allocSz);
        return commit(bp, allocSz);
      }
      const hole = findCarveHole();
      if (hole !== null) {
        const [bPrev, h, hSz] = hole;
        const hNext = dv.getUint32(h + 8, true);
        const carveSz = ((allocSz + 4095) & ~4095) >>> 0;
        const rem = (hSz - carveSz) >>> 0;
        if (rem >= 200704) {
          const h2 = (h + carveSz) >>> 0;
          dv.setUint32(h2, rem, true);
          dv.setUint32(h2 + 4, FREE_MAGIC, true);
          dv.setUint32(h2 + 8, hNext, true);
          relinkHuge(bPrev, h2);
          donateRange((h + allocSz) >>> 0, h2);
        } else {
          relinkHuge(bPrev, hNext);
          const tailB = (h + allocSz) >>> 0;
          const tailE = (h + hSz) >>> 0;
          if (ht <= bp) {
            dv.setUint32(slabCtl + 280, bp, true);
            setHeapPtr(tailB);
            dv.setUint32(slabCtl + 40, tailE, true);
          } else if (((tailE - tailB) >>> 0) > ((be - bp) >>> 0)) {
            setHeapPtr(tailB);
            dv.setUint32(slabCtl + 40, tailE, true);
            donateRange(bp, be);
          } else {
            donateRange(tailB, tailE);
          }
        }
        return commit(h, allocSz);
      }
      return ht <= bp ? growCommit(bp, allocSz, 0) : growCommit(ht, allocSz, 1);
    }
    const allocSz = ((need + 4095) & ~4095) >>> 0;
    let prev = 0, cur = dv.getUint32(slabCtl + 276, true);
    let bestPrev = 0, bestCur = 0, bestSz = 0xFFFFFFFF;
    while (cur !== 0) {
      const blkSz = dv.getUint32(cur, true);
      if (blkSz >= allocSz && blkSz < bestSz) {
        bestPrev = prev; bestCur = cur; bestSz = blkSz;
        if (blkSz === allocSz) break;
      }
      prev = cur;
      cur = dv.getUint32(cur + 8, true);
    }
    if (bestCur !== 0) {
      const rem = (bestSz - allocSz) >>> 0;
      if (rem >= 200704) {
        dv.setUint32(bestCur, rem, true);
        return commit((bestCur + rem) >>> 0, allocSz);
      }
      relinkHuge(bestPrev, dv.getUint32(bestCur + 8, true));
      return commit(bestCur, bestSz);
    }
    const bp = dv.getUint32(slabCtl + 36, true);
    const ht = dv.getUint32(slabCtl + 280, true);
    if (ht <= bp) {
      let hp = bp;
      if (dv.getUint32(slabCtl + 276, true) === 0 && bp < 0xFFFF0000) {
        const capRem = (0xFFFF0000 - bp) >>> 0;
        if (capRem >= allocSz && ((capRem - allocSz) >>> 0) >= 65536) {
          const hpTry = (bp + 65536) >>> 0;
          const newHpTry = (hpTry + allocSz) >>> 0;
          const curEnd = memEndCapped();
          if (newHpTry <= curEnd) {
            hp = hpTry;
          } else {
            try {
              memory.grow((((newHpTry - curEnd - 1) >>> 16) + 1) >>> 0);
              syncViews();
              if (prof) prof.updateReserved(memory.buffer.byteLength);
              hp = hpTry;
            } catch (_) {
              // Tight memory.max: fall back to 0 cushion before OOM
            }
          }
        }
      }
      return growCommit(hp, allocSz, 2);
    }
    return growCommit(ht, allocSz, 1);
  }

  function rawAllocZero(size, isManaged = false, backingTag = null) {
    const p = rawAlloc(size, isManaged, backingTag);
    u8.fill(0, p, p + size);
    return p;
  }

  function rawFree(ptr, isManaged = false) {
    if (!ptr) return;
    syncViews();
    const bp = getHeapPtr();
    const ht = slabCtl > 0 ? dv.getUint32(slabCtl + 280, true) : bp;
    const effTop = ht > bp ? ht : bp;
    const base = (ptr - 8) >>> 0;
    if (base < heapBase || base + 8 > effTop || (base & 7) !== 0) return;
    if (dv.getUint32(base + 4, true) !== ALLOC_MAGIC) return;
    const allocSz = dv.getUint32(base, true);
    if (allocSz < 16 || base + allocSz > effTop) return;
    dv.setUint32(base + 4, FREE_MAGIC, true);
    if (prof && !isManaged) prof.onBackingFree(allocSz);
    if (slabCtl === 0) {
      if (((base + allocSz) >>> 0) === effTop) heapPtr = base;
      return;
    }
    if (allocSz >= 200704 && (allocSz & 4095) === 0) {
      let mBase = base >>> 0, mSz = allocSz >>> 0, pprev = 0, prev = 0;
      let cur = dv.getUint32(slabCtl + 276, true);
      while (cur !== 0 && cur < mBase) { pprev = prev; prev = cur; cur = dv.getUint32(cur + 8, true); }
      let mergedPrev = false;
      if (prev !== 0) {
        const prevSz = dv.getUint32(prev, true);
        if (((prev + prevSz) >>> 0) === mBase) { mBase = prev; mSz = (prevSz + mSz) >>> 0; mergedPrev = true; }
      }
      if (cur !== 0 && ((mBase + mSz) >>> 0) === cur) {
        mSz = (mSz + dv.getUint32(cur, true)) >>> 0;
        cur = dv.getUint32(cur + 8, true);
      }
      if (((mBase + mSz) >>> 0) === effTop) {
        relinkHuge(mergedPrev ? pprev : prev, cur);
        shrinkTop(mBase, bp, ht);
        return;
      }
      dv.setUint32(mBase, mSz, true);
      dv.setUint32(mBase + 8, cur, true);
      if (!mergedPrev) relinkHuge(prev, mBase);
      return;
    }
    if (((base + allocSz) >>> 0) === effTop) {
      shrinkTop(base, bp, ht);
      return;
    }
    if (ht > bp && ((base + allocSz) >>> 0) === bp) {
      setHeapPtr(base);
      return;
    }
    const cls = SMALL_CLASS_IDX.get(allocSz);
    if (cls !== undefined) {
      const slotOff = slabCtl + (cls << 2);
      dv.setUint32(base + 8, dv.getUint32(slotOff, true), true);
      dv.setUint32(slotOff, base >>> 0, true);
    } else if (allocSz >= 528) {
      const clsPay = (allocSz - 16) >>> 0;
      const msb = 31 - Math.clz32(clsPay);
      const slotOff = slabCtl + 96 + ((((msb - 9) << 1) | ((clsPay >>> (msb - 1)) & 1)) << 2);
      dv.setUint32(base + 8, dv.getUint32(slotOff, true), true);
      dv.setUint32(slotOff, base >>> 0, true);
    }
  }

  function pNum(v) {
    return typeof v === "bigint" ? Number(v) : (v | 0);
  }

  function pBig(n) {
    return BigInt(n >>> 0);
  }

  // --- Object allocation & RC ---
  function pion_cur_tid() {
    return 1n;
  }

  function pion_alloc(payloadSize, typeTag, dropFn) {
    const sz = payloadSize >>> 0;
    const hdr = rawAllocZero(HEADER_SIZE + sz, true);
    const tag = typeTag & 0xffff;
    const df = BigInt(dropFn || 0n);
    dv.setUint32(hdr + 0, 1, true);          // owner_tid = 1
    dv.setUint32(hdr + 4, 1, true);          // local_rc = 1
    dv.setUint32(hdr + 8, 0, true);          // shared_rc = 0
    dv.setUint16(hdr + 12, tag, true);
    dv.setUint16(hdr + 14, 0, true);         // flags = 0
    dv.setBigInt64(hdr + 16, df, true);
    if (prof) prof.onManagedAlloc(hdr, dv.getUint32(hdr - 8, true), tag, Number(df), exportsObj);
    return pBig(hdr + HEADER_SIZE);
  }

  function pion_alloc_uninit(payloadSize, typeTag, dropFn) {
    const sz = payloadSize >>> 0;
    const hdr = rawAlloc(HEADER_SIZE + sz, true);
    const tag = typeTag & 0xffff;
    const df = BigInt(dropFn || 0n);
    dv.setUint32(hdr + 0, 1, true);
    dv.setUint32(hdr + 4, 1, true);
    dv.setUint32(hdr + 8, 0, true);
    dv.setUint16(hdr + 12, tag, true);
    dv.setUint16(hdr + 14, 0, true);
    dv.setBigInt64(hdr + 16, df, true);
    if (prof) prof.onManagedAlloc(hdr, dv.getUint32(hdr - 8, true), tag, Number(df), exportsObj);
    return pBig(hdr + HEADER_SIZE);
  }

  function pion_rc_inc(obj) {
    const p = pNum(obj);
    if (p === 0) return;
    syncViews();
    const hdr = p - HEADER_SIZE;
    const flags = dv.getUint16(hdr + 14, true);
    if ((flags & FLAG_IMMORTAL) !== 0) {
      if (prof) prof.onRc(dv.getUint16(hdr + 12, true), true, false, true);
      return;
    }
    const tid = dv.getUint32(hdr + 0, true);
    if (prof) prof.onRc(dv.getUint16(hdr + 12, true), true, tid === 0, false);
    if (tid === 0) {
      dv.setUint32(hdr + 8, (dv.getUint32(hdr + 8, true) + 1) >>> 0, true);
    } else {
      dv.setUint32(hdr + 4, (dv.getUint32(hdr + 4, true) + 1) >>> 0, true);
    }
  }

  function getDropDepth() {
    return slabCtl > 0 ? dv.getUint32(slabCtl + 80, true) : jsDropDepth;
  }

  function setDropDepth(d) {
    jsDropDepth = d >>> 0;
    if (slabCtl > 0) dv.setUint32(slabCtl + 80, jsDropDepth, true);
  }

  function pion_rc_dec_slow_one(obj) {
    const p = pNum(obj);
    if (p === 0) return;
    syncViews();
    const hdr = p - HEADER_SIZE;
    const dropIdx = Number(dv.getBigInt64(hdr + 16, true));
    const origDropIdx = dropIdx;
    const tag = dv.getUint16(hdr + 12, true);
    const allocSz = prof ? dv.getUint32(hdr - 8, true) : 0;
    if (dropIdx !== 0) {
      dv.setBigInt64(hdr + 16, 0n, true);
      if ((dropIdx & 0x80000000) !== 0) {
        let m = (~dropIdx) >>> 0; // tagged slot masks are stored as `-1 - mask`
        for (let b = 0; m !== 0; b++, m >>>= 1) {
          if (m & 1) {
            const ev = dv.getBigInt64(p + b * 8, true);
            if (ev !== 0n) {
              pion_rc_dec(ev);
              syncViews();
            }
          }
        }
      } else if (exportsObj && exportsObj.__indirect_function_table) {
        const fn = exportsObj.__indirect_function_table.get(dropIdx);
        if (fn) fn(pBig(p));
        syncViews();
      }
    }
    if (tag === TAG_ARRAY) {
      const len = Number(dv.getBigInt64(p + 0, true));
      const elemIsObj = dv.getInt32(p + 16, true);
      const stride = dv.getInt32(p + 20, true);
      const dataPtr = Number(dv.getBigInt64(p + 24, true));
      arrRcAll(dataPtr, len, elemIsObj, stride, false);
      if (dataPtr) rawFree(dataPtr);
    } else if (tag === TAG_MAP) {
      if (slabCtl > 0) dv.setUint32(slabCtl + 48, 0, true);
      const cap = Number(dv.getBigInt64(p + 8, true));
      const valIsObj = dv.getInt32(p + 16, true);
      const keyIsInt = dv.getInt32(p + 20, true);
      const entries = Number(dv.getBigInt64(p + 24, true));
      if (entries) {
        for (let i = 0; i < cap; i++) {
          const e = entries + i * 32;
          if (u8[e + 24] === 1) {
            if (!keyIsInt) {
              const k = dv.getBigInt64(e + 0, true);
              if (k !== 0n) pion_rc_dec(k);
              syncViews();
            }
            if (valIsObj) {
              const v = dv.getBigInt64(e + 16, true);
              if (v !== 0n) pion_rc_dec(v);
              syncViews();
            }
          }
        }
        rawFree(entries);
      }
    } else if (tag === TAG_BYTES || tag === TAG_STRBUF) {
      const dataPtr = Number(dv.getBigInt64(p + 16, true));
      if (dataPtr) rawFree(dataPtr);
    } else if (tag === TAG_MUTEX) {
      const valIsObj = dv.getInt32(p + 8, true);
      if (valIsObj) {
        const v = dv.getBigInt64(p + 0, true);
        if (v !== 0n) pion_rc_dec(v);
      }
    } else if (tag === TAG_CHANNEL) {
      const bufPtr = dv.getUint32(p + 16, true);
      if (bufPtr !== 0) {
        const elemIsObj = dv.getInt32(p + 12, true);
        if (elemIsObj) {
          const len = dv.getUint32(p + 0, true);
          const bufCap = dv.getUint32(p + 4, true);
          const head = dv.getUint32(p + 8, true);
          if (bufCap > 0) {
            const mask = bufCap - 1;
            for (let i = 0; i < len; i++) {
              syncViews();
              const v = dv.getBigInt64(bufPtr + (((head + i) & mask) << 3), true);
              if (v !== 0n) pion_rc_dec(v);
            }
          }
        }
        syncViews();
        dv.setUint32(p + 16, 0, true);
        rawFree(bufPtr);
      }
    }
    if (prof) prof.onManagedRetire(hdr, allocSz, tag, origDropIdx, exportsObj);
    rawFree(hdr, true);
  }

  function pion_rc_dec_drain() {
    const prev = getDropDepth();
    setDropDepth(prev + 1);
    try {
      while (rcDeferQueue.length > 0) {
        if (slabCtl > 0) dv.setUint32(slabCtl + 84, 0, true);
        const next = rcDeferQueue.pop();
        pion_rc_dec_slow_one(next);
        syncViews();
      }
      if (slabCtl > 0) dv.setUint32(slabCtl + 84, 0, true);
    } finally {
      syncViews();
      setDropDepth(prev);
    }
  }

  function pion_rc_dec_slow(obj) {
    syncViews();
    const p = pNum(obj);
    if (p === 0) {
      if (rcDeferQueue.length > 0) pion_rc_dec_drain();
      return;
    }
    const curDepth = getDropDepth();
    if (curDepth >= 64) {
      rcDeferQueue.push(obj);
      if (slabCtl > 0) dv.setUint32(slabCtl + 84, 1, true);
      return;
    }
    setDropDepth(curDepth + 1);
    try {
      pion_rc_dec_slow_one(obj);
    } finally {
      syncViews();
      setDropDepth(curDepth);
    }
    if (curDepth === 0 && rcDeferQueue.length > 0) {
      pion_rc_dec_drain();
    }
  }

  function pion_rc_dec(obj) {
    const p = pNum(obj);
    if (p === 0) return;
    syncViews();
    const hdr = p - HEADER_SIZE;
    const flags = dv.getUint16(hdr + 14, true);
    if ((flags & FLAG_IMMORTAL) !== 0) {
      if (prof) prof.onRc(dv.getUint16(hdr + 12, true), false, false, true);
      return;
    }
    const tid = dv.getUint32(hdr + 0, true);
    if (prof) prof.onRc(dv.getUint16(hdr + 12, true), false, tid === 0, false);
    let rc;
    if (tid === 0) {
      rc = (dv.getUint32(hdr + 8, true) - 1) >>> 0;
      dv.setUint32(hdr + 8, rc, true);
    } else {
      rc = (dv.getUint32(hdr + 4, true) - 1) >>> 0;
      dv.setUint32(hdr + 4, rc, true);
    }
    if (rc !== 0) return;
    imports.pion_rt.pion_rc_dec_slow(obj);
  }

  function pion_rc_freeze(obj) {
    const p = pNum(obj);
    if (p === 0) return;
    syncViews();
    const hdr = p - HEADER_SIZE;
    const flags = dv.getUint16(hdr + 14, true);
    if ((flags & (FLAG_IMMORTAL | FLAG_FROZEN)) !== 0) return;
    const lrc = dv.getUint32(hdr + 4, true);
    const src = dv.getUint32(hdr + 8, true);
    dv.setUint32(hdr + 0, 0, true);
    dv.setUint32(hdr + 4, 0, true);
    dv.setUint32(hdr + 8, (lrc + src) >>> 0, true);
    dv.setUint16(hdr + 14, flags | FLAG_FROZEN, true);
  }

  function pion_rc_immortalize(obj) {
    const p = pNum(obj);
    if (p === 0) return;
    syncViews();
    const hdr = p - HEADER_SIZE;
    const flags = dv.getUint16(hdr + 14, true);
    dv.setUint16(hdr + 14, flags | FLAG_IMMORTAL, true);
  }

  // --- Helpers for reading/writing Pion strings & C strings ---
  function readCStr(ptr) {
    const p = pNum(ptr);
    if (p === 0) return "";
    syncViews();
    let end = p;
    while (u8[end] !== 0) end++;
    return textDecoder.decode(u8.subarray(p, end));
  }

  function readPionStr(ptr) {
    const p = pNum(ptr);
    if (p === 0) return "";
    syncViews();
    const len = Number(dv.getBigInt64(p + 0, true));
    return textDecoder.decode(u8.subarray(p + 8, p + 8 + len));
  }

  function makePionStrFromBytes(bytes) {
    const len = bytes.length;
    const obj = pion_alloc_uninit(8 + len + 1, TAG_STRING, 0n);
    const p = pNum(obj);
    syncViews();
    dv.setBigInt64(p + 0, BigInt(len), true);
    u8.set(bytes, p + 8);
    u8[p + 8 + len] = 0;
    return obj;
  }

  function makePionStr(jsStr) {
    return makePionStrFromBytes(textEncoder.encode(jsStr));
  }

  function pion_panic(msgPtr, filePtr, line) {
    const msg = readCStr(msgPtr);
    const file = readCStr(filePtr);
    const err = `pion panic at ${file}:${line}: ${msg}`;
    eprintlnFn(err);
    throw new Error(err);
  }

  function pion_panic_oob(idx, len) {
    const err = `pion panic: index out of bounds: idx=${idx}, len=${len}`;
    eprintlnFn(err);
    throw new Error(err);
  }

  function pion_debug_assert(cond, msgStr, filePtr, line) {
    if ((cond | 0) === 0) {
      const msg = readPionStr(msgStr);
      const file = readCStr(filePtr);
      const err = `pion debug_assert failed at ${file}:${line}: ${msg}`;
      eprintlnFn(err);
      throw new Error(err);
    }
  }

  // --- Math ---
  const pion_math_sqrt = (x) => Math.sqrt(x);
  const pion_math_abs = (x) => Math.abs(x);
  const pion_math_floor = (x) => Math.floor(x);
  const pion_math_ceil = (x) => Math.ceil(x);
  const pion_math_sin = (x) => Math.sin(x);
  const pion_math_cos = (x) => Math.cos(x);
  const pion_math_pow = (x, y) => c99Pow(x, y);

  // --- String ---
  function pion_str_from_cstr(cstrPtr, len) {
    const src = pNum(cstrPtr);
    const n = src === 0 ? 0 : Math.max(0, Number(len)); // as the pure-Wasm version
    if (n > 0x7FFFFFEF) pionDie("container length exceeds maximum");
    const obj = pion_alloc_uninit(8 + n + 1, TAG_STRING, 0n);
    const dst = pNum(obj);
    syncViews();
    dv.setBigInt64(dst, BigInt(n), true);
    if (n > 0) u8.copyWithin(dst + 8, src, src + n);
    u8[dst + 8 + n] = 0;
    return obj;
  }

  function pion_str_len(s) {
    const p = pNum(s);
    if (p === 0) return 0n;
    syncViews();
    return dv.getBigInt64(p, true);
  }

  function pion_str_byte_at(s, idx) {
    const p = pNum(s);
    syncViews();
    const len = dv.getBigInt64(p, true);
    if (idx < 0n || idx >= len) pion_panic_oob(idx, len);
    return u8[p + 8 + Number(idx)];
  }

  function pion_str_concat(a, b) {
    const pa = pNum(a), pb = pNum(b);
    syncViews();
    const la = pa ? Number(dv.getBigInt64(pa, true)) : 0;
    const lb = pb ? Number(dv.getBigInt64(pb, true)) : 0;
    const total = la + lb;
    const obj = pion_alloc_uninit(8 + total + 1, TAG_STRING, 0n);
    const dst = pNum(obj);
    syncViews();
    dv.setBigInt64(dst, BigInt(total), true);
    if (la > 0) u8.copyWithin(dst + 8, pa + 8, pa + 8 + la);
    if (lb > 0) u8.copyWithin(dst + 8 + la, pb + 8, pb + 8 + lb);
    u8[dst + 8 + total] = 0;
    return obj;
  }

  function pion_str_concat_n(n, partsPtr) {
    const count = Number(n);
    const pp = pNum(partsPtr);
    syncViews();
    let total = 0;
    const ptrs = new Array(count);
    const lens = new Array(count);
    for (let i = 0; i < count; i++) {
      const sp = Number(dv.getBigInt64(pp + i * 8, true));
      ptrs[i] = sp;
      const l = sp ? Number(dv.getBigInt64(sp, true)) : 0;
      lens[i] = l;
      total += l;
    }
    const obj = pion_alloc_uninit(8 + total + 1, TAG_STRING, 0n);
    const dst = pNum(obj);
    syncViews();
    dv.setBigInt64(dst, BigInt(total), true);
    let off = 0;
    for (let i = 0; i < count; i++) {
      const l = lens[i];
      if (l > 0) {
        u8.copyWithin(dst + 8 + off, ptrs[i] + 8, ptrs[i] + 8 + l);
        off += l;
      }
    }
    u8[dst + 8 + total] = 0;
    return obj;
  }

  function pion_str_eq(a, b) {
    const pa = pNum(a), pb = pNum(b);
    if (pa === pb) return 1;
    if (!pa || !pb) return 0;
    syncViews();
    const la = Number(dv.getBigInt64(pa, true));
    const lb = Number(dv.getBigInt64(pb, true));
    if (la !== lb) return 0;
    for (let i = 0; i < la; i++) {
      if (u8[pa + 8 + i] !== u8[pb + 8 + i]) return 0;
    }
    return 1;
  }

  function pion_str_cmp(a, b) {
    const pa = pNum(a), pb = pNum(b);
    if (pa === pb) return 0;
    syncViews();
    const la = pa ? Number(dv.getBigInt64(pa, true)) : 0;
    const lb = pb ? Number(dv.getBigInt64(pb, true)) : 0;
    const m = Math.min(la, lb);
    for (let i = 0; i < m; i++) {
      const ca = u8[pa + 8 + i], cb = u8[pb + 8 + i];
      if (ca !== cb) return ca < cb ? -1 : 1;
    }
    return la < lb ? -1 : (la > lb ? 1 : 0);
  }

  function pion_str_slice(s, start, end) {
    const ps = pNum(s);
    syncViews();
    const len = Number(dv.getBigInt64(ps, true));
    let a = Number(start), b = Number(end);
    if (a < 0) a = 0;
    if (b > len) b = len;
    if (b < a) b = a;
    const n = b - a;
    const obj = pion_alloc_uninit(8 + n + 1, TAG_STRING, 0n);
    const dst = pNum(obj);
    syncViews();
    dv.setBigInt64(dst, BigInt(n), true);
    if (n > 0) u8.copyWithin(dst + 8, ps + 8 + a, ps + 8 + b);
    u8[dst + 8 + n] = 0;
    return obj;
  }

  function pion_int_to_str(v) {
    return makePionStr(BigInt(v).toString(10));
  }

  function pion_uint64_to_str(v) {
    return makePionStr(BigInt.asUintN(64, BigInt(v)).toString(10));
  }

  const PION_DEC_DOUBLE_RE = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;

  function fmtDoubleShort(v) {
    if (Number.isNaN(v)) return "nan";
    if (!Number.isFinite(v)) return v < 0 ? "-inf" : "inf";
    if (v === 0) return Object.is(v, -0) ? "-0" : "0";
    const neg = v < 0;
    const av = neg ? -v : v;
    let s = av.toString();
    if (av < 1e-5 || av >= 1e16) {
      if (!s.includes("e")) {
        if (av >= 1e16) {
          const exp = s.length - 1;
          let end = s.length;
          while (end > 1 && s.charCodeAt(end - 1) === 48) end--;
          s = (end === 1 ? s[0] : s[0] + "." + s.slice(1, end)) + "e+" + exp;
        } else {
          let k = 2;
          while (s.charCodeAt(k) === 48) k++;
          const rest = s.slice(k);
          s = (rest.length === 1 ? rest : rest[0] + "." + rest.slice(1)) + "e-" + (k - 1);
        }
      }
    }
    return neg ? "-" + s : s;
  }

  function pion_double_to_str(v) {
    return makePionStr(fmtDoubleShort(v));
  }

  function pion_float_to_str(v) {
    return makePionStr(formatG(Math.fround(v), 7));
  }

  function pion_str_to_int(s, okOut) {
    const ps = pNum(s);
    const okP = pNum(okOut);
    syncViews();
    const len = ps ? Number(dv.getBigInt64(ps, true)) : 0;
    if (len > 0) {
      const base = ps + 8;
      const c0 = u8[base];
      const i0 = (c0 === 43 || c0 === 45) ? 1 : 0;
      if (i0 < len) {
        let valid = true;
        for (let k = i0; k < len; k++) {
          const b = u8[base + k];
          if (b < 48 || b > 57) { valid = false; break; }
        }
        if (valid) {
          let txt = c0 === 45 ? "-" : "";
          for (let k = i0; k < len; k++) txt += String.fromCharCode(u8[base + k]);
          const v = BigInt(txt);
          if (v >= -9223372036854775808n && v <= 9223372036854775807n) {
            if (okP) dv.setInt32(okP, 1, true);
            return v;
          }
        }
      }
    }
    if (okP) dv.setInt32(okP, 0, true);
    return 0n;
  }

  function parseDoubleText(txt, okP) {
    if (!PION_DEC_DOUBLE_RE.test(txt)) {
      if (okP) dv.setInt32(okP, 0, true);
      return 0.0;
    }
    const v = Number(txt);
    if (Number.isNaN(v)) {
      if (okP) dv.setInt32(okP, 0, true);
      return 0.0;
    }
    if (okP) dv.setInt32(okP, 1, true);
    return v;
  }

  function pion_str_to_double(s, okOut) {
    const txt = readPionStr(s);
    const okP = pNum(okOut);
    syncViews();
    return parseDoubleText(txt, okP);
  }

  function pion_str_slice_to_double(s, start, end, okOut) {
    const ps = pNum(s);
    const okP = pNum(okOut);
    syncViews();
    const len = ps ? Number(dv.getBigInt64(ps, true)) : 0;
    const a = Number(start), b = Number(end);
    if (!ps || a < 0 || b < a || b > len) {
      if (okP) dv.setInt32(okP, 0, true);
      return 0.0;
    }
    const txt = textDecoder.decode(u8.subarray(ps + 8 + a, ps + 8 + b));
    return parseDoubleText(txt, okP);
  }

  function pion_str_starts_with(s, prefix) {
    const ps = pNum(s), pp = pNum(prefix);
    syncViews();
    const ls = Number(dv.getBigInt64(ps, true));
    const lp = Number(dv.getBigInt64(pp, true));
    if (lp > ls) return 0;
    for (let i = 0; i < lp; i++) {
      if (u8[ps + 8 + i] !== u8[pp + 8 + i]) return 0;
    }
    return 1;
  }

  function pion_str_ends_with(s, suffix) {
    const ps = pNum(s), pp = pNum(suffix);
    syncViews();
    const ls = Number(dv.getBigInt64(ps, true));
    const lp = Number(dv.getBigInt64(pp, true));
    if (lp > ls) return 0;
    const off = ls - lp;
    for (let i = 0; i < lp; i++) {
      if (u8[ps + 8 + off + i] !== u8[pp + 8 + i]) return 0;
    }
    return 1;
  }

  function pion_str_index_of(s, needle) {
    const ps = pNum(s), pn = pNum(needle);
    syncViews();
    const ls = Number(dv.getBigInt64(ps, true));
    const ln = Number(dv.getBigInt64(pn, true));
    if (ln === 0) return 0n;
    if (ln > ls) return -1n;
    const limit = ls - ln;
    outer: for (let i = 0; i <= limit; i++) {
      for (let j = 0; j < ln; j++) {
        if (u8[ps + 8 + i + j] !== u8[pn + 8 + j]) continue outer;
      }
      return BigInt(i);
    }
    return -1n;
  }

  function pion_str_contains(s, needle) {
    return pion_str_index_of(s, needle) >= 0n ? 1 : 0;
  }

  function pion_str_trim(s) {
    const ps = pNum(s);
    syncViews();
    const len = Number(dv.getBigInt64(ps, true));
    let a = 0, b = len;
    const isWs = (c) => c === 32 || c === 9 || c === 10 || c === 13;
    while (a < b && isWs(u8[ps + 8 + a])) a++;
    while (b > a && isWs(u8[ps + 8 + b - 1])) b--;
    return pion_str_slice(s, BigInt(a), BigInt(b));
  }

  // `split("")`: one part per UTF-8 scalar; a byte that does not start a
  // well-formed scalar (truncated, bad continuation, overlong, surrogate,
  // > U+10FFFF) is a 1-byte part, byte-for-byte like Native/pure-Wasm.
  function splitScalars(s) {
    const ps = pNum(s);
    syncViews();
    const len = ps ? Number(dv.getBigInt64(ps, true)) : 0;
    const cuts = [];
    for (let i = 0, n; i < len; i += n) {
      const q = ps + 8 + i, c = u8[q];
      n = 1;
      if (((c - 0xC2) >>> 0) < 0x33) {
        const w = 2 + (c >= 0xE0) + (c >= 0xF0);
        let k = 1, cp = c & (0x7F >> w);
        for (; k < w && k < len - i && (u8[q + k] & 0xC0) === 0x80; k++) cp = (cp << 6) | (u8[q + k] & 0x3F);
        if (k === w && cp >>> (5 * w - 4) !== 0 && ((cp - 0xD800) >>> 0) >= 0x800 && cp <= 0x10FFFF) n = w;
      }
      cuts.push(i, i + n);
    }
    const arr = pion_arr_new(BigInt(cuts.length >> 1), 1);
    for (let j = 0; j < cuts.length; j += 2) pion_arr_push_owned(arr, pion_str_slice(s, BigInt(cuts[j]), BigInt(cuts[j + 1])));
    return arr;
  }

  function pion_str_split(s, sep) {
    const psep = pNum(sep);
    syncViews();
    if (!psep || dv.getBigInt64(psep, true) === 0n) return splitScalars(s);
    const str = readPionStr(s);
    const sp = readPionStr(sep);
    const parts = str.split(sp);
    const arr = pion_arr_new(BigInt(parts.length), 1);
    for (let i = 0; i < parts.length; i++) {
      const partObj = makePionStr(parts[i]);
      pion_arr_push_owned(arr, partObj);
    }
    return arr;
  }

  function pion_str_replace(s, from, to) {
    const str = readPionStr(s);
    const f = readPionStr(from);
    const t = readPionStr(to);
    if (f.length === 0) return makePionStr(str);
    return makePionStr(str.split(f).join(t));
  }

  function pion_str_to_bytes(s) {
    const ps = pNum(s);
    syncViews();
    const len = Number(dv.getBigInt64(ps, true));
    const b = pion_bytes_new(BigInt(len));
    const pb = pNum(b);
    syncViews();
    const dp = Number(dv.getBigInt64(pb + 16, true));
    if (len > 0) u8.copyWithin(dp, ps + 8, ps + 8 + len);
    return b;
  }

  function pion_bytes_to_str(b) {
    const pb = pNum(b);
    syncViews();
    const len = Number(dv.getBigInt64(pb + 0, true));
    const dp = Number(dv.getBigInt64(pb + 16, true));
    const obj = pion_alloc_uninit(8 + len + 1, TAG_STRING, 0n);
    const dst = pNum(obj);
    syncViews();
    dv.setBigInt64(dst, BigInt(len), true);
    if (len > 0 && dp) u8.copyWithin(dst + 8, dp, dp + len);
    u8[dst + 8 + len] = 0;
    return obj;
  }

  function pionDie(msg) {
    const err = `pion panic: ${msg}`;
    eprintlnFn(err);
    throw new Error(err);
  }

  // --- Bytes ---
  function pion_bytes_new(len) {
    const lb = BigInt(len);
    if (lb < 0n) pionDie("negative bytes length");
    if (lb > 0x7FFFFFEFn) pionDie("container length exceeds maximum");
    const n = Number(lb);
    const cap = Math.max(n, 16);
    const obj = pion_alloc_uninit(24, TAG_BYTES, 0n);
    const dp = rawAllocZero(cap);
    const p = pNum(obj);
    syncViews();
    dv.setBigInt64(p + 0, BigInt(n), true);
    dv.setBigInt64(p + 8, BigInt(cap), true);
    dv.setBigInt64(p + 16, pBig(dp), true);
    return obj;
  }

  function pion_bytes_len(b) {
    syncViews();
    return dv.getBigInt64(pNum(b), true);
  }

  function pion_bytes_get(b, idx) {
    const pb = pNum(b);
    syncViews();
    const len = dv.getBigInt64(pb, true);
    if (idx < 0n || idx >= len) pion_panic_oob(idx, len);
    const dp = Number(dv.getBigInt64(pb + 16, true));
    return u8[dp + Number(idx)];
  }

  function pion_bytes_set(b, idx, val) {
    const pb = pNum(b);
    syncViews();
    const len = dv.getBigInt64(pb, true);
    if (idx < 0n || idx >= len) pion_panic_oob(idx, len);
    if (dv.getBigInt64(pb + 8, true) < 0n) pionDie("cannot mutate read-only mmap Bytes");
    const dp = Number(dv.getBigInt64(pb + 16, true));
    u8[dp + Number(idx)] = val & 0xff;
  }

  function pion_bytes_slice(b, start, end) {
    const pb = pNum(b);
    syncViews();
    const len = Number(dv.getBigInt64(pb, true));
    let a = Number(start), e = Number(end);
    if (a < 0) a = 0;
    if (e > len) e = len;
    if (e < a) e = a;
    const n = e - a;
    const out = pion_bytes_new(BigInt(n));
    const po = pNum(out);
    syncViews();
    const src = Number(dv.getBigInt64(pb + 16, true));
    const dst = Number(dv.getBigInt64(po + 16, true));
    if (n > 0) u8.copyWithin(dst, src + a, src + e);
    return out;
  }

  function pion_bytes_concat(a, b) {
    const pa = pNum(a), pb = pNum(b);
    syncViews();
    const la = Number(dv.getBigInt64(pa, true));
    const lb = Number(dv.getBigInt64(pb, true));
    const out = pion_bytes_new(BigInt(la + lb));
    const po = pNum(out);
    syncViews();
    const da = Number(dv.getBigInt64(pa + 16, true));
    const db = Number(dv.getBigInt64(pb + 16, true));
    const dst = Number(dv.getBigInt64(po + 16, true));
    if (la > 0) u8.copyWithin(dst, da, da + la);
    if (lb > 0) u8.copyWithin(dst + la, db, db + lb);
    return out;
  }

  function pion_bytes_from_ptr(ptr, len) {
    const lb = BigInt(len);
    if (lb < 0n) pionDie("negative bytes length");
    if (lb > 0x7FFFFFEFn) pionDie("container length exceeds maximum");
    const n = Number(lb);
    const out = pion_bytes_new(lb);
    const po = pNum(out);
    const src = pNum(ptr);
    syncViews();
    const dst = Number(dv.getBigInt64(po + 16, true));
    if (n > 0 && src) u8.copyWithin(dst, src, src + n);
    return out;
  }

  function pion_bytes_to_imm(b) {
    const pb = pNum(b);
    if (!pb) return pion_bytes_new(0n);
    syncViews();
    if (dv.getBigInt64(pb + 8, true) < 0n) {
      pion_rc_inc(b);
      return b;
    }
    const len = dv.getBigInt64(pb, true);
    const dp = dv.getBigInt64(pb + 16, true);
    return pion_bytes_from_ptr(dp, len);
  }

  function pion_bytes_take_imm(b) {
    const pb = pNum(b);
    if (!pb) return pion_bytes_new(0n);
    syncViews();
    const hdr = pb - 24;
    const flags = dv.getUint16(hdr + 14, true);
    const lrc = dv.getUint32(hdr + 4, true);
    const src = dv.getUint32(hdr + 8, true);
    const uniq = (flags & (FLAG_IMMORTAL | FLAG_FROZEN)) === 0 && lrc === 1 && src === 0;
    const len = dv.getBigInt64(pb, true);
    const cap = dv.getBigInt64(pb + 8, true);
    const dp = dv.getBigInt64(pb + 16, true);
    if (cap < 0n) pionDie("cannot mutate read-only mmap Bytes");
    if (uniq && len > 0n && dp !== 0n &&
        cap > 0n && !(cap > 64n && cap > len * 2n)) {
      const out = pion_alloc_uninit(24, TAG_BYTES, 0n);
      const po = pNum(out);
      syncViews();
      dv.setBigInt64(po, len, true);
      dv.setBigInt64(po + 8, cap, true);
      dv.setBigInt64(po + 16, dp, true);
      dv.setBigInt64(pb, 0n, true);
      dv.setBigInt64(pb + 8, 0n, true);
      dv.setBigInt64(pb + 16, 0n, true);
      return out;
    }
    const out = pion_bytes_from_ptr(dp, len);
    syncViews();
    if ((flags & FLAG_IMMORTAL) === 0) dv.setBigInt64(pb, 0n, true);
    return out;
  }

  function pion_bytes_copy_to_ptr(b, srcOff, dstPtr, len) {
    const pb = pNum(b);
    const n = BigInt(len), off = BigInt(srcOff), dst = BigInt(dstPtr);
    syncViews();
    const blen = pb ? dv.getBigInt64(pb, true) : 0n;
    if (off < 0n || n < 0n || off > blen || n > blen - off) pion_panic_oob(off + n, blen);
    if (n === 0n) return;
    if (dst === 0n) pionDie("null dst in bytes_copy_to_ptr");
    // copyWithin would count a negative dst from the end and cut a long copy short.
    if (dst < 0n || dst > BigInt(u8.length) - n) pion_panic_oob(dst + n, BigInt(u8.length));
    const src = Number(dv.getBigInt64(pb + 16, true) + off);
    u8.copyWithin(Number(dst), src, src + Number(n));
  }

  function pion_bytes_blit(srcData, srcLen, srcOff, dstObj, dstOff, len) {
    const sl = BigInt(srcLen), so = BigInt(srcOff), doff = BigInt(dstOff), n = BigInt(len);
    if (n < 0n || so < 0n || so > sl || n > sl - so) {
      pion_panic_oob(so < 0n ? so : (n < 0n ? n : so + n), sl);
    }
    const pd = pNum(dstObj);
    syncViews();
    const dl = pd ? dv.getBigInt64(pd, true) : 0n;
    if (!pd || doff < 0n || doff > dl || n > dl - doff) {
      pion_panic_oob(doff < 0n ? doff : doff + n, dl);
    }
    if (dv.getBigInt64(pd + 8, true) < 0n) pionDie("cannot mutate read-only mmap Bytes");
    const ni = Number(n);
    if (ni > 0) {
      const dst = Number(dv.getBigInt64(pd + 16, true));
      const src = pNum(srcData);
      u8.copyWithin(dst + Number(doff), src + Number(so), src + Number(so) + ni);
    }
  }

  // --- StringBuilder ---
  function pion_strbuf_new(cap) {
    const c = Math.max(Number(cap), 64);
    const obj = pion_alloc_uninit(24, TAG_STRBUF, 0n);
    const dp = rawAlloc(c);
    const p = pNum(obj);
    syncViews();
    dv.setBigInt64(p + 0, 0n, true);
    dv.setBigInt64(p + 8, BigInt(c), true);
    dv.setBigInt64(p + 16, pBig(dp), true);
    return obj;
  }

  function strbufEnsure(p, extra) {
    syncViews();
    const len = Number(dv.getBigInt64(p + 0, true));
    let cap = Number(dv.getBigInt64(p + 8, true));
    if (len + extra <= cap) return;
    let newCap = Math.max(cap * 2, len + extra + 32);
    const oldDp = Number(dv.getBigInt64(p + 16, true));
    const newDp = rawAlloc(newCap, false, "pion_strbuf_grow");
    syncViews();
    if (len > 0 && oldDp) u8.copyWithin(newDp, oldDp, oldDp + len);
    if (oldDp) rawFree(oldDp);
    dv.setBigInt64(p + 8, BigInt(newCap), true);
    dv.setBigInt64(p + 16, pBig(newDp), true);
  }

  function pion_strbuf_push_str(sb, s) {
    const p = pNum(sb), ps = pNum(s);
    if (!ps) return;
    syncViews();
    const slen = Number(dv.getBigInt64(ps, true));
    if (slen === 0) return;
    strbufEnsure(p, slen);
    syncViews();
    const len = Number(dv.getBigInt64(p, true));
    const dp = Number(dv.getBigInt64(p + 16, true));
    u8.copyWithin(dp + len, ps + 8, ps + 8 + slen);
    dv.setBigInt64(p, BigInt(len + slen), true);
  }

  function pion_strbuf_push_slice(sb, s, start, end) {
    const p = pNum(sb), ps = pNum(s);
    if (!p || !ps) return;
    syncViews();
    const slen = Number(dv.getBigInt64(ps, true));
    let a = Number(start);
    let b = Number(end);
    if (a < 0) a = 0;
    if (b > slen) b = slen;
    if (a >= b) return;
    const n = b - a;
    strbufEnsure(p, n);
    syncViews();
    const len = Number(dv.getBigInt64(p, true));
    const dp = Number(dv.getBigInt64(p + 16, true));
    u8.copyWithin(dp + len, ps + 8 + a, ps + 8 + b);
    dv.setBigInt64(p, BigInt(len + n), true);
  }

  function pion_strbuf_push_byte(sb, b) {
    const p = pNum(sb);
    strbufEnsure(p, 1);
    syncViews();
    const len = Number(dv.getBigInt64(p, true));
    const dp = Number(dv.getBigInt64(p + 16, true));
    u8[dp + len] = b & 0xff;
    dv.setBigInt64(p, BigInt(len + 1), true);
  }

  function pion_strbuf_push_char(sb, cp) {
    const p = pNum(sb);
    const c = cp >>> 0;
    if (c < 0x80) {
      pion_strbuf_push_byte(sb, c);
      return;
    }
    const encoded = textEncoder.encode(String.fromCodePoint(c));
    strbufEnsure(p, encoded.length);
    syncViews();
    const len = Number(dv.getBigInt64(p, true));
    const dp = Number(dv.getBigInt64(p + 16, true));
    u8.set(encoded, dp + len);
    dv.setBigInt64(p, BigInt(len + encoded.length), true);
  }

  // ASCII only: for a number's few characters TextEncoder costs more than this loop.
  function strbufPushAscii(sb, text) {
    const p = pNum(sb);
    const n = text.length;
    strbufEnsure(p, n);
    syncViews();
    const len = Number(dv.getBigInt64(p, true));
    const dst = Number(dv.getBigInt64(p + 16, true)) + len;
    for (let i = 0; i < n; i++) u8[dst + i] = text.charCodeAt(i);
    dv.setBigInt64(p, BigInt(len + n), true);
  }

  function pion_strbuf_push_int(sb, v) {
    strbufPushAscii(sb, BigInt(v).toString(10));
  }

  function pion_strbuf_push_double(sb, v) {
    strbufPushAscii(sb, fmtDoubleShort(v));
  }

  function pion_strbuf_reset(sb) {
    syncViews();
    dv.setBigInt64(pNum(sb), 0n, true);
  }

  function pion_strbuf_to_str(sb) {
    const p = pNum(sb);
    syncViews();
    const len = Number(dv.getBigInt64(p, true));
    const dp = Number(dv.getBigInt64(p + 16, true));
    const obj = pion_alloc_uninit(8 + len + 1, TAG_STRING, 0n);
    const dst = pNum(obj);
    syncViews();
    dv.setBigInt64(dst, BigInt(len), true);
    if (len > 0 && dp) u8.copyWithin(dst + 8, dp, dp + len);
    u8[dst + 8 + len] = 0;
    return obj;
  }

  function pion_strbuf_to_bytes(sb) {
    const p = pNum(sb);
    if (!p) return pion_bytes_new(0n);
    syncViews();
    const len = Number(dv.getBigInt64(p, true));
    const dp = Number(dv.getBigInt64(p + 16, true));
    const out = pion_bytes_new(BigInt(len));
    syncViews();
    if (len > 0 && dp) {
      const dst = Number(dv.getBigInt64(pNum(out) + 16, true));
      u8.copyWithin(dst, dp, dp + len);
    }
    return out;
  }

  function pion_strbuf_take_bytes(sb) {
    const p = pNum(sb);
    if (!p) return pion_bytes_new(0n);
    syncViews();
    const len = Number(dv.getBigInt64(p, true));
    if (len <= 0) {
      dv.setBigInt64(p, 0n, true);
      return pion_bytes_new(0n);
    }
    const out = pion_strbuf_to_bytes(sb);
    syncViews();
    dv.setBigInt64(p, 0n, true);
    return out;
  }

  function pion_strbuf_push_buf(sb, other) {
    const p = pNum(sb), po = pNum(other);
    if (!p || !po) return;
    syncViews();
    const n = Number(dv.getBigInt64(po, true));
    if (n <= 0) return;
    const oldLen = Number(dv.getBigInt64(p, true));
    strbufEnsure(p, n);
    syncViews();
    const dstDp = Number(dv.getBigInt64(p + 16, true));
    const srcDp = Number(dv.getBigInt64(po + 16, true));
    if (srcDp) u8.copyWithin(dstDp + oldLen, srcDp, srcDp + n);
    dv.setBigInt64(p, BigInt(oldLen + n), true);
  }

  // --- Array ---
  function arrStride(p) {
    const s = dv.getInt32(p + 20, true);
    return s > 0 ? s : 8;
  }

  function arrRcAll(dp, len, elemIsObj, stride, isInc) {
    if (!elemIsObj || !dp || len <= 0) return;
    if (stride <= 8) {
      for (let i = 0; i < len; i++) {
        const ev = dv.getBigInt64(dp + i * 8, true);
        if (ev !== 0n) {
          if (isInc) pion_rc_inc(ev);
          else pion_rc_dec(ev);
          syncViews();
        }
      }
    } else {
      const mask = elemIsObj >>> 0;
      for (let i = 0; i < len; i++) {
        const base = dp + i * stride;
        for (let m = mask, k = 0; m !== 0; m >>>= 1, k++) {
          if (m & 1) {
            const ev = dv.getBigInt64(base + k * 8, true);
            if (ev !== 0n) {
              if (isInc) pion_rc_inc(ev);
              else pion_rc_dec(ev);
              syncViews();
            }
          }
        }
      }
    }
  }

  function pion_arr_new(cap, elemFlags) {
    const cb = BigInt(cap);
    if (cb > 0x7FFFFFEFn) pionDie("container length exceeds maximum");
    const c = Math.max(Number(cb), 0);
    const f = elemFlags | 0;
    const elemIsObj = f > 2 ? (f >>> 8) : (f === 1 ? 1 : 0);
    const elemStride = f === 2 ? 1 : (f > 2 ? (f & 0xFF) : 0);
    const esz = elemStride || 8;
    if (cb * BigInt(esz) > 0x7FFFFFE8n) pionDie("container byte size exceeds wasm32 limit");
    const obj = pion_alloc_uninit(32, TAG_ARRAY, 0n);
    const dp = c > 0 ? rawAlloc(c * esz) : 0;
    const p = pNum(obj);
    syncViews();
    dv.setBigInt64(p + 0, 0n, true);
    dv.setBigInt64(p + 8, BigInt(c), true);
    dv.setInt32(p + 16, elemIsObj, true);
    dv.setInt32(p + 20, elemStride, true);
    dv.setBigInt64(p + 24, pBig(dp), true);
    return obj;
  }

  function pion_arr_len(a) {
    syncViews();
    return dv.getBigInt64(pNum(a), true);
  }

  function arrEnsure(p, need) {
    syncViews();
    const cap = Number(dv.getBigInt64(p + 8, true));
    if (need <= cap) return;
    let newCap = cap < 8 ? 8 : cap * 2;
    while (newCap < need) newCap *= 2;
    const len = Number(dv.getBigInt64(p + 0, true));
    const esz = arrStride(p);
    const oldDp = Number(dv.getBigInt64(p + 24, true));
    const newDp = rawAlloc(newCap * esz, false, "pion_arr_grow");
    syncViews();
    if (len > 0 && oldDp) u8.copyWithin(newDp, oldDp, oldDp + len * esz);
    if (oldDp) rawFree(oldDp);
    dv.setBigInt64(p + 8, BigInt(newCap), true);
    dv.setBigInt64(p + 24, pBig(newDp), true);
  }

  function pion_arr_push_flat_grow(a) {
    const p = pNum(a);
    syncViews();
    const len = Number(dv.getBigInt64(p + 0, true));
    arrEnsure(p, len + 1);
    syncViews();
    const dp = Number(dv.getBigInt64(p + 24, true));
    const stride = arrStride(p);
    return pBig(dp + len * stride);
  }

  function pion_arr_push(a, val) {
    const p = pNum(a);
    syncViews();
    const len = Number(dv.getBigInt64(p, true));
    const elemIsObj = dv.getInt32(p + 16, true);
    const stride = dv.getInt32(p + 20, true);
    arrEnsure(p, len + 1);
    syncViews();
    if (stride === 1) {
      const dp = Number(dv.getBigInt64(p + 24, true));
      u8[dp + len] = Number(val) & 0xff;
      dv.setBigInt64(p, BigInt(len + 1), true);
      return;
    }
    if (stride === 4) {
      const dp = Number(dv.getBigInt64(p + 24, true));
      dv.setUint32(dp + len * 4, Number(BigInt(val) & 0xffffffffn), true);
      dv.setBigInt64(p, BigInt(len + 1), true);
      return;
    }
    if (elemIsObj && val !== 0n) pion_rc_inc(val);
    syncViews();
    const dp = Number(dv.getBigInt64(p + 24, true));
    dv.setBigInt64(dp + len * 8, BigInt(val), true);
    dv.setBigInt64(p, BigInt(len + 1), true);
  }

  function pion_arr_push_owned(a, val) {
    const p = pNum(a);
    syncViews();
    const len = Number(dv.getBigInt64(p, true));
    const stride = dv.getInt32(p + 20, true);
    arrEnsure(p, len + 1);
    syncViews();
    const dp = Number(dv.getBigInt64(p + 24, true));
    if (stride === 1) {
      u8[dp + len] = Number(val) & 0xff;
    } else if (stride === 4) {
      dv.setUint32(dp + len * 4, Number(BigInt(val) & 0xffffffffn), true);
    } else {
      dv.setBigInt64(dp + len * 8, BigInt(val), true);
    }
    dv.setBigInt64(p, BigInt(len + 1), true);
  }

  function pion_arr_get(a, idx) {
    const p = pNum(a);
    syncViews();
    const len = dv.getBigInt64(p, true);
    if (idx < 0n || idx >= len) pion_panic_oob(idx, len);
    const dp = Number(dv.getBigInt64(p + 24, true));
    const stride = dv.getInt32(p + 20, true);
    if (stride === 1) {
      return BigInt(u8[dp + Number(idx)]);
    }
    if (stride === 4) {
      return BigInt(dv.getUint32(dp + Number(idx) * 4, true));
    }
    return dv.getBigInt64(dp + Number(idx) * 8, true);
  }

  function pion_arr_set(a, idx, val) {
    const p = pNum(a);
    syncViews();
    const len = dv.getBigInt64(p, true);
    if (idx < 0n || idx >= len) pion_panic_oob(idx, len);
    const dp = Number(dv.getBigInt64(p + 24, true));
    const stride = dv.getInt32(p + 20, true);
    if (stride === 1) {
      u8[dp + Number(idx)] = Number(val) & 0xff;
      return;
    }
    if (stride === 4) {
      dv.setUint32(dp + Number(idx) * 4, Number(BigInt(val) & 0xffffffffn), true);
      return;
    }
    const elemIsObj = dv.getInt32(p + 16, true);
    const off = dp + Number(idx) * 8;
    const oldVal = dv.getBigInt64(off, true);
    if (elemIsObj && val !== 0n) pion_rc_inc(val);
    syncViews();
    dv.setBigInt64(off, BigInt(val), true);
    if (elemIsObj && oldVal !== 0n) pion_rc_dec(oldVal);
  }

  function pion_arr_pop(a) {
    const p = pNum(a);
    syncViews();
    const len = Number(dv.getBigInt64(p, true));
    if (len <= 0) pion_panic_oob(-1n, 0n);
    const dp = Number(dv.getBigInt64(p + 24, true));
    const stride = dv.getInt32(p + 20, true);
    const val = stride === 1
      ? BigInt(u8[dp + (len - 1)])
      : stride === 4
      ? BigInt(dv.getUint32(dp + (len - 1) * 4, true))
      : dv.getBigInt64(dp + (len - 1) * 8, true);
    dv.setBigInt64(p, BigInt(len - 1), true);
    return val;
  }

  function pion_arr_copy(a) {
    const p = pNum(a);
    syncViews();
    const len = Number(dv.getBigInt64(p, true));
    const elemIsObj = dv.getInt32(p + 16, true);
    const stride = dv.getInt32(p + 20, true);
    const flags = stride > 1 ? (stride | (elemIsObj << 8)) : (stride === 1 ? 2 : elemIsObj);
    const esz = stride || 8;
    const out = pion_arr_new(BigInt(len), flags);
    const po = pNum(out);
    syncViews();
    const src = Number(dv.getBigInt64(p + 24, true));
    const dst = Number(dv.getBigInt64(po + 24, true));
    if (len > 0) {
      u8.copyWithin(dst, src, src + len * esz);
      arrRcAll(dst, len, elemIsObj, stride, true);
    }
    dv.setBigInt64(po, BigInt(len), true);
    return out;
  }

  function pion_arr_take_imm(a) {
    const out = pion_arr_copy(a);
    pion_arr_clear(a);
    return out;
  }

  function pion_arr_extend(dst, src) {
    const pd = pNum(dst);
    const ps = pNum(src);
    syncViews();
    const slen = Number(dv.getBigInt64(ps, true));
    if (slen <= 0) return;
    const dlen = Number(dv.getBigInt64(pd, true));
    const newLen = dlen + slen;
    if (newLen > 2147483631) pion_panic_oob(BigInt(newLen), 2147483631n);
    arrEnsure(pd, newLen);
    syncViews();
    const stride = dv.getInt32(pd + 20, true);
    const elemIsObj = dv.getInt32(pd + 16, true);
    const esz = stride || 8;
    const ddp = Number(dv.getBigInt64(pd + 24, true));
    const sdp = Number(dv.getBigInt64(ps + 24, true));
    const destOff = ddp + dlen * esz;
    u8.copyWithin(destOff, sdp, sdp + slen * esz);
    arrRcAll(destOff, slen, elemIsObj, stride, true);
    syncViews();
    dv.setBigInt64(pd, BigInt(newLen), true);
  }

  function pion_arr_truncate(a, newLen) {
    const p = pNum(a);
    syncViews();
    const len = Number(dv.getBigInt64(p, true));
    let n = Number(newLen);
    if (n < 0) n = 0;
    if (n >= len) return;
    const elemIsObj = dv.getInt32(p + 16, true);
    const stride = dv.getInt32(p + 20, true);
    const dp = Number(dv.getBigInt64(p + 24, true));
    if (elemIsObj) {
      const esz = arrStride(p);
      arrRcAll(dp + n * esz, len - n, elemIsObj, stride, false);
    }
    dv.setBigInt64(p, BigInt(n), true);
  }

  function pion_arr_clear(a) {
    pion_arr_truncate(a, 0n);
  }

  function pion_arr_reverse(a) {
    const p = pNum(a);
    syncViews();
    const len = Number(dv.getBigInt64(p, true));
    const dp = Number(dv.getBigInt64(p + 24, true));
    const stride = arrStride(p);
    if (stride === 8) {
      for (let i = 0, j = len - 1; i < j; i++, j--) {
        const va = dv.getBigInt64(dp + i * 8, true);
        const vb = dv.getBigInt64(dp + j * 8, true);
        dv.setBigInt64(dp + i * 8, vb, true);
        dv.setBigInt64(dp + j * 8, va, true);
      }
    } else {
      const tmp = new Uint8Array(stride);
      for (let i = 0, j = len - 1; i < j; i++, j--) {
        const oi = dp + i * stride;
        const oj = dp + j * stride;
        tmp.set(u8.subarray(oi, oi + stride));
        u8.copyWithin(oi, oj, oj + stride);
        u8.set(tmp, oj);
      }
    }
  }

  function pion_arr_join(a, sep) {
    const p = pNum(a);
    syncViews();
    const len = Number(dv.getBigInt64(p, true));
    const dp = Number(dv.getBigInt64(p + 24, true));
    const sp = readPionStr(sep);
    const parts = new Array(len);
    for (let i = 0; i < len; i++) {
      parts[i] = readPionStr(dv.getBigInt64(dp + i * 8, true));
    }
    return makePionStr(parts.join(sp));
  }

  function pion_arr_sort_int(a) {
    const p = pNum(a);
    syncViews();
    const len = Number(dv.getBigInt64(p, true));
    if (len <= 1) return;
    const dp = Number(dv.getBigInt64(p + 24, true));
    const stride = dv.getInt32(p + 20, true);
    if (stride === 1) {
      u8.subarray(dp, dp + len).sort();
      return;
    }
    if (stride === 4) {
      new Int32Array(u8.buffer, dp, len).sort();
      return;
    }
    const vals = new Array(len);
    for (let i = 0; i < len; i++) vals[i] = dv.getBigInt64(dp + i * 8, true);
    vals.sort((x, y) => (x < y ? -1 : x > y ? 1 : 0));
    for (let i = 0; i < len; i++) dv.setBigInt64(dp + i * 8, vals[i], true);
  }

  function pion_arr_sort_str(a) {
    const p = pNum(a);
    syncViews();
    const len = Number(dv.getBigInt64(p, true));
    if (len <= 1) return;
    const dp = Number(dv.getBigInt64(p + 24, true));
    const vals = new Array(len);
    for (let i = 0; i < len; i++) vals[i] = dv.getBigInt64(dp + i * 8, true);
    vals.sort((x, y) => pion_str_cmp(x, y));
    for (let i = 0; i < len; i++) dv.setBigInt64(dp + i * 8, vals[i], true);
  }

  // --- Hash Map (32B PionMapEntry: key@0, hash@8, val@16, state@24) ---
  function mapAllocEntries(cap, backingTag = null) {
    return rawAllocZero(cap * 32, false, backingTag);
  }

  function pion_map_new_common(valIsObj, keyIsInt) {
    const initCap = 16;
    const obj = pion_alloc_uninit(32, TAG_MAP, 0n);
    const entries = mapAllocEntries(initCap);
    const p = pNum(obj);
    syncViews();
    dv.setBigInt64(p + 0, 0n, true);
    dv.setBigInt64(p + 8, BigInt(initCap), true);
    dv.setInt32(p + 16, valIsObj | 0, true);
    dv.setInt32(p + 20, keyIsInt | 0, true);
    dv.setBigInt64(p + 24, pBig(entries), true);
    return obj;
  }

  function pion_map_new(valIsObj) { return pion_map_new_common(valIsObj, 0); }
  function pion_map_new_int(valIsObj) { return pion_map_new_common(valIsObj, 1); }

  function pion_map_len(m) {
    syncViews();
    return dv.getBigInt64(pNum(m), true);
  }

  function mapKeyHash(key, keyIsInt) {
    if (keyIsInt) return hashInt64(key, hashSeed, hashSeed2);
    const pk = pNum(key);
    syncViews();
    const len = Number(dv.getBigInt64(pk, true));
    return hashBytes64(u8, dv, pk + 8, len, hashSeed, hashSeed2);
  }

  function mapKeyEq(a, b, keyIsInt) {
    if (keyIsInt) return a === b;
    return pion_str_eq(a, b) !== 0;
  }

  function mapGrow(p) {
    syncViews();
    const oldCap = Number(dv.getBigInt64(p + 8, true));
    const oldEntries = Number(dv.getBigInt64(p + 24, true));
    const newCap = oldCap < 16 ? 16 : oldCap * 2;
    const newEntries = mapAllocEntries(newCap, "pion_map_grow");
    syncViews();
    const mask = newCap - 1;
    for (let i = 0; i < oldCap; i++) {
      const oe = oldEntries + i * 32;
      if (u8[oe + 24] === 1) {
        const hLo = dv.getUint32(oe + 8, true);
        let idx = (hLo & mask) >>> 0;
        while (u8[newEntries + idx * 32 + 24] === 1) {
          idx = (idx + 1) & mask;
        }
        const ne = newEntries + idx * 32;
        dv.setUint32(ne + 0, dv.getUint32(oe + 0, true), true);
        dv.setUint32(ne + 4, dv.getUint32(oe + 4, true), true);
        dv.setUint32(ne + 8, hLo, true);
        dv.setUint32(ne + 12, dv.getUint32(oe + 12, true), true);
        dv.setUint32(ne + 16, dv.getUint32(oe + 16, true), true);
        dv.setUint32(ne + 20, dv.getUint32(oe + 20, true), true);
        u8[ne + 24] = 1;
      }
    }
    if (oldEntries) rawFree(oldEntries);
    if (slabCtl > 0) dv.setUint32(slabCtl + 48, 0, true);
    dv.setBigInt64(p + 8, BigInt(newCap), true);
    dv.setBigInt64(p + 24, pBig(newEntries), true);
  }

  function pion_map_set(m, key, val) {
    const p = pNum(m);
    syncViews();
    let len = Number(dv.getBigInt64(p + 0, true));
    let cap = Number(dv.getBigInt64(p + 8, true));
    if ((len + 1) * 10 >= cap * 7) {
      mapGrow(p);
      syncViews();
      cap = Number(dv.getBigInt64(p + 8, true));
    }
    const valIsObj = dv.getInt32(p + 16, true);
    const keyIsInt = dv.getInt32(p + 20, true);
    const entries = Number(dv.getBigInt64(p + 24, true));
    const h = mapKeyHash(key, keyIsInt);
    const mask = cap - 1;
    let idx = Number(h & BigInt(mask));
    while (true) {
      const e = entries + idx * 32;
      const st = u8[e + 24];
      if (st === 0) {
        if (!keyIsInt && key !== 0n) pion_rc_inc(key);
        if (valIsObj && val !== 0n) pion_rc_inc(val);
        syncViews();
        dv.setBigInt64(e + 0, BigInt(key), true);
        dv.setBigUint64(e + 8, h, true);
        dv.setBigInt64(e + 16, BigInt(val), true);
        u8[e + 24] = 1;
        dv.setBigInt64(p + 0, BigInt(len + 1), true);
        return;
      }
      if (dv.getBigUint64(e + 8, true) === h && mapKeyEq(dv.getBigInt64(e + 0, true), key, keyIsInt)) {
        const oldVal = dv.getBigInt64(e + 16, true);
        if (valIsObj && val !== 0n) pion_rc_inc(val);
        syncViews();
        dv.setBigInt64(e + 16, BigInt(val), true);
        if (valIsObj && oldVal !== 0n) pion_rc_dec(oldVal);
        return;
      }
      idx = (idx + 1) & mask;
    }
  }

  function mapFindSlot(p, key) {
    syncViews();
    const cap = Number(dv.getBigInt64(p + 8, true));
    if (cap === 0) return -1;
    const keyIsInt = dv.getInt32(p + 20, true);
    const entries = Number(dv.getBigInt64(p + 24, true));
    const h = mapKeyHash(key, keyIsInt);
    const mask = cap - 1;
    let idx = Number(h & BigInt(mask));
    for (let step = 0; step < cap; step++) {
      const e = entries + idx * 32;
      if (u8[e + 24] === 0) return -1;
      if (dv.getBigUint64(e + 8, true) === h && mapKeyEq(dv.getBigInt64(e + 0, true), key, keyIsInt)) {
        return idx;
      }
      idx = (idx + 1) & mask;
    }
    return -1;
  }

  function pion_map_has(m, key) {
    return mapFindSlot(pNum(m), key) >= 0 ? 1 : 0;
  }

  function pion_map_get(m, key) {
    const p = pNum(m);
    const slot = mapFindSlot(p, key);
    if (slot < 0) pionDie("map key not found");
    syncViews();
    const entries = Number(dv.getBigInt64(p + 24, true));
    return dv.getBigInt64(entries + slot * 32 + 16, true);
  }

  function pion_map_try_get(m, key, outValPtr) {
    const p = pNum(m);
    const slot = mapFindSlot(p, key);
    const op = pNum(outValPtr);
    if (slot < 0) {
      if (op) { syncViews(); dv.setBigInt64(op, 0n, true); }
      return 0;
    }
    syncViews();
    const entries = Number(dv.getBigInt64(p + 24, true));
    const val = dv.getBigInt64(entries + slot * 32 + 16, true);
    if (op) dv.setBigInt64(op, val, true);
    return 1;
  }

  function pion_map_remove(m, key) {
    const p = pNum(m);
    const slot = mapFindSlot(p, key);
    if (slot < 0) return;
    syncViews();
    if (slabCtl > 0) dv.setUint32(slabCtl + 48, 0, true);
    const cap = Number(dv.getBigInt64(p + 8, true));
    const valIsObj = dv.getInt32(p + 16, true);
    const keyIsInt = dv.getInt32(p + 20, true);
    const entries = Number(dv.getBigInt64(p + 24, true));
    const mask = cap - 1;

    const e0 = entries + slot * 32;
    const oldKey = dv.getBigInt64(e0 + 0, true);
    const oldVal = dv.getBigInt64(e0 + 16, true);
    u8[e0 + 24] = 0;

    // Backward-shift deletion to preserve linear probing invariant (state only 0 or 1)
    let hole = slot;
    let cur = (slot + 1) & mask;
    while (u8[entries + cur * 32 + 24] === 1) {
      const h = dv.getBigUint64(entries + cur * 32 + 8, true);
      const nat = Number(h & BigInt(mask));
      const distCur = (cur - nat) & mask;
      const distHole = (hole - nat) & mask;
      if (distHole < distCur) {
        u8.copyWithin(entries + hole * 32, entries + cur * 32, entries + cur * 32 + 32);
        u8[entries + cur * 32 + 24] = 0;
        hole = cur;
      }
      cur = (cur + 1) & mask;
    }

    const len = Number(dv.getBigInt64(p + 0, true));
    dv.setBigInt64(p + 0, BigInt(len - 1), true);
    if (!keyIsInt && oldKey !== 0n) pion_rc_dec(oldKey);
    if (valIsObj && oldVal !== 0n) pion_rc_dec(oldVal);
  }

  function pion_map_clear(m) {
    const p = pNum(m);
    syncViews();
    if (slabCtl > 0) dv.setUint32(slabCtl + 48, 0, true);
    const cap = Number(dv.getBigInt64(p + 8, true));
    const valIsObj = dv.getInt32(p + 16, true);
    const keyIsInt = dv.getInt32(p + 20, true);
    const entries = Number(dv.getBigInt64(p + 24, true));
    if (entries) {
      for (let i = 0; i < cap; i++) {
        const e = entries + i * 32;
        if (u8[e + 24] === 1) {
          const k = dv.getBigInt64(e + 0, true);
          const v = dv.getBigInt64(e + 16, true);
          u8[e + 24] = 0;
          if (!keyIsInt && k !== 0n) pion_rc_dec(k);
          if (valIsObj && v !== 0n) pion_rc_dec(v);
          syncViews();
        }
      }
    }
    dv.setBigInt64(p + 0, 0n, true);
  }

  function pion_map_copy(m) {
    const p = pNum(m);
    syncViews();
    const cap = Number(dv.getBigInt64(p + 8, true));
    const valIsObj = dv.getInt32(p + 16, true);
    const keyIsInt = dv.getInt32(p + 20, true);
    const entries = Number(dv.getBigInt64(p + 24, true));
    const out = pion_map_new_common(valIsObj, keyIsInt);
    for (let i = 0; i < cap; i++) {
      syncViews();
      const e = entries + i * 32;
      if (u8[e + 24] === 1) {
        const k = dv.getBigInt64(e + 0, true);
        const v = dv.getBigInt64(e + 16, true);
        pion_map_set(out, k, v);
      }
    }
    return out;
  }

  function pion_map_keys(m) {
    const p = pNum(m);
    syncViews();
    const len = Number(dv.getBigInt64(p + 0, true));
    const cap = Number(dv.getBigInt64(p + 8, true));
    const keyIsInt = dv.getInt32(p + 20, true);
    const entries = Number(dv.getBigInt64(p + 24, true));
    const arr = pion_arr_new(BigInt(len), keyIsInt ? 0 : 1);
    for (let i = 0; i < cap; i++) {
      syncViews();
      const e = entries + i * 32;
      if (u8[e + 24] === 1) {
        const k = dv.getBigInt64(e + 0, true);
        pion_arr_push(arr, k);
      }
    }
    return arr;
  }

  // --- Single-threaded Concurrency Stubs ---
  // Linear-memory PionChannel (32B payload @ p, TAG_CHANNEL=8):
  //   p+0: len(u32), p+4: buf_cap(u32, pow2), p+8: head(u32), p+12: elem_is_obj(i32),
  //   p+16: buf_ptr(u32, i64[buf_cap] ring), p+20: closed(i32), p+24: limit_cap(i64)

  function pion_scope_begin() { return pion_alloc(8, TAG_SCOPE, 0n); }
  function pion_scope_spawn(_scope, fnIdx, env) {
    const idx = Number(fnIdx);
    if (idx !== 0 && exportsObj && exportsObj.__indirect_function_table) {
      const fn = exportsObj.__indirect_function_table.get(idx);
      if (fn) fn(BigInt(env));
    }
  }
  function pion_scope_end(scope) { pion_rc_dec(scope); }

  function pion_chan_new(cap, elemIsObj) {
    const obj = pion_alloc(32, TAG_CHANNEL, 0n);
    const p = pNum(obj);
    syncViews();
    dv.setInt32(p + 12, elemIsObj | 0, true);
    dv.setBigInt64(p + 24, BigInt(cap), true);
    return obj;
  }
  function pion_chan_try_send(ch, val) {
    const p = pNum(ch);
    if (!p) return 0;
    syncViews();
    if (dv.getInt32(p + 20, true) !== 0) return 0;
    const limitCap = dv.getBigInt64(p + 24, true);
    if (limitCap > 0n && BigInt(dv.getUint32(p, true)) >= limitCap) return -1;
    return pion_chan_send(ch, val);
  }
  function pion_chan_send(ch, val) {
    const p = pNum(ch);
    if (!p) return 0;
    syncViews();
    if (dv.getInt32(p + 20, true) !== 0) return 0;
    const elemIsObj = dv.getInt32(p + 12, true);
    const len = dv.getUint32(p + 0, true);
    let bufCap = dv.getUint32(p + 4, true);
    let head = dv.getUint32(p + 8, true);
    let bufPtr = dv.getUint32(p + 16, true);
    if (len >= bufCap) {
      const newCap = bufCap === 0 ? 8 : bufCap * 2;
      const newBuf = rawAlloc(newCap * 8, false, "pion_chan_grow");
      syncViews();
      if (len > 0 && bufPtr !== 0) {
        const mask = bufCap - 1;
        for (let i = 0; i < len; i++) {
          dv.setBigInt64(newBuf + (i << 3), dv.getBigInt64(bufPtr + (((head + i) & mask) << 3), true), true);
        }
        rawFree(bufPtr);
        syncViews();
      }
      bufPtr = newBuf;
      bufCap = newCap;
      head = 0;
      dv.setUint32(p + 4, bufCap >>> 0, true);
      dv.setUint32(p + 8, 0, true);
      dv.setUint32(p + 16, bufPtr >>> 0, true);
    }
    if (elemIsObj && val !== 0n) {
      pion_rc_inc(val);
      syncViews();
    }
    const tail = (head + len) & (bufCap - 1);
    dv.setBigInt64(bufPtr + (tail << 3), BigInt(val), true);
    dv.setUint32(p + 0, (len + 1) >>> 0, true);
    return 1;
  }
  function pion_chan_recv(ch, outValPtr) {
    const p = pNum(ch);
    const op = pNum(outValPtr);
    syncViews();
    const len = p ? dv.getUint32(p + 0, true) : 0;
    if (!p || len === 0) {
      if (op) dv.setBigInt64(op, 0n, true);
      return 0;
    }
    const bufCap = dv.getUint32(p + 4, true);
    const head = dv.getUint32(p + 8, true);
    const bufPtr = dv.getUint32(p + 16, true);
    const v = dv.getBigInt64(bufPtr + (head << 3), true);
    dv.setUint32(p + 8, ((head + 1) & (bufCap - 1)) >>> 0, true);
    dv.setUint32(p + 0, (len - 1) >>> 0, true);
    if (op) dv.setBigInt64(op, v, true);
    return 1;
  }
  let wasmSleepBuf = null;
  function pion_wasm_wait_ms(msBig) {
    if (typeof SharedArrayBuffer !== "function" || typeof Atomics !== "object" || typeof Atomics.wait !== "function") {
      pionDie("Channel::recv_timeout with positive timeout requires synchronous Atomics.wait (use try_recv() or run in a Worker/Node)");
    }
    if (!wasmSleepBuf) wasmSleepBuf = new Int32Array(new SharedArrayBuffer(4));
    let rem = msBig;
    while (rem > 0n) {
      const chunk = rem > 2147483647n ? 2147483647 : Number(rem);
      try {
        Atomics.wait(wasmSleepBuf, 0, 0, chunk);
      } catch (_) {
        pionDie("Channel::recv_timeout with positive timeout requires synchronous Atomics.wait (disallowed on this host thread; use try_recv() or run in a Worker)");
      }
      rem -= BigInt(chunk);
    }
  }
  function pion_chan_recv_timeout(ch, timeoutMs, outValPtr) {
    const p = pNum(ch);
    const op = pNum(outValPtr);
    syncViews();
    const len = p ? dv.getUint32(p + 0, true) : 0;
    if (!p || len === 0) {
      if (op) dv.setBigInt64(op, 0n, true);
      if (!p || dv.getInt32(p + 20, true) !== 0) return 0;
      const ms = BigInt(timeoutMs);
      if (ms > 0n) pion_wasm_wait_ms(ms);
      return -1;
    }
    const bufCap = dv.getUint32(p + 4, true);
    const head = dv.getUint32(p + 8, true);
    const bufPtr = dv.getUint32(p + 16, true);
    const v = dv.getBigInt64(bufPtr + (head << 3), true);
    dv.setUint32(p + 8, ((head + 1) & (bufCap - 1)) >>> 0, true);
    dv.setUint32(p + 0, (len - 1) >>> 0, true);
    if (op) dv.setBigInt64(op, v, true);
    return 1;
  }
  // Channel::try_drain(dst, max): n > 0 moved, 0 open & empty (or max <= 0), -1 closed & empty.
  // Ring references transfer to dst; flat val-struct arrays copy the boxed fields (+1 per RC field) and drop the box.
  function pion_chan_try_drain(ch, a, maxN) {
    const p = pNum(ch);
    const mx = BigInt(maxN);
    syncViews();
    if (!p || mx <= 0n) return 0;
    const len = dv.getUint32(p + 0, true);
    if (len === 0) return dv.getInt32(p + 20, true) !== 0 ? -1 : 0;
    const n = mx < BigInt(len) ? Number(mx) : len;
    const ap = pNum(a);
    for (let i = 0; i < n; i++) {
      syncViews();
      const bufCap = dv.getUint32(p + 4, true);
      const head = dv.getUint32(p + 8, true);
      const v = dv.getBigInt64(dv.getUint32(p + 16, true) + (head << 3), true);
      dv.setUint32(p + 8, ((head + 1) & (bufCap - 1)) >>> 0, true);
      dv.setUint32(p + 0, (len - 1 - i) >>> 0, true);
      const stride = dv.getInt32(ap + 20, true);
      if (stride < 16) {
        pion_arr_push_owned(a, v);
        continue;
      }
      const l = Number(dv.getBigInt64(ap, true));
      arrEnsure(ap, l + 1);
      syncViews();
      const ep = Number(dv.getBigInt64(ap + 24, true)) + l * stride;
      const sp = pNum(v);
      const mask = dv.getInt32(ap + 16, true);
      u8.copyWithin(ep, sp, sp + stride);
      dv.setBigInt64(ap, BigInt(l + 1), true);
      for (let k = 0; k < stride >> 3; k++) {
        const f = dv.getBigInt64(ep + k * 8, true);
        if (((mask >> k) & 1) && f !== 0n) pion_rc_inc(f);
      }
      pion_rc_dec(v);
    }
    return n;
  }
  function pion_chan_close(ch) {
    const p = pNum(ch);
    if (p) { syncViews(); dv.setInt32(p + 20, 1, true); }
  }

  const MUTEX_NOT_HELD = "pion panic: mutex unlock called without holding lock";
  function pion_mutex_new(initVal, valIsObj) {
    const obj = pion_alloc(16, TAG_MUTEX, 0n);
    const p = pNum(obj);
    if (valIsObj && initVal !== 0n) pion_rc_inc(initVal);
    syncViews();
    dv.setBigInt64(p + 0, BigInt(initVal), true);
    dv.setInt32(p + 8, valIsObj | 0, true);
    dv.setInt32(p + 12, 0, true);
    return obj;
  }
  function pion_mutex_lock(m) {
    const p = pNum(m);
    syncViews();
    if (dv.getInt32(p + 12, true) !== 0) pionDie("mutex reentry");
    dv.setInt32(p + 12, 1, true);
    return dv.getBigInt64(p, true);
  }
  function mutexSet(m, newVal, unlock) {
    const p = pNum(m);
    syncViews();
    if (unlock && dv.getInt32(p + 12, true) === 0) throw new Error(MUTEX_NOT_HELD);
    const valIsObj = dv.getInt32(p + 8, true);
    const oldVal = dv.getBigInt64(p + 0, true);
    if (valIsObj && newVal !== 0n) pion_rc_inc(newVal);
    syncViews();
    dv.setBigInt64(p + 0, BigInt(newVal), true);
    if (unlock) dv.setInt32(p + 12, 0, true);
    // The old value's destructor runs last, outside the lock, as in pion_rt.c.
    if (valIsObj && oldVal !== 0n) pion_rc_dec(oldVal);
  }
  const pion_mutex_set = (m, newVal) => mutexSet(m, newVal, false);
  const pion_mutex_set_and_unlock = (m, newVal) => mutexSet(m, newVal, true);
  function pion_mutex_unlock(m) {
    const p = pNum(m);
    syncViews();
    if (dv.getInt32(p + 12, true) === 0) throw new Error(MUTEX_NOT_HELD);
    dv.setInt32(p + 12, 0, true);
  }

  function pion_atomic_new(initVal) {
    const obj = pion_alloc(8, TAG_ATOMIC, 0n);
    syncViews();
    dv.setBigInt64(pNum(obj), BigInt(initVal), true);
    return obj;
  }
  function pion_atomic_load(a) {
    syncViews();
    return dv.getBigInt64(pNum(a), true);
  }
  function pion_atomic_store(a, val) {
    syncViews();
    dv.setBigInt64(pNum(a), BigInt(val), true);
  }
  function pion_atomic_fetch_add(a, delta) {
    const p = pNum(a);
    syncViews();
    const old = dv.getBigInt64(p, true);
    dv.setBigInt64(p, BigInt.asIntN(64, old + BigInt(delta)), true);
    return old;
  }

  // --- World Capabilities ---
  function pion_world_init(_argc, _argv) {
    return pion_alloc(16, TAG_WORLD, 0n);
  }
  function pion_world_argc(_w) { return BigInt(cliArgs.length); }
  function pion_world_argv(_w, idx) {
    const i = Number(idx);
    if (i < 0 || i >= cliArgs.length) pion_panic_oob(idx, BigInt(cliArgs.length));
    return makePionStr(cliArgs[i]);
  }
  function pion_world_args(_w) {
    const arr = pion_arr_new(BigInt(cliArgs.length), 1);
    for (let i = 0; i < cliArgs.length; i++) {
      pion_arr_push_owned(arr, makePionStr(cliArgs[i]));
    }
    return arr;
  }
  function pion_world_print(_w, s) { printFn(readPionStr(s)); }
  function pion_world_println(_w, s) { printlnFn(readPionStr(s)); }
  function pion_world_eprintln(_w, s) { eprintlnFn(readPionStr(s)); }
  function pion_world_clock_ms(_w) {
    return BigInt(Math.floor(typeof performance !== "undefined" ? performance.now() : Date.now()));
  }
  function pion_clock_monotonic_us() {
    return BigInt(Math.round((typeof performance !== "undefined" ? performance.now() : Date.now()) * 1000));
  }
  let atomicTmpSeq = 0;
  function pion_fs_mmap_ro(pathStr, okOut) {
    const op = pNum(okOut);
    if (!nodeFs) {
      if (op) { syncViews(); dv.setInt32(op, 0, true); }
      return makePionStr("fs_mmap_ro unavailable");
    }
    try {
      const p = readPionStr(pathStr);
      const st = nodeFs.statSync(p);
      if (!st.isFile()) {
        if (op) { syncViews(); dv.setInt32(op, 0, true); }
        return makePionStr("fs_mmap_ro: not a regular file");
      }
      const data = nodeFs.readFileSync(p);
      const b = pion_bytes_new(BigInt(data.length));
      const pb = pNum(b);
      syncViews();
      if (data.length > 0) {
        const dp = Number(dv.getBigInt64(pb + 16, true));
        u8.set(data, dp);
        dv.setBigInt64(pb + 8, -BigInt(data.length), true);
      }
      if (op) dv.setInt32(op, 1, true);
      return b;
    } catch (e) {
      if (op) { syncViews(); dv.setInt32(op, 0, true); }
      return makePionStr(String(e && e.message ? e.message : e));
    }
  }
  function pion_fs_write_atomic_bytes(pathStr, bytesObj) {
    if (!nodeFs) return 0;
    const p = readPionStr(pathStr);
    const tmp = `${p}.piontmp.${process.pid}.${++atomicTmpSeq}`;
    try {
      const pb = pNum(bytesObj);
      syncViews();
      const len = Number(dv.getBigInt64(pb, true));
      const dp = Number(dv.getBigInt64(pb + 16, true));
      nodeFs.writeFileSync(tmp, len > 0 ? u8.subarray(dp, dp + len) : new Uint8Array(0));
      nodeFs.renameSync(tmp, p);
      return 1;
    } catch {
      try { nodeFs.unlinkSync(tmp); } catch {}
      return 0;
    }
  }
  function pion_world_env_get(_w, nameStr, okOut) {
    const name = readPionStr(nameStr);
    const op = pNum(okOut);
    if (isNode && Object.prototype.hasOwnProperty.call(process.env, name)) {
      if (op) { syncViews(); dv.setInt32(op, 1, true); }
      return makePionStr(process.env[name] || "");
    }
    if (op) { syncViews(); dv.setInt32(op, 0, true); }
    return makePionStr("");
  }

  function pion_world_fs_read(_w, pathStr, okOut) {
    const op = pNum(okOut);
    if (!nodeFs) { if (op) { syncViews(); dv.setInt32(op, 0, true); } return makePionStr(""); }
    try {
      const data = nodeFs.readFileSync(readPionStr(pathStr));
      if (op) { syncViews(); dv.setInt32(op, 1, true); }
      return makePionStrFromBytes(data);
    } catch {
      if (op) { syncViews(); dv.setInt32(op, 0, true); }
      return makePionStr("");
    }
  }
  function isTrueEnoent(p, e) {
    if (!e || e.code !== "ENOENT") return false;
    if (typeof process === "undefined" || process.platform !== "win32") return true;
    let cur = p.replace(/[\\/]+$/, "");
    while (true) {
      const idx = Math.max(cur.lastIndexOf("/"), cur.lastIndexOf("\\"));
      if (idx <= 0 || (idx === 2 && cur[1] === ":")) return true;
      cur = cur.slice(0, idx);
      try {
        return nodeFs.statSync(cur).isDirectory();
      } catch (se) {
        if (!se || se.code !== "ENOENT") return false;
      }
    }
  }
  function pion_world_fs_read_strict(_w, pathStr, asBytes, statusOut) {
    const sp = pNum(statusOut);
    const setSt = (v) => { if (sp) { syncViews(); dv.setInt32(sp, v, true); } };
    if (!nodeFs) { setSt(-1); return makePionStr("fs unavailable"); }
    const p = readPionStr(pathStr);
    if (!p || p.indexOf("\0") >= 0) { setSt(-1); return makePionStr("invalid path"); }
    let fd = -1;
    try {
      const flags = nodeFs.constants.O_RDONLY | (nodeFs.constants.O_NONBLOCK || 0);
      fd = nodeFs.openSync(p, flags);
      const st = nodeFs.fstatSync(fd);
      if (!st.isFile()) {
        setSt(-1);
        return makePionStr(st.isDirectory() ? "is a directory" : "not a regular file");
      }
      const data = nodeFs.readFileSync(fd);
      setSt(1);
      if (asBytes) {
        const b = pion_bytes_new(BigInt(data.length));
        const pb = pNum(b);
        syncViews();
        const dp = Number(dv.getBigInt64(pb + 16, true));
        u8.set(data, dp);
        return b;
      }
      return makePionStrFromBytes(data);
    } catch (e) {
      if (isTrueEnoent(p, e)) { setSt(0); return 0n; }
      setSt(-1);
      return makePionStr((e && (e.message || e.code)) || "fs_read_if_exists failed");
    } finally {
      if (fd >= 0) { try { nodeFs.closeSync(fd); } catch {} }
    }
  }
  function pion_world_fs_write(_w, pathStr, contentStr) {
    if (!nodeFs) return 0;
    try {
      const ps = pNum(contentStr);
      syncViews();
      const len = Number(dv.getBigInt64(ps, true));
      nodeFs.writeFileSync(readPionStr(pathStr), u8.subarray(ps + 8, ps + 8 + len));
      return 1;
    } catch { return 0; }
  }
  function pion_world_fs_read_bytes(_w, pathStr, okOut) {
    const op = pNum(okOut);
    if (!nodeFs) { if (op) { syncViews(); dv.setInt32(op, 0, true); } return pion_bytes_new(0n); }
    try {
      const data = nodeFs.readFileSync(readPionStr(pathStr));
      const b = pion_bytes_new(BigInt(data.length));
      const pb = pNum(b);
      syncViews();
      const dp = Number(dv.getBigInt64(pb + 16, true));
      u8.set(data, dp);
      if (op) dv.setInt32(op, 1, true);
      return b;
    } catch {
      if (op) { syncViews(); dv.setInt32(op, 0, true); }
      return pion_bytes_new(0n);
    }
  }
  function pion_world_fs_write_bytes(_w, pathStr, bytesObj) {
    if (!nodeFs) return 0;
    try {
      const pb = pNum(bytesObj);
      syncViews();
      const len = Number(dv.getBigInt64(pb, true));
      const dp = Number(dv.getBigInt64(pb + 16, true));
      nodeFs.writeFileSync(readPionStr(pathStr), u8.subarray(dp, dp + len));
      return 1;
    } catch { return 0; }
  }
  function pion_world_fs_append(_w, pathStr, contentStr) {
    if (!nodeFs) return 0;
    try { nodeFs.appendFileSync(readPionStr(pathStr), readPionStr(contentStr)); return 1; } catch { return 0; }
  }
  function pion_world_fs_exists(_w, pathStr) {
    return nodeFs && nodeFs.existsSync(readPionStr(pathStr)) ? 1 : 0;
  }
  function pion_world_fs_is_dir(_w, pathStr) {
    if (!nodeFs) return 0;
    try { return nodeFs.statSync(readPionStr(pathStr)).isDirectory() ? 1 : 0; } catch { return 0; }
  }
  function pion_world_fs_mkdir_p(_w, pathStr) {
    if (!nodeFs) return 0;
    try { nodeFs.mkdirSync(readPionStr(pathStr), { recursive: true }); return 1; } catch { return 0; }
  }
  function pion_world_fs_list_dir(_w, pathStr) {
    const arr = pion_arr_new(0n, 1);
    if (!nodeFs) return arr;
    try {
      for (const name of nodeFs.readdirSync(readPionStr(pathStr))) {
        pion_arr_push_owned(arr, makePionStr(name));
      }
    } catch {}
    return arr;
  }
  function pion_world_fs_remove(_w, pathStr) {
    if (!nodeFs) return 0;
    try { nodeFs.rmSync(readPionStr(pathStr), { recursive: true, force: true }); return 1; } catch { return 0; }
  }
  function pion_world_fs_remove_strict(_w, pathStr, statusOut) {
    const sp = pNum(statusOut);
    const setSt = (v) => { if (sp) { syncViews(); dv.setInt32(sp, v, true); } };
    if (!nodeFs) { setSt(-1); return makePionStr("fs unavailable"); }
    const p = readPionStr(pathStr);
    if (!p || p.indexOf("\0") >= 0) { setSt(-1); return makePionStr("invalid path"); }
    try {
      nodeFs.unlinkSync(p);
      setSt(1);
      return 0n;
    } catch (e) {
      if (isTrueEnoent(p, e)) { setSt(0); return 0n; }
      setSt(-1);
      return makePionStr((e && (e.message || e.code)) || "fs_remove_if_exists failed");
    }
  }
  function pion_world_fs_rename(_w, oldP, newP) {
    if (!nodeFs) return 0;
    try { nodeFs.renameSync(readPionStr(oldP), readPionStr(newP)); return 1; } catch { return 0; }
  }
  function pion_world_fs_size(_w, pathStr) {
    if (!nodeFs) return -1n;
    try { return BigInt(nodeFs.statSync(readPionStr(pathStr)).size); } catch { return -1n; }
  }
  function pion_world_fs_mtime_ms(_w, pathStr) {
    if (!nodeFs) return -1n;
    try { return BigInt(Math.floor(nodeFs.statSync(readPionStr(pathStr)).mtimeMs)); } catch { return -1n; }
  }
  function pion_world_read_line(_w, okOut) {
    const op = pNum(okOut);
    if (op) { syncViews(); dv.setInt32(op, 0, true); }
    return makePionStr("");
  }
  function pion_sha256_hex(s) {
    if (!nodeCrypto && isNode) {
      nodeCrypto = getBuiltin("node:crypto");
    }
    if (nodeCrypto) {
      const ps = pNum(s);
      syncViews();
      const len = Number(dv.getBigInt64(ps, true));
      const hex = nodeCrypto.createHash("sha256").update(u8.subarray(ps + 8, ps + 8 + len)).digest("hex");
      return makePionStr(hex);
    }
    return makePionStr("");
  }
  function pion_world_exec(_w, _argv) { return -1; }
  function pion_world_exec_capture(_w, _argv, ecOut) {
    const ep = pNum(ecOut);
    if (ep) { syncViews(); dv.setInt32(ep, -1, true); }
    return makePionStr("");
  }
  function pion_world_exec_capture_bytes(_w, _argv, ecOut) {
    const ep = pNum(ecOut);
    if (ep) { syncViews(); dv.setInt32(ep, -1, true); }
    return pion_bytes_new(0n);
  }
  function pion_world_fs_lstat(_w, _p, okOut) {
    const op = pNum(okOut);
    if (op) { syncViews(); dv.setInt32(op, 0, true); }
    return makePionStr("");
  }
  function pion_world_fs_readlink(_w, _p, okOut) {
    const op = pNum(okOut);
    if (op) { syncViews(); dv.setInt32(op, 0, true); }
    return makePionStr("");
  }
  function pion_world_fs_symlink(_w, _t, _l) { return 0; }
  function pion_world_fs_chmod(_w, _p, _m) { return 0; }
  function pion_world_fs_read_range_nofollow(_w, _p, _o, _l, _e, okOut) {
    const op = pNum(okOut);
    if (op) { syncViews(); dv.setInt32(op, 0, true); }
    return pion_bytes_new(0n);
  }

  // --- Raw Pointer FFI ---
  function pion_ptr_alloc(bytes) { return pBig(rawAllocZero(Number(bytes))); }
  function pion_ptr_free(p) { rawFree(pNum(p)); }
  function pion_ptr_offset(p, off) { const bp = BigInt(p); return bp === 0n ? 0n : BigInt.asIntN(64, bp + BigInt(off)); }
  function pion_ptr_read_ptr(p, off) { syncViews(); return dv.getBigInt64(pNum(p) + Number(off), true); }
  function pion_ptr_write_ptr(p, off, v) { syncViews(); dv.setBigInt64(pNum(p) + Number(off), BigInt(v), true); }
  function pion_ptr_read_u8(p, off) { syncViews(); return u8[pNum(p) + Number(off)]; }
  function pion_ptr_write_u8(p, off, v) { syncViews(); u8[pNum(p) + Number(off)] = v & 0xff; }
  function pion_ptr_read_i32(p, off) { syncViews(); return dv.getInt32(pNum(p) + Number(off), true); }
  function pion_ptr_write_i32(p, off, v) { syncViews(); dv.setInt32(pNum(p) + Number(off), v | 0, true); }
  function pion_ptr_read_i64(p, off) { syncViews(); return dv.getBigInt64(pNum(p) + Number(off), true); }
  function pion_ptr_write_i64(p, off, v) { syncViews(); dv.setBigInt64(pNum(p) + Number(off), BigInt(v), true); }
  function pion_cstr_to_str(cstr) { return makePionStr(readCStr(cstr)); }


  // Portable SIMD Vector & INT8 Matvec Primitives (P75-B)
  function simdSlice(obj, isBytes, stride, off, need) {
    syncViews();
    const p = pNum(obj);
    if (!p) pion_panic_oob(BigInt(off) + BigInt(need), 0n);
    const len = dv.getBigInt64(p, true);
    let dp;
    if (isBytes) {
      dp = Number(dv.getBigInt64(p + 16, true));
    } else {
      if (dv.getInt32(p + 20, true) !== stride) pion_panic_oob(-1n, len);
      dp = Number(dv.getBigInt64(p + 24, true));
    }
    const offB = BigInt(off), needB = BigInt(need);
    if (offB < 0n || needB < 0n || offB > len || needB > len - offB) {
      pion_panic_oob(offB + needB, len);
    }
    return needB === 0n ? 0 : dp + off * stride;
  }
  function pion_simd_i8_dot(a, isBytes, aOff, b, bOff, len) {
    const pa = simdSlice(a, isBytes, 1, aOff, len);
    const pb = simdSlice(b, 0, 1, bOff, len);
    let sum = 0;
    for (let k = 0; k < len; k++) {
      const va = (u8[pa + k] << 24) >> 24;
      const vb = (u8[pb + k] << 24) >> 24;
      sum = (sum + Math.imul(va, vb)) | 0;
    }
    return sum;
  }
  function pion_simd_i8_mv(out, outOff, w, isBytes, wOff, x, xOff, sc, sOff, xScale, rows, cols) {
    const po = simdSlice(out, 0, 4, outOff, rows);
    const px = simdSlice(x, 0, 1, xOff, cols);
    const pw = simdSlice(w, isBytes, 1, wOff, BigInt(rows) * BigInt(cols));
    const ps = simdSlice(sc, 0, 4, sOff, rows);
    for (let r = 0; r < rows; r++) {
      let sum = 0;
      const wr = pw + r * cols;
      for (let k = 0; k < cols; k++) {
        const vw = (u8[wr + k] << 24) >> 24;
        const vx = (u8[px + k] << 24) >> 24;
        sum = (sum + Math.imul(vw, vx)) | 0;
      }
      const s = Math.fround(dv.getFloat32(ps + r * 4, true) * xScale);
      dv.setFloat32(po + r * 4, Math.fround(Math.fround(sum) * s), true);
    }
  }
  function pion_simd_f32(op, dst, dOff, a, aOff, b, bOff, alpha, len) {
    const pd = simdSlice(dst, 0, 4, dOff, len);
    const pa = simdSlice(a, 0, 4, aOff, len);
    const pb = (op === 2 || op === 3 || op >= 5) ? simdSlice(b, 0, 4, bOff, len) : 0;
    let sum = 0;
    for (let i = 0; i < len; i++) {
      const o = pd + i * 4, oa = pa + i * 4, ob = pb + i * 4;
      if (op === 0) sum = Math.fround(sum + Math.fround(dv.getFloat32(o, true) * dv.getFloat32(oa, true)));
      else if (op === 1) dv.setFloat32(o, Math.fround(dv.getFloat32(o, true) + Math.fround(alpha * dv.getFloat32(oa, true))), true);
      else if (op === 2) dv.setFloat32(o, Math.fround(dv.getFloat32(oa, true) * dv.getFloat32(ob, true)), true);
      else if (op === 3) dv.setFloat32(o, Math.fround(dv.getFloat32(oa, true) + dv.getFloat32(ob, true)), true);
      else if (op === 4) dv.setFloat32(o, Math.fround(dv.getFloat32(oa, true) * alpha), true);
      else {
        const v = op === 5
          ? Math.fround(dv.getFloat32(o, true) * dv.getFloat32(oa, true))
          : Math.fround(dv.getFloat32(o, true) + Math.fround(alpha * dv.getFloat32(oa, true)));
        dv.setFloat32(o, v, true);
        sum = Math.fround(sum + Math.fround(v * dv.getFloat32(ob, true)));
      }
    }
    return Math.fround(sum);
  }

  const imports = {
    pion_rt: {
      __pion_rt_abi_v6: () => {},
      pion_cur_tid, pion_alloc, pion_alloc_uninit,
      pion_rc_inc, pion_rc_dec, pion_rc_dec_slow, pion_rc_freeze, pion_rc_immortalize,
      pion_rt_trim: () => {},
      pion_rt_trim_thread: () => {},
      pion_rt_allocator_stats: (out, count) => {
        const p = pNum(out);
        const n = Number(count);
        if (!p || n <= 0) return;
        syncViews();
        for (let i = 0; i < n; i++) dv.setBigInt64(p + i * 8, 0n, true);
      },
      pion_rt_budget_counters: (out, count) => {
        const p = pNum(out);
        const n = Number(count);
        if (p && n > 0) {
          syncViews();
          for (let i = 0; i < n; i++) dv.setBigInt64(p + i * 8, 0n, true);
        }
        return 0;
      },
      pion_rt_allocator_slab_classes: () => 0,
      pion_rt_allocator_slab_sample: () => 0,
      pion_panic, pion_panic_oob, pion_debug_assert,

      // Math & C libm functions emitted directly by qbe.pion
      pion_math_sqrt, pion_math_abs, pion_math_floor, pion_math_ceil,
      pion_math_sin, pion_math_cos, pion_math_pow,
      sqrt: Math.sqrt, cbrt: Math.cbrt, fabs: Math.abs, floor: Math.floor, ceil: Math.ceil,
      round: c99Round,
      trunc: Math.trunc, sin: Math.sin, cos: Math.cos, tan: Math.tan,
      asin: Math.asin, acos: Math.acos, atan: Math.atan, pow: c99Pow,
      atan2: Math.atan2, log: Math.log, log1p: Math.log1p, exp: Math.exp, fmod: (a, b) => a % b,
      roundf: (x) => Math.fround(c99Round(Math.fround(x))),
      truncf: (x) => Math.fround(Math.trunc(x)),
      floorf: (x) => Math.fround(Math.floor(x)),
      ceilf: (x) => Math.fround(Math.ceil(x)),
      fabsf: (x) => Math.fround(Math.abs(x)),
      sqrtf: (x) => Math.fround(Math.sqrt(x)),
      cbrtf: (x) => Math.fround(Math.cbrt(x)),
      powf: (x, y) => Math.fround(c99Pow(x, y)),
      expf: (x) => Math.fround(Math.exp(x)),
      logf: (x) => Math.fround(Math.log(x)),
      sinf: (x) => Math.fround(Math.sin(x)),
      cosf: (x) => Math.fround(Math.cos(x)),
      tanf: (x) => Math.fround(Math.tan(x)),
      atan2f: (y, x) => Math.fround(Math.atan2(y, x)),
      asinf: (x) => Math.fround(Math.asin(x)),
      acosf: (x) => Math.fround(Math.acos(x)),
      atanf: (x) => Math.fround(Math.atan(x)),

      // String
      pion_str_from_cstr, pion_str_len, pion_str_byte_at,
      pion_str_concat, pion_str_concat_n, pion_str_eq, pion_str_cmp,
      pion_str_slice, pion_int_to_str, pion_uint64_to_str,
      pion_double_to_str, pion_float_to_str,
      pion_str_to_int, pion_str_to_double, pion_str_slice_to_double,
      pion_str_starts_with, pion_str_ends_with, pion_str_contains,
      pion_str_index_of, pion_str_trim, pion_str_split, pion_str_replace,
      pion_str_to_bytes, pion_bytes_to_str,

      // Bytes
      pion_bytes_new, pion_bytes_len, pion_bytes_get, pion_bytes_set,
      pion_bytes_slice, pion_bytes_concat, pion_bytes_from_ptr, pion_bytes_to_imm, pion_bytes_take_imm, pion_bytes_copy_to_ptr, pion_bytes_blit,

      // StringBuilder
      pion_strbuf_new, pion_strbuf_push_str, pion_strbuf_push_slice, pion_strbuf_push_byte,
      pion_strbuf_push_char, pion_strbuf_push_int, pion_strbuf_push_double, pion_strbuf_reset, pion_strbuf_to_str,
      pion_strbuf_to_bytes, pion_strbuf_take_bytes, pion_strbuf_push_buf,

      // Array
      pion_arr_new, pion_arr_len, pion_arr_push, pion_arr_push_owned, pion_arr_push_flat_grow,
      pion_arr_get, pion_arr_set, pion_arr_pop, pion_arr_copy, pion_arr_take_imm, pion_arr_extend,
      pion_arr_clear, pion_arr_truncate, pion_arr_reverse, pion_arr_join,
      pion_arr_sort_int, pion_arr_sort_str,
      pion_simd_i8_dot, pion_simd_i8_mv, pion_simd_f32,

      // Map
      pion_map_new, pion_map_new_int, pion_map_len, pion_map_set,
      pion_map_has, pion_map_get, pion_map_try_get, pion_map_remove,
      pion_map_clear, pion_map_copy, pion_map_keys,

      // Concurrency
      pion_scope_begin, pion_scope_spawn, pion_scope_end,
      pion_chan_new, pion_chan_send, pion_chan_try_send, pion_chan_recv, pion_chan_recv_timeout, pion_chan_try_drain, pion_chan_close,
      pion_tcp_shutdown_write: () => -1,
      pion_tcp_write_buf_nb: () => -1,
      pion_poll_wakeup_open: () => -1n,
      pion_poll_wakeup_signal: () => 0,
      pion_poll_wakeup_drain: () => -1,
      pion_poll_wakeup_close: () => {},
      pion_net_last_errno: () => 0,
      pion_mutex_new, pion_mutex_lock, pion_mutex_set, pion_mutex_set_and_unlock, pion_mutex_unlock,
      pion_atomic_new, pion_atomic_load, pion_atomic_store, pion_atomic_fetch_add,

      // World
      pion_world_init, pion_world_argc, pion_world_argv, pion_world_args,
      pion_world_print, pion_world_println, pion_world_eprintln,
      pion_world_read_line, pion_world_clock_ms, pion_world_env_get,
      pion_clock_monotonic_us, pion_fs_mmap_ro, pion_fs_write_atomic_bytes,
      pion_world_fs_read, pion_world_fs_read_strict, pion_world_fs_write, pion_world_fs_read_bytes,
      pion_world_fs_write_bytes, pion_world_fs_append, pion_world_fs_mtime_ms,
      pion_world_fs_exists, pion_world_fs_is_dir, pion_world_fs_mkdir_p,
      pion_world_fs_list_dir, pion_world_fs_remove, pion_world_fs_remove_strict, pion_world_fs_rename,
      pion_world_fs_size, pion_world_fs_lstat, pion_world_fs_readlink,
      pion_world_fs_symlink, pion_world_fs_chmod, pion_world_fs_read_range_nofollow,
      pion_world_exec, pion_world_exec_capture, pion_world_exec_capture_bytes,
      pion_sha256_hex,

      // Raw pointers
      pion_ptr_alloc, pion_ptr_free, pion_ptr_offset,
      pion_ptr_read_ptr, pion_ptr_write_ptr,
      pion_ptr_read_u8, pion_ptr_write_u8,
      pion_ptr_read_i32, pion_ptr_write_i32,
      pion_ptr_read_i64, pion_ptr_write_i64,
      pion_cstr_to_str,

      // Standard libc no-op stubs
      fflush: () => 0,

      // Profiler window control (optional imports, zero impact on unprofiled modules)
      pion_prof_pause: () => { if (prof) prof.pause(); },
      pion_prof_resume: () => { if (prof) prof.resume(); },
      pion_prof_reset: () => { if (prof) prof.reset(); },
    },
  };

  if (exportsObj) bindExports(exportsObj);

  function flushProfile() {
    if (prof) prof.flush(memory ? memory.buffer.byteLength : 0);
  }

  return {
    imports,
    bindExports,
    flushProfile,
    getStdout: () => stdoutChunks.join(""),
    getStderr: () => stderrChunks.join(""),
  };
}

const SYNC_INSTANTIATE_LIMIT = 8 * 1024 * 1024;

export function runWasmBytesSync(wasmBytes, args = [], options = {}) {
  const rt = createPionRuntime({ ...options, args, wasmBytes });
  const mod = new WebAssembly.Module(wasmBytes);
  const instance = new WebAssembly.Instance(mod, rt.imports);
  rt.bindExports(instance.exports);
  const mainFn = instance.exports.main || instance.exports._start || instance.exports.pion_main;
  if (typeof mainFn !== "function") {
    throw new Error("Wasm module does not export main()");
  }
  let rc;
  try {
    rc = mainFn(args.length | 0, 0n);
  } finally {
    rt.flushProfile();
  }
  return { exitCode: typeof rc === "number" ? rc : 0, runtime: rt, instance };
}

export async function runWasmBytes(wasmBytes, args = [], options = {}) {
  if (IS_NODE_ENV && wasmBytes && wasmBytes.byteLength <= SYNC_INSTANTIATE_LIMIT) {
    return runWasmBytesSync(wasmBytes, args, options);
  }
  const rt = createPionRuntime({ ...options, args, wasmBytes });
  const { instance } = await WebAssembly.instantiate(wasmBytes, rt.imports);
  rt.bindExports(instance.exports);
  const mainFn = instance.exports.main || instance.exports._start || instance.exports.pion_main;
  if (typeof mainFn !== "function") {
    throw new Error("Wasm module does not export main()");
  }
  let rc;
  try {
    rc = mainFn(args.length | 0, 0n);
  } finally {
    rt.flushProfile();
  }
  return { exitCode: typeof rc === "number" ? rc : 0, runtime: rt, instance };
}

export async function runWasmFile(wasmPath, args = [], options = {}) {
  const fs = options.fs || getBuiltin("node:fs") || (await import("node:fs"));
  const wasmBytes = fs.readFileSync(wasmPath);
  if (HAS_GET_BUILTIN) {
    return runWasmBytes(wasmBytes, args, { fs, ...options });
  }
  const crypto = options.crypto || (await import("node:crypto"));
  let inspector = options.inspector || null;
  if (!inspector && IS_NODE_ENV && process.env && process.env.PION_PROF_CPU_OUT) {
    try {
      inspector = await import("node:inspector");
    } catch {}
  }
  return runWasmBytes(wasmBytes, args, { fs, crypto, inspector, ...options });
}

// Internal `pionc test --target wasm32` batch protocol (not a user CLI):
//   node pion_wasm_rt.mjs --pion-test-batch <token> <module.wasm> <idx>...
//   node pion_wasm_rt.mjs --pion-test-batch-timed <token> <module.wasm> <idx>...
// Compiles the module once, then runs every `<idx>` in a brand-new runtime +
// `WebAssembly.Instance` (fresh linear memory, globals and data segments) with
// the same argv as `node pion_wasm_rt.mjs <module.wasm> <idx>`. Each test's
// stdout/stderr is captured (in emission order) instead of written, and one
// receipt line per test is written to stdout right after it finishes:
//   <token>\t<idx>\t<exit code>\t<chunks>\n
// or in timed mode (`--pion-test-batch-timed`):
//   <token>\t<idx>\t<exit code>\t<durUs>\t<chunks>\n
// where `<chunks>` is a comma-separated list of `o<hex>` (stdout bytes) and
// `e<hex>` (one stderr line, without its newline). A thrown error or trap
// (panic, `unreachable`, OOB, stack overflow) is exit code 1 with its stack as
// a final `e` chunk. Tests that never get a receipt (the process died) are
// re-run one by one by `pionc`.
export async function runPionTestBatch(argv, fs, timed = false) {
  const [token, wasmPath, ...idxs] = argv;
  if (!token || !wasmPath) {
    process.stderr.write(
      `usage: node pion_wasm_rt.mjs ${timed ? "--pion-test-batch-timed" : "--pion-test-batch"} <token> <module.wasm> <idx>...\n`,
    );
    return 2;
  }
  const wasmBytes = fs.readFileSync(wasmPath);
  // Same host modules as `runWasmFile` gives the per-test runner.
  const crypto = HAS_GET_BUILTIN ? undefined : await import("node:crypto");
  const mod = await WebAssembly.compile(wasmBytes);
  const hex = (s) => Buffer.from(s, "utf8").toString("hex");
  for (const idx of idxs) {
    const chunks = [];
    const out = (s) => { if (s.length > 0) chunks.push("o" + hex(s)); };
    const args = [wasmPath, idx];
    let code;
    const t0 = timed ? process.hrtime.bigint() : 0n;
    try {
      const rt = createPionRuntime({
        fs, crypto, args, wasmBytes,
        print: out,
        println: (s) => out(s + "\n"),
        eprintln: (s) => { chunks.push("e" + hex(s)); },
      });
      const instance = await WebAssembly.instantiate(mod, rt.imports);
      rt.bindExports(instance.exports);
      const mainFn = instance.exports.main || instance.exports._start || instance.exports.pion_main;
      if (typeof mainFn !== "function") throw new Error("Wasm module does not export main()");
      const rc = mainFn(args.length | 0, 0n);
      code = typeof rc === "number" ? rc | 0 : 0;
    } catch (err) {
      chunks.push("e" + hex(err && err.stack ? err.stack : String(err)));
      code = 1;
    }
    if (timed) {
      const dt = process.hrtime.bigint() - t0;
      const durUs = dt > 0n ? Number(dt / 1000n) : 0;
      process.stdout.write(`${token}\t${idx}\t${code}\t${durUs}\t${chunks.join(",")}\n`);
    } else {
      process.stdout.write(`${token}\t${idx}\t${code}\t${chunks.join(",")}\n`);
    }
  }
  return 0;
}

// Internal multi-module batch runner (not a user CLI):
//   node pion_wasm_rt.mjs --pion-run-batch <token>
// Reads one JSON object per line from stdin: {"wasm":"<path>","args":[...]}
// Caches compiled WebAssembly.Module by (path, size, mtimeMs) while giving
// every entry a fresh createPionRuntime + WebAssembly.Instance (fresh linear
// memory, globals and data segments). Emits one receipt line per entry:
//   <token>\t<index>\t<exit code>\t<chunks>\n
// using the same `o<hex>` / `e<hex>` chunk encoding as `--pion-test-batch`.
export async function runPionRunBatch(argv, fs) {
  const [token] = argv;
  if (!token) {
    process.stderr.write("usage: node pion_wasm_rt.mjs --pion-run-batch <token>\n");
    return 2;
  }
  const crypto = HAS_GET_BUILTIN ? undefined : await import("node:crypto");
  const raw = fs.readFileSync(0, "utf8");
  const lines = raw.split(/\r?\n/).filter((l) => l.length > 0);
  const modCache = new Map();
  const hex = (s) => Buffer.from(s, "utf8").toString("hex");
  for (let i = 0; i < lines.length; i++) {
    const chunks = [];
    const out = (s) => { if (s.length > 0) chunks.push("o" + hex(s)); };
    let code = 1;
    try {
      const spec = JSON.parse(lines[i]);
      const wasmPath = spec.wasm;
      const args = [wasmPath, ...(Array.isArray(spec.args) ? spec.args : [])];
      const st = fs.statSync(wasmPath);
      const cacheKey = `${wasmPath}\0${st.size}\0${st.mtimeMs}`;
      let entry = modCache.get(cacheKey);
      if (!entry) {
        const wasmBytes = fs.readFileSync(wasmPath);
        const mod = await WebAssembly.compile(wasmBytes);
        entry = { wasmBytes, mod };
        modCache.set(cacheKey, entry);
      }
      const rt = createPionRuntime({
        fs, crypto, args, wasmBytes: entry.wasmBytes,
        print: out,
        println: (s) => out(s + "\n"),
        eprintln: (s) => { chunks.push("e" + hex(s)); },
      });
      const instance = await WebAssembly.instantiate(entry.mod, rt.imports);
      rt.bindExports(instance.exports);
      const mainFn = instance.exports.main || instance.exports._start || instance.exports.pion_main;
      if (typeof mainFn !== "function") throw new Error("Wasm module does not export main()");
      const rc = mainFn(args.length | 0, 0n);
      code = typeof rc === "number" ? rc | 0 : 0;
    } catch (err) {
      chunks.push("e" + hex(err && err.stack ? err.stack : String(err)));
      code = 1;
    }
    process.stdout.write(`${token}\t${i}\t${code}\t${chunks.join(",")}\n`);
  }
  return 0;
}

// In eval/print mode argv[1] is user data, even when it names this module.
// Older Node versions lack import.meta.main, so check interpreter flags there.
function isNodeEvalInvocation(execArgv) {
  if (!Array.isArray(execArgv)) return false;
  const takesValue = new Set([
    "-r", "--require", "--import", "--loader", "--experimental-loader",
    "-C", "--conditions", "--input-type", "--title", "--redirect-warnings",
    "--diagnostic-dir", "--env-file", "--env-file-if-exists",
  ]);
  for (let i = 0; i < execArgv.length; i++) {
    const arg = execArgv[i];
    if (arg === "--") break;
    if (takesValue.has(arg)) {
      i++;
      continue;
    }
    if (/^--(?:eval|print)(?:=|$)/.test(arg) || /^-[a-zA-Z]*[ep][a-zA-Z]*$/.test(arg)) return true;
  }
  return false;
}
