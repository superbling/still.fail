//! Zero-WASI `#![no_std]` Rust template for `monoid-plugin-v1` `provider.runtime` (`http_sse`) adapters.
//!
//! Exports:
//! - `monoid_plugin_abi() -> i32`
//! - `monoid_plugin_init(ptr: i32, len: i32) -> i64`
//! - `monoid_plugin_invoke(op: i32, ptr: i32, len: i32) -> i64`
//! - `pion_plugin_alloc(size: i32) -> i32`
//! - `pion_plugin_free(ptr: i32)`
//!
//! Supports `http_sse` with both `sse` (`"<event>\t<data>"`) and `ndjson` (raw JSON line) framing in a
//! resident Wasm linear memory instance with zero external imports.
//!
//! Large `> 32 KiB` JSON string values arrive as session-unique `$monoid_blob:<nonce>:<seq>$`
//! placeholders on `OP_RUNTIME_CHUNK_RAW`. Forward them verbatim inside the same call's
//! `runtime_emit` event; never store them across calls or send them to HTTP requests.

#![no_std]

extern crate alloc;

use alloc::collections::BTreeMap;
use alloc::string::String;
use alloc::vec;
use alloc::vec::Vec;
use core::alloc::{GlobalAlloc, Layout};
use core::arch::wasm32;
use core::fmt::Write;
use core::panic::PanicInfo;
use core::ptr;
use core::str;

// --- Constants matching `plugin_proto` ---

const ABI_VERSION: i32 = 1;
const OP_ASYNC_COMPLETE: i32 = 0x00FF;
const OP_RUNTIME_OPEN: i32 = 0x0901;
const OP_RUNTIME_TURN_START: i32 = 0x0902;
const OP_RUNTIME_STEER: i32 = 0x0903;
const OP_RUNTIME_CANCEL: i32 = 0x0904;
const OP_RUNTIME_COMPACT: i32 = 0x0905;
const OP_RUNTIME_CLOSE: i32 = 0x0906;
const OP_RUNTIME_CHUNK_RAW: i32 = 0x0907;
const OP_RUNTIME_CHUNK_BATCH: i32 = 0x0908;
const OP_RUNTIME_STREAM_EOF: i32 = 0x0909;
const OP_RUNTIME_TIMER: i32 = 0x090A;

const HDR_SIZE: usize = 8;
const MIN_BLOCK: usize = 16;
const PAGE_BYTES: usize = 65536;
const DEFAULT_ENDPOINT: &str = "https://runtime.example.com/v1/stream";

// --- Coalescing free-list global allocator (zero leaks across resident turns) ---

struct FreeListAlloc;

static mut FREE_HEAD: usize = 0;

#[inline]
fn align_up(v: usize, align: usize) -> usize {
    (v + align - 1) & !(align - 1)
}

unsafe fn insert_free(base: usize, total: usize) {
    let mut prev: usize = 0;
    let mut cur = FREE_HEAD;
    while cur != 0 && cur < base {
        prev = cur;
        cur = *(cur.wrapping_add(4) as *const u32) as usize;
    }
    let start = base;
    let mut size = total;
    // Coalesce with next block if contiguous.
    if cur != 0 && start + size == cur {
        let cur_size = *(cur as *const u32) as usize;
        let cur_next = *(cur.wrapping_add(4) as *const u32) as usize;
        size += cur_size;
        cur = cur_next;
    }
    // Coalesce with previous block if contiguous.
    if prev != 0 {
        let prev_size = *(prev as *const u32) as usize;
        if prev + prev_size == start {
            *(prev as *mut u32) = (prev_size + size) as u32;
            *(prev.wrapping_add(4) as *mut u32) = cur as u32;
            return;
        }
    }
    *(start as *mut u32) = size as u32;
    *(start.wrapping_add(4) as *mut u32) = cur as u32;
    if prev == 0 {
        FREE_HEAD = start;
    } else {
        *(prev.wrapping_add(4) as *mut u32) = start as u32;
    }
}

unsafe fn grow_heap(min_bytes: usize) -> bool {
    let pages = align_up(min_bytes, PAGE_BYTES) / PAGE_BYTES;
    let old = wasm32::memory_grow(0, pages);
    if old == usize::MAX {
        return false;
    }
    insert_free(old * PAGE_BYTES, pages * PAGE_BYTES);
    true
}

unsafe impl GlobalAlloc for FreeListAlloc {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        let align = layout.align().max(8);
        let payload = align_up(layout.size().max(8), 8);
        let need = align_up(payload + HDR_SIZE + if align > 8 { align } else { 0 }, 8).max(MIN_BLOCK);
        loop {
            let mut prev: usize = 0;
            let mut cur = FREE_HEAD;
            while cur != 0 {
                let blk_size = *(cur as *const u32) as usize;
                let blk_next = *(cur.wrapping_add(4) as *const u32) as usize;
                let data_start = align_up(cur + HDR_SIZE, align);
                let front_pad = data_start - cur;
                let alloc_end = data_start + payload;
                if cur + blk_size >= alloc_end {
                    // Allocate whole block if remainder would be smaller than MIN_BLOCK.
                    let rem = (cur + blk_size) - alloc_end;
                    let used_end = if rem >= MIN_BLOCK {
                        let rem_start = alloc_end;
                        *(rem_start as *mut u32) = rem as u32;
                        *(rem_start.wrapping_add(4) as *mut u32) = blk_next as u32;
                        if prev == 0 {
                            FREE_HEAD = rem_start;
                        } else {
                            *(prev.wrapping_add(4) as *mut u32) = rem_start as u32;
                        }
                        alloc_end
                    } else {
                        if prev == 0 {
                            FREE_HEAD = blk_next;
                        } else {
                            *(prev.wrapping_add(4) as *mut u32) = blk_next as u32;
                        }
                        cur + blk_size
                    };
                    let total = used_end - cur;
                    *((data_start - 8) as *mut u32) = total as u32;
                    *((data_start - 4) as *mut u32) = front_pad as u32;
                    return data_start as *mut u8;
                }
                prev = cur;
                cur = blk_next;
            }
            if !grow_heap(need) {
                return ptr::null_mut();
            }
        }
    }

    unsafe fn dealloc(&self, ptr: *mut u8, _layout: Layout) {
        if ptr.is_null() {
            return;
        }
        let addr = ptr as usize;
        let total = *((addr - 8) as *const u32) as usize;
        let back = *((addr - 4) as *const u32) as usize;
        let base = addr - back;
        insert_free(base, total);
    }
}

#[global_allocator]
static ALLOCATOR: FreeListAlloc = FreeListAlloc;

#[panic_handler]
fn panic(_info: &PanicInfo) -> ! {
    wasm32::unreachable()
}

// --- Host linear-memory ABI (header-only slicing) ---

#[no_mangle]
pub extern "C" fn pion_plugin_alloc(n: i32) -> i32 {
    let size = (n.max(0) as usize).max(1);
    let total = HDR_SIZE + size;
    let layout = match Layout::from_size_align(total, 8) {
        Ok(l) => l,
        Err(_) => return 0,
    };
    unsafe {
        let base = ALLOCATOR.alloc(layout);
        if base.is_null() {
            return 0;
        }
        *(base as *mut u64) = total as u64;
        base.add(HDR_SIZE) as i32
    }
}

#[no_mangle]
pub extern "C" fn pion_plugin_free(ptr: i32) {
    if (ptr as usize) < HDR_SIZE {
        return;
    }
    unsafe {
        let base = (ptr as usize - HDR_SIZE) as *mut u8;
        let total = *(base as *const u64) as usize;
        if let Ok(layout) = Layout::from_size_align(total, 8) {
            ALLOCATOR.dealloc(base, layout);
        }
    }
}

fn take_request(p: i32, n: i32) -> String {
    if n <= 0 || p == 0 {
        if p != 0 {
            pion_plugin_free(p);
        }
        return String::new();
    }
    let slice = unsafe { core::slice::from_raw_parts(p as usize as *const u8, n as usize) };
    let out = String::from_utf8_lossy(slice).into_owned();
    pion_plugin_free(p);
    out
}

fn give_answer(s: &str) -> i64 {
    let b = s.as_bytes();
    let p = pion_plugin_alloc(b.len() as i32);
    if !b.is_empty() {
        if p == 0 {
            wasm32::unreachable();
        }
        unsafe {
            ptr::copy_nonoverlapping(b.as_ptr(), p as usize as *mut u8, b.len());
        }
    }
    (((p as u32) as u64) << 32 | (b.len() as u32 as u64)) as i64
}

// --- Session state (resident in linear memory across frames) ---

struct Session {
    session_id: String,
    model: String,
    endpoint: String,
    secret_ref: String,
    turn_id: String,
    turn_ended: bool,
    saw_turn_event: bool,
    is_sse: bool,
    active_stream: i64,
    tools: BTreeMap<String, String>,
}

static mut SESSION: Option<Session> = None;

fn state() -> &'static mut Session {
    unsafe {
        let slot = core::ptr::addr_of_mut!(SESSION);
        if (*slot).is_none() {
            *slot = Some(Session {
                session_id: String::new(),
                model: String::new(),
                endpoint: String::new(),
                secret_ref: String::new(),
                turn_id: String::new(),
                turn_ended: false,
                saw_turn_event: false,
                is_sse: true,
                active_stream: 0,
                tools: BTreeMap::new(),
            });
        }
        (*slot).as_mut().unwrap()
    }
}

fn reset_session() -> &'static mut Session {
    unsafe {
        let slot = core::ptr::addr_of_mut!(SESSION);
        *slot = Some(Session {
            session_id: String::new(),
            model: String::new(),
            endpoint: String::new(),
            secret_ref: String::new(),
            turn_id: String::new(),
            turn_ended: false,
            saw_turn_event: false,
            is_sse: true,
            active_stream: 0,
            tools: BTreeMap::new(),
        });
        (*slot).as_mut().unwrap()
    }
}

// --- Strict RFC-8259 float-free JSON parser + writer ---

#[derive(Clone)]
enum JVal {
    Null,
    Bool(bool),
    Int(i64),
    Num(String),
    Str(String),
    Arr(Vec<JVal>),
    Obj(Vec<(String, JVal)>),
}

struct Parser<'a> {
    b: &'a [u8],
    i: usize,
}

impl<'a> Parser<'a> {
    fn new(s: &'a str) -> Self {
        Self { b: s.as_bytes(), i: 0 }
    }
    fn skip_ws(&mut self) {
        while self.i < self.b.len() {
            match self.b[self.i] {
                b' ' | b'\t' | b'\r' | b'\n' => self.i += 1,
                _ => break,
            }
        }
    }
    fn parse_hex4(&mut self) -> Result<u16, &'static str> {
        if self.i + 4 > self.b.len() {
            return Err("bad u");
        }
        let mut v: u16 = 0;
        for k in 0..4 {
            let c = self.b[self.i + k];
            let d = match c {
                b'0'..=b'9' => (c - b'0') as u16,
                b'a'..=b'f' => (c - b'a' + 10) as u16,
                b'A'..=b'F' => (c - b'A' + 10) as u16,
                _ => return Err("bad u"),
            };
            v = (v << 4) | d;
        }
        self.i += 4;
        Ok(v)
    }
    fn parse_str(&mut self) -> Result<String, &'static str> {
        self.i += 1;
        let start = self.i;
        while self.i < self.b.len() {
            let c = self.b[self.i];
            if c == b'"' {
                let s = str::from_utf8(&self.b[start..self.i]).map_err(|_| "utf8")?;
                self.i += 1;
                return Ok(String::from(s));
            }
            if c == b'\\' || c < 0x20 {
                break;
            }
            self.i += 1;
        }
        let mut out = String::with_capacity(self.i - start + 16);
        if self.i > start {
            out.push_str(str::from_utf8(&self.b[start..self.i]).map_err(|_| "utf8")?);
        }
        while self.i < self.b.len() {
            let c = self.b[self.i];
            if c == b'"' {
                self.i += 1;
                return Ok(out);
            }
            if c < 0x20 {
                return Err("ctrl");
            }
            if c == b'\\' {
                self.i += 1;
                if self.i >= self.b.len() {
                    return Err("eof esc");
                }
                let esc = self.b[self.i];
                self.i += 1;
                match esc {
                    b'"' => out.push('"'),
                    b'\\' => out.push('\\'),
                    b'/' => out.push('/'),
                    b'b' => out.push('\u{0008}'),
                    b'f' => out.push('\u{000c}'),
                    b'n' => out.push('\n'),
                    b'r' => out.push('\r'),
                    b't' => out.push('\t'),
                    b'u' => {
                        let hi = self.parse_hex4()?;
                        if (0xD800..=0xDBFF).contains(&hi) {
                            if self.i + 2 > self.b.len() || self.b[self.i] != b'\\' || self.b[self.i + 1] != b'u' {
                                return Err("surrogate");
                            }
                            self.i += 2;
                            let lo = self.parse_hex4()?;
                            if !(0xDC00..=0xDFFF).contains(&lo) {
                                return Err("surrogate");
                            }
                            let cp = 0x10000 + (((hi - 0xD800) as u32) << 10) + ((lo - 0xDC00) as u32);
                            out.push(char::from_u32(cp).ok_or("surrogate")?);
                        } else if let Some(ch) = char::from_u32(hi as u32) {
                            out.push(ch);
                        } else {
                            return Err("surrogate");
                        }
                    }
                    _ => return Err("bad esc"),
                }
            } else {
                let seg = self.i;
                while self.i < self.b.len()
                    && self.b[self.i] != b'"'
                    && self.b[self.i] != b'\\'
                    && self.b[self.i] >= 0x20
                {
                    self.i += 1;
                }
                out.push_str(str::from_utf8(&self.b[seg..self.i]).map_err(|_| "utf8")?);
            }
        }
        Err("unclosed str")
    }
    fn parse_num(&mut self) -> Result<JVal, &'static str> {
        let start = self.i;
        if self.i < self.b.len() && self.b[self.i] == b'-' {
            self.i += 1;
        }
        if self.i >= self.b.len() {
            return Err("num");
        }
        match self.b[self.i] {
            b'0' => {
                self.i += 1;
            }
            b'1'..=b'9' => {
                self.i += 1;
                while self.i < self.b.len() && self.b[self.i].is_ascii_digit() {
                    self.i += 1;
                }
            }
            _ => return Err("num"),
        }
        let mut is_float = false;
        if self.i < self.b.len() && self.b[self.i] == b'.' {
            is_float = true;
            self.i += 1;
            let frac_start = self.i;
            while self.i < self.b.len() && self.b[self.i].is_ascii_digit() {
                self.i += 1;
            }
            if self.i == frac_start {
                return Err("num");
            }
        }
        if self.i < self.b.len() && (self.b[self.i] == b'e' || self.b[self.i] == b'E') {
            is_float = true;
            self.i += 1;
            if self.i < self.b.len() && (self.b[self.i] == b'+' || self.b[self.i] == b'-') {
                self.i += 1;
            }
            let exp_start = self.i;
            while self.i < self.b.len() && self.b[self.i].is_ascii_digit() {
                self.i += 1;
            }
            if self.i == exp_start {
                return Err("num");
            }
        }
        let s = str::from_utf8(&self.b[start..self.i]).map_err(|_| "num")?;
        if !is_float {
            if let Ok(v) = s.parse::<i64>() {
                return Ok(JVal::Int(v));
            }
        }
        Ok(JVal::Num(String::from(s)))
    }
    fn parse_val(&mut self, depth: usize) -> Result<JVal, &'static str> {
        if depth > 64 {
            return Err("depth");
        }
        self.skip_ws();
        if self.i >= self.b.len() {
            return Err("eof");
        }
        match self.b[self.i] {
            b'n' if self.b[self.i..].starts_with(b"null") => {
                self.i += 4;
                Ok(JVal::Null)
            }
            b't' if self.b[self.i..].starts_with(b"true") => {
                self.i += 4;
                Ok(JVal::Bool(true))
            }
            b'f' if self.b[self.i..].starts_with(b"false") => {
                self.i += 5;
                Ok(JVal::Bool(false))
            }
            b'"' => self.parse_str().map(JVal::Str),
            b'[' => {
                self.i += 1;
                let mut out = Vec::new();
                self.skip_ws();
                if self.i < self.b.len() && self.b[self.i] == b']' {
                    self.i += 1;
                    return Ok(JVal::Arr(out));
                }
                loop {
                    out.push(self.parse_val(depth + 1)?);
                    self.skip_ws();
                    if self.i >= self.b.len() {
                        return Err("unclosed arr");
                    }
                    match self.b[self.i] {
                        b',' => self.i += 1,
                        b']' => {
                            self.i += 1;
                            return Ok(JVal::Arr(out));
                        }
                        _ => return Err("bad arr"),
                    }
                }
            }
            b'{' => {
                self.i += 1;
                let mut out = Vec::new();
                let mut seen = BTreeMap::new();
                self.skip_ws();
                if self.i < self.b.len() && self.b[self.i] == b'}' {
                    self.i += 1;
                    return Ok(JVal::Obj(out));
                }
                loop {
                    self.skip_ws();
                    if self.i >= self.b.len() || self.b[self.i] != b'"' {
                        return Err("key str");
                    }
                    let k = self.parse_str()?;
                    if seen.insert(k.clone(), ()).is_some() {
                        return Err("dup key");
                    }
                    self.skip_ws();
                    if self.i >= self.b.len() || self.b[self.i] != b':' {
                        return Err("colon");
                    }
                    self.i += 1;
                    let v = self.parse_val(depth + 1)?;
                    out.push((k, v));
                    self.skip_ws();
                    if self.i >= self.b.len() {
                        return Err("unclosed obj");
                    }
                    match self.b[self.i] {
                        b',' => self.i += 1,
                        b'}' => {
                            self.i += 1;
                            return Ok(JVal::Obj(out));
                        }
                        _ => return Err("bad obj"),
                    }
                }
            }
            b'-' | b'0'..=b'9' => self.parse_num(),
            _ => Err("unexpected"),
        }
    }
}

fn parse_json(s: &str) -> Result<JVal, &'static str> {
    let mut p = Parser::new(s);
    let v = p.parse_val(0)?;
    p.skip_ws();
    if p.i != p.b.len() {
        return Err("trailing");
    }
    Ok(v)
}

fn write_json_str(out: &mut String, s: &str) {
    out.push('"');
    for ch in s.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => {
                let _ = write!(out, "\\u{:04x}", c as u32);
            }
            c => out.push(c),
        }
    }
    out.push('"');
}

fn write_json(out: &mut String, v: &JVal) {
    match v {
        JVal::Null => out.push_str("null"),
        JVal::Bool(b) => out.push_str(if *b { "true" } else { "false" }),
        JVal::Int(n) => {
            let _ = write!(out, "{}", n);
        }
        JVal::Num(s) => out.push_str(s),
        JVal::Str(s) => write_json_str(out, s),
        JVal::Arr(xs) => {
            out.push('[');
            for (idx, x) in xs.iter().enumerate() {
                if idx > 0 {
                    out.push(',');
                }
                write_json(out, x);
            }
            out.push(']');
        }
        JVal::Obj(fs) => {
            out.push('{');
            for (idx, (k, x)) in fs.iter().enumerate() {
                if idx > 0 {
                    out.push(',');
                }
                write_json_str(out, k);
                out.push(':');
                write_json(out, x);
            }
            out.push('}');
        }
    }
}

fn jget<'a>(v: &'a JVal, key: &str) -> Option<&'a JVal> {
    if let JVal::Obj(fs) = v {
        for (k, val) in fs {
            if k == key {
                return Some(val);
            }
        }
    }
    None
}

fn jstr_or<'a>(v: &'a JVal, key: &str, d: &'a str) -> &'a str {
    match jget(v, key) {
        Some(JVal::Str(s)) => s.as_str(),
        _ => d,
    }
}

fn jint_or(v: &JVal, key: &str, d: i64) -> i64 {
    match jget(v, key) {
        Some(JVal::Int(n)) => *n,
        _ => d,
    }
}

fn jbool_or(v: &JVal, key: &str, d: bool) -> bool {
    match jget(v, key) {
        Some(JVal::Bool(b)) => *b,
        _ => d,
    }
}

fn js(s: &str) -> JVal {
    JVal::Str(String::from(s))
}

fn obj(fs: Vec<(&str, JVal)>) -> JVal {
    JVal::Obj(fs.into_iter().map(|(k, v)| (String::from(k), v)).collect())
}

// --- Effect batch helpers ---

struct Effects {
    items: Vec<JVal>,
    next_id: i64,
}

impl Effects {
    fn new() -> Self {
        Self { items: Vec::new(), next_id: 1 }
    }
    fn id(&mut self) -> i64 {
        let id = self.next_id;
        self.next_id += 1;
        id
    }
    fn emit(&mut self, event: JVal) {
        let id = self.id();
        self.items.push(obj(vec![
            ("id", JVal::Int(id)),
            ("kind", js("runtime_emit")),
            ("event", event),
        ]));
    }
    fn emit_error(&mut self, code: &str, msg: &str) {
        self.emit(obj(vec![("type", js("error")), ("code", js(code)), ("message", js(msg))]));
    }
    fn emit_turn_ended(&mut self, s: &mut Session, tid: &str, reason: &str) {
        if tid.is_empty() || s.turn_ended {
            return;
        }
        s.turn_ended = true;
        s.tools.clear();
        if s.active_stream > 0 {
            self.stream_close(s.active_stream);
            s.active_stream = 0;
        }
        self.emit(obj(vec![
            ("type", js("turn.ended")),
            ("turnId", js(tid)),
            ("stopReason", js(reason)),
        ]));
    }
    fn stream_post_json(&mut self, url: &str, body: &JVal, secret_ref: &str) {
        let id = self.id();
        let mut body_text = String::new();
        write_json(&mut body_text, body);
        self.items.push(obj(vec![
            ("id", JVal::Int(id)),
            ("kind", js("runtime_http_stream_open")),
            ("method", js("POST")),
            ("url", js(url)),
            ("headers", JVal::Arr(vec![JVal::Arr(vec![js("Content-Type"), js("application/json")])])),
            ("body", JVal::Str(body_text)),
            ("secretRef", js(secret_ref)),
        ]));
    }
    fn stream_close(&mut self, stream: i64) {
        let id = self.id();
        self.items.push(obj(vec![
            ("id", JVal::Int(id)),
            ("kind", js("runtime_http_stream_close")),
            ("stream", JVal::Int(stream)),
        ]));
    }
    fn finish(self) -> String {
        if self.items.is_empty() {
            return done_json(JVal::Null);
        }
        pending_json(self.items, "")
    }
    fn then(self, cont: &str) -> String {
        if self.items.is_empty() {
            return done_json(JVal::Null);
        }
        pending_json(self.items, cont)
    }
}

fn done_json(data: JVal) -> String {
    let mut out = String::with_capacity(128);
    write_json(&mut out, &obj(vec![("status", js("done")), ("data", data)]));
    out
}

fn pending_json(effects: Vec<JVal>, cont: &str) -> String {
    let mut out = String::with_capacity(256);
    write_json(
        &mut out,
        &obj(vec![
            ("status", js("pending")),
            ("effects", JVal::Arr(effects)),
            ("state", js(cont)),
        ]),
    );
    out
}

fn err_json(code: &str, msg: &str) -> String {
    let mut out = String::with_capacity(128);
    write_json(
        &mut out,
        &obj(vec![("status", js("error")), ("code", js(code)), ("message", js(msg))]),
    );
    out
}

// --- Frame handler (`http_sse` with `sse` `"<event>\t<data>"` or `ndjson` raw JSON lines) ---

fn copy_int(dst: &mut Vec<(String, JVal)>, src: &JVal, key: &str) {
    if let Some(JVal::Int(n)) = jget(src, key) {
        dst.push((String::from(key), JVal::Int(*n)));
    }
}

fn handle_http_line(s: &mut Session, fx: &mut Effects, raw: &str) {
    if raw.is_empty() {
        return;
    }
    let (ev_name, data) = if s.is_sse && !raw.trim_start_matches(' ').starts_with('{') {
        match raw.find('\t') {
            Some(idx) => (&raw[..idx], &raw[idx + 1..]),
            None => ("", raw),
        }
    } else {
        ("", raw)
    };
    if data.is_empty() {
        return;
    }
    let j = match parse_json(data) {
        Ok(v) => v,
        Err(e) => {
            fx.emit_error("bad_sse_json", e);
            return;
        }
    };
    let kind = if !ev_name.is_empty() { ev_name } else { jstr_or(&j, "type", "") };
    match kind {
        "text.delta" | "text_delta" => {
            s.saw_turn_event = true;
            fx.emit(obj(vec![
                ("type", js("text_delta")),
                ("text", js(jstr_or(&j, "text", ""))),
            ]));
        }
        "thinking.delta" | "thinking_delta" => {
            s.saw_turn_event = true;
            fx.emit(obj(vec![
                ("type", js("thinking_delta")),
                ("text", js(jstr_or(&j, "text", ""))),
            ]));
        }
        "tool.start" | "tool_call" => {
            s.saw_turn_event = true;
            let cid = jstr_or(&j, "callId", "");
            let name = jstr_or(&j, "name", "");
            if !cid.is_empty() && !name.is_empty() && !name.contains("$monoid_blob:") {
                s.tools.insert(String::from(cid), String::from(name));
            }
            let mut fs = vec![
                ("type", js("tool_call")),
                ("callId", js(cid)),
                ("name", js(name)),
            ];
            if let Some(inp) = jget(&j, "input").or_else(|| jget(&j, "args")) {
                fs.push(("input", inp.clone()));
            }
            fx.emit(obj(fs));
        }
        "tool.end" | "tool_result" => {
            s.saw_turn_event = true;
            let cid = jstr_or(&j, "callId", "");
            let status = match jget(&j, "status") {
                Some(JVal::Str(st)) if !st.is_empty() => st.as_str(),
                _ => {
                    if jbool_or(&j, "isError", false) {
                        "failed"
                    } else {
                        "completed"
                    }
                }
            };
            let mut fs = vec![
                ("type", js("tool_result")),
                ("callId", js(cid)),
                ("status", js(status)),
                ("output", js(jstr_or(&j, "output", ""))),
            ];
            let ev_name = jstr_or(&j, "name", "");
            if !ev_name.is_empty() {
                fs.push(("name", js(ev_name)));
            } else if let Some(remembered) = s.tools.remove(cid) {
                fs.push(("name", JVal::Str(remembered)));
            }
            fx.emit(obj(fs));
        }
        "usage" => {
            s.saw_turn_event = true;
            let mut fs = vec![(String::from("type"), js("usage"))];
            copy_int(&mut fs, &j, "inputTokens");
            copy_int(&mut fs, &j, "outputTokens");
            copy_int(&mut fs, &j, "cachedReadTokens");
            copy_int(&mut fs, &j, "cachedWriteTokens");
            copy_int(&mut fs, &j, "totalTokens");
            copy_int(&mut fs, &j, "used");
            copy_int(&mut fs, &j, "size");
            if fs.len() > 1 {
                fx.emit(JVal::Obj(fs));
            }
        }
        "turn.ended" => {
            s.saw_turn_event = true;
            let tid = jstr_or(&j, "turnId", &s.turn_id);
            let reason = jstr_or(&j, "stopReason", "end_turn");
            let tid_owned = String::from(tid);
            fx.emit_turn_ended(s, &tid_owned, reason);
        }
        "error" => {
            s.saw_turn_event = true;
            fx.emit_error(
                jstr_or(&j, "code", "runtime_error"),
                jstr_or(&j, "message", "stream error"),
            );
        }
        _ => {}
    }
}

// --- Operation dispatch ---

fn handle_open(req: &JVal) -> String {
    let tr = jstr_or(req, "transport", "");
    if !tr.is_empty() && tr != "http_sse" {
        return err_json("unsupported_transport", "only http_sse is supported");
    }
    let s = reset_session();
    s.session_id = String::from(jstr_or(req, "sessionId", "s1"));
    s.model = String::from(jstr_or(req, "model", "demo-model"));
    let cfg = jget(req, "config");
    let ep = cfg.map(|c| jstr_or(c, "endpoint", "")).unwrap_or("");
    s.endpoint = String::from(if ep.is_empty() { DEFAULT_ENDPOINT } else { ep });
    s.secret_ref = String::from(cfg.map(|c| jstr_or(c, "secretRef", "")).unwrap_or(""));
    s.is_sse = cfg.map(|c| jstr_or(c, "framing", "")).unwrap_or("") != "ndjson";
    let mut fx = Effects::new();
    fx.emit(obj(vec![
        ("type", js("session.ready")),
        ("runtimeSessionId", js(&s.session_id)),
        ("models", JVal::Arr(vec![obj(vec![("id", js(&s.model)), ("name", js("Rust Demo Model"))])])),
    ]));
    fx.finish()
}

fn handle_turn_start(req: &JVal) -> String {
    let s = state();
    let tid = jstr_or(req, "turnId", "");
    if tid.is_empty() {
        return err_json("bad_request", "turnId is required");
    }
    s.turn_id = String::from(tid);
    s.turn_ended = false;
    s.saw_turn_event = false;
    s.tools.clear();
    let mut fx = Effects::new();
    let ep = if s.endpoint.is_empty() { DEFAULT_ENDPOINT } else { &s.endpoint };
    let input = jget(req, "input").cloned().unwrap_or_else(|| js(""));
    let body = obj(vec![
        ("sessionId", js(&s.session_id)),
        ("turnId", js(tid)),
        ("model", js(&s.model)),
        ("input", input),
    ]);
    fx.stream_post_json(ep, &body, &s.secret_ref);
    fx.then(&alloc::format!("open_stream:{}", tid))
}

fn handle_cancel(req: &JVal) -> String {
    let s = state();
    let tid = jstr_or(req, "turnId", &s.turn_id);
    let tid_owned = String::from(tid);
    let mut fx = Effects::new();
    if s.active_stream > 0 {
        fx.stream_close(s.active_stream);
        s.active_stream = 0;
    }
    fx.emit_turn_ended(s, &tid_owned, "cancelled");
    fx.finish()
}

fn handle_stream_eof(req: &JVal) -> String {
    let s = state();
    let stream = jint_or(req, "stream", 0);
    let err = jstr_or(req, "error", "");
    if stream == s.active_stream {
        s.active_stream = 0;
    }
    let mut fx = Effects::new();
    let tid_owned = s.turn_id.clone();
    if !err.is_empty() {
        fx.emit_error("stream_eof", err);
        let reason = if err == "cancelled" { "cancelled" } else { "error" };
        fx.emit_turn_ended(s, &tid_owned, reason);
    } else if !s.turn_ended && !s.saw_turn_event {
        fx.emit_error("empty_stream", "stream closed without emitting any turn event");
        fx.emit_turn_ended(s, &tid_owned, "error");
    } else {
        fx.emit_turn_ended(s, &tid_owned, "end_turn");
    }
    fx.finish()
}

fn handle_close() -> String {
    let s = state();
    let mut fx = Effects::new();
    if s.active_stream > 0 {
        fx.stream_close(s.active_stream);
        s.active_stream = 0;
    }
    s.turn_id.clear();
    s.turn_ended = true;
    s.tools.clear();
    fx.finish()
}

fn handle_async(req: &JVal) -> String {
    let s = state();
    let st = jstr_or(req, "state", "");
    if let Some(tid) = st.strip_prefix("open_stream:") {
        if let Some(JVal::Arr(rs)) = jget(req, "results") {
            for r in rs {
                if jint_or(r, "id", 0) != 1 {
                    continue;
                }
                match jstr_or(r, "kind", "") {
                    "runtime_http_stream" => {
                        s.active_stream = jint_or(r, "stream", 0);
                        return done_json(JVal::Null);
                    }
                    "http" => {
                        let status = jint_or(r, "status", 0);
                        let body = jstr_or(r, "body", "");
                        let mut fx = Effects::new();
                        fx.emit_error(&alloc::format!("http_{}", status), body);
                        fx.emit_turn_ended(s, tid, "error");
                        return fx.finish();
                    }
                    "error" => {
                        let code = jstr_or(r, "code", "error");
                        let msg = jstr_or(r, "message", "");
                        let mut fx = Effects::new();
                        fx.emit_error(code, msg);
                        fx.emit_turn_ended(s, tid, "error");
                        return fx.finish();
                    }
                    _ => {}
                }
            }
        }
        return err_json("bad_result", "missing stream open result");
    }
    err_json("bad_state", st)
}

#[no_mangle]
pub extern "C" fn monoid_plugin_abi() -> i32 {
    ABI_VERSION
}

#[no_mangle]
pub extern "C" fn monoid_plugin_init(p: i32, n: i32) -> i64 {
    let cfg = take_request(p, n);
    if !cfg.is_empty() && parse_json(&cfg).is_err() {
        return give_answer(&err_json("bad_config", "invalid config JSON"));
    }
    let _ = reset_session();
    give_answer("{\"status\":\"done\",\"data\":null}")
}

#[no_mangle]
pub extern "C" fn monoid_plugin_invoke(op: i32, p: i32, n: i32) -> i64 {
    let req_text = take_request(p, n);
    // Raw-frame hot path: bypass outer JSON parsing.
    if op == OP_RUNTIME_CHUNK_RAW {
        let s = state();
        let mut fx = Effects::new();
        handle_http_line(s, &mut fx, &req_text);
        return give_answer(&fx.finish());
    }
    if op == OP_RUNTIME_CHUNK_BATCH {
        let s = state();
        let mut fx = Effects::new();
        for line in req_text.split('\n') {
            handle_http_line(s, &mut fx, line);
        }
        return give_answer(&fx.finish());
    }
    let text = if req_text.is_empty() { "{}" } else { &req_text };
    let req = match parse_json(text) {
        Ok(v) => v,
        Err(e) => return give_answer(&err_json("bad_request", e)),
    };
    let ans = match op {
        OP_RUNTIME_OPEN => handle_open(&req),
        OP_RUNTIME_TURN_START => handle_turn_start(&req),
        OP_RUNTIME_STEER => done_json(JVal::Null),
        OP_RUNTIME_CANCEL => handle_cancel(&req),
        OP_RUNTIME_COMPACT => err_json("unsupported_op", "compact is not supported"),
        OP_RUNTIME_CLOSE => handle_close(),
        OP_RUNTIME_STREAM_EOF => handle_stream_eof(&req),
        OP_RUNTIME_TIMER => done_json(JVal::Null),
        OP_ASYNC_COMPLETE => handle_async(&req),
        _ => err_json("unsupported_op", "unknown op"),
    };
    give_answer(&ans)
}
