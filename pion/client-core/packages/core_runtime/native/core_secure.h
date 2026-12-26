// What `secure.*` answers have in common on every platform (`core_secure_apple.m`, `core_secure_win.c`,
// `core_secure_posix.c`, `core_secure_android.c`: exactly one of them is built into a program, so this header's
// statics are that file's own).
//
// The calls are still.fail's `secure.*` (client/core-ts hosts/bridge.ts; host/apple_core.mm,
// win_core.c, linux_core.c answer them for the Hermes core), made here by the Pion core (`src/secure.pion`) through
// typed C entry points instead of JSON arguments:
//   pion_core_secure_get(id, key, user, reason)        → {} + the bytes, or {"none":true}
//   pion_core_secure_get_many(id, keys, user, reason)  → {"sizes":[n | -1, …]} + the values one after another
//   pion_core_secure_set(id, key, user, bytes)         → {}
//   pion_core_secure_delete(id, key)                   → {}
//   pion_core_secure_past(id, key)                     → {"sizes":[n, …]} + the values, newest first
//   pion_core_secure_ask(id, reason)                   → {} once the person said yes
//   pion_core_secure_ask_strict(id, reason)            → the same, only where the person was really asked and said yes
//   pion_core_secure_strict_can(id)                    → {} where the person can be asked so, asking nobody
// or an error (the host's word: user_cancelled, no_device_lock, not_in_front, `secure.get: …`). `keys` are the keys'
// UTF-8 one after another, each ended by a NUL byte. Each call is answered once, now or later from another thread
// (what asks the person), into a queue the core's thread takes from (`pion_core_secure_take`) once `mb_core_wake()`
// woke it, framed as `pion/base/packages/shell/native/shell_pion.c` frames the shell's: [id: u64 LE][kind: u8, 0 JSON,
// 1 JSON and bytes, 2 an error][text length: u32 LE][text][bytes].
//
// `pion_core_secure_open(dir)` names the core's data directory (values are kept under `<dir>/secure`, and still.fail's
// desktop app's sealed ones are looked for beside `<dir>`'s parent, as apple_core.mm and win_core.c do), and
// `pion_core_secure_close()` drops what is queued and every answer still to come of calls made before it.
#ifndef PION_CORE_SECURE_H
#define PION_CORE_SECURE_H

#ifdef _MSC_VER
#include "win_pthread.h"  // pion/base/packages/shell/native: no <pthread.h> in the MSVC runtime
#else
#include <pthread.h>
#endif
#include <stddef.h>
#include <stdio.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

void mb_core_wake(void);

// `user` of a get or getMany given only once the person was really asked and said yes: where nothing can ask them (no
// lock or Hello set, no window in front, a Linux desktop), what lets a plain `user` read through refuses it.
#define CS_USER_STRICT 2

int32_t pion_core_secure_open(const char *dir, int64_t dir_len);
void pion_core_secure_close(void);
void pion_core_secure_get(int64_t id, const char *key, int64_t key_len, int32_t user, const char *reason, int64_t reason_len);
void pion_core_secure_get_many(int64_t id, const char *keys, int64_t keys_len, int32_t user, const char *reason, int64_t reason_len);
void pion_core_secure_set(int64_t id, const char *key, int64_t key_len, int32_t user, const uint8_t *bytes, int64_t bytes_len);
void pion_core_secure_delete(int64_t id, const char *key, int64_t key_len);
void pion_core_secure_past(int64_t id, const char *key, int64_t key_len);
void pion_core_secure_ask(int64_t id, const char *reason, int64_t reason_len);
void pion_core_secure_ask_strict(int64_t id, const char *reason, int64_t reason_len);
void pion_core_secure_strict_can(int64_t id);
void *pion_core_secure_check_user(int64_t *out_len);
void *pion_core_secure_take(int64_t *out_len);
void pion_core_secure_free(void *p, int64_t len);
// Unified secure/v2 hooks (1 on Apple/Linux where Pion seals slots with ChaCha20-Poly1305, 0 elsewhere).
int32_t pion_core_secure_v2_mode(void);
// Legacy fallback mode: 0 disabled (reset on open), 1 read-only no-prompt (v2 migrating / Windows legacy), 2 legacy direct.
void pion_core_secure_legacy_allow(int32_t allow);
// Original pre-move data directory used for read-only legacy lookups when migrating after a directory move.
void pion_core_secure_legacy_dir(const char *dir, int64_t dir_len);
void *pion_core_secure_kek_backend(int64_t *out_len);
int32_t pion_core_secure_kek_get(
    const char *install_id, int64_t id_len,
    const char *backend, int64_t backend_len,
    uint8_t *out, int64_t out_cap, int64_t *out_len);
int32_t pion_core_secure_kek_set(
    const char *install_id, int64_t id_len,
    const char *backend, int64_t backend_len,
    const uint8_t *bytes, int64_t len);
void *pion_core_secure_v2_canon(const char *path, int64_t path_len, int64_t *out_len);
void *pion_core_secure_v2_read(const char *path, int64_t path_len, int64_t *out_status_or_len);
int32_t pion_core_secure_v2_write(const char *path, int64_t path_len, const uint8_t *bytes, int64_t len);
int32_t pion_core_secure_v2_remove(const char *path, int64_t path_len);
int32_t pion_core_secure_v2_dir_nonempty(const char *path, int64_t path_len);
int32_t pion_core_secure_v2_same_file(const char *a, int64_t a_len, const char *b, int64_t b_len);
int32_t pion_core_secure_v2_secure_scan(const char *dir, int64_t dir_len);
// Synchronous text.collate, with the answer allocated in this module and freed by pion_core_secure_free.
void *pion_core_collate_names(const char *ask, int64_t ask_len, int64_t *out_len);
int32_t pion_core_secure_test_asked(void);

typedef struct cs_frame {
  struct cs_frame *next;
  size_t len;
  uint8_t data[];
} cs_frame;

static pthread_mutex_t cs_lock = PTHREAD_MUTEX_INITIALIZER;
static cs_frame *cs_first, *cs_last;
// Held across what changes what is kept and what a delete marks: a migration's write-back (with its look at the mark),
// a set's write and its taking the mark away, and a delete. Never across what asks the person. (`core_secure_posix.c`
// answers every call on the core's thread and migrates nothing, so it never takes it: GCC's `-Wunused-variable`.)
#if defined(__GNUC__) || defined(__clang__)
__attribute__((unused))
#endif
static pthread_mutex_t cs_keep_lock = PTHREAD_MUTEX_INITIALIZER;
// Bumped by open and close: an answer to a call made under another is dropped.
static uint64_t cs_gen = 1;
// Reset to 0 (fail-closed) on every open: 0 disabled, 1 read-only no-prompt (migrating), 2 direct legacy tests.
static int32_t cs_legacy_allow;
// The data directory (malloc'd, NUL-ended), else NULL.
static char *cs_dir;
// Optional pre-move data directory for read-only legacy lookups (malloc'd, NUL-ended), reset on open/close.
static char *cs_legacy_dir;

static void cs_wipe(void *p, size_t n) {
  volatile uint8_t *b = (volatile uint8_t *)p;
  while (n--) *b++ = 0;
}

static uint64_t cs_now_gen(void) {
  pthread_mutex_lock(&cs_lock);
  uint64_t g = cs_gen;
  pthread_mutex_unlock(&cs_lock);
  return g;
}

#if defined(__GNUC__) || defined(__clang__)
__attribute__((unused))
#endif
static int32_t cs_get_legacy_allow(void) {
  pthread_mutex_lock(&cs_lock);
  int32_t a = cs_legacy_allow;
  pthread_mutex_unlock(&cs_lock);
  return a;
}

void pion_core_secure_legacy_allow(int32_t allow) {
  pthread_mutex_lock(&cs_lock);
  cs_legacy_allow = (allow == 1 || allow == 2) ? allow : 0;
  pthread_mutex_unlock(&cs_lock);
}

static char *cs_str(const char *p, int64_t n);

void pion_core_secure_legacy_dir(const char *dir, int64_t dir_len) {
  char *d = (dir && dir_len > 0) ? cs_str(dir, dir_len) : NULL;
  pthread_mutex_lock(&cs_lock);
  free(cs_legacy_dir);
  cs_legacy_dir = d;
  pthread_mutex_unlock(&cs_lock);
}

// The data directory (malloc'd, NUL-ended) and the generation together, as one call sees them: NULL when none is
// named (not opened, or opened empty). Every call works on its own snapshot, never on what a later open names.
static char *cs_snapshot(uint64_t *gen) {
  pthread_mutex_lock(&cs_lock);
  *gen = cs_gen;
  char *d = NULL;
  if (cs_dir && *cs_dir) {
    size_t n = strlen(cs_dir);
    d = (char *)malloc(n + 1);
    if (!d) abort();
    memcpy(d, cs_dir, n + 1);
  }
  pthread_mutex_unlock(&cs_lock);
  return d;
}

#if defined(__GNUC__) || defined(__clang__)
__attribute__((unused))
#endif
static char *cs_snapshot_legacy(uint64_t *gen, char **legacy_out) {
  pthread_mutex_lock(&cs_lock);
  *gen = cs_gen;
  char *d = NULL;
  if (cs_dir && *cs_dir) {
    size_t n = strlen(cs_dir);
    d = (char *)malloc(n + 1);
    if (!d) abort();
    memcpy(d, cs_dir, n + 1);
  }
  char *ld = NULL;
  if (cs_legacy_dir && *cs_legacy_dir) {
    size_t n = strlen(cs_legacy_dir);
    ld = (char *)malloc(n + 1);
    if (!ld) abort();
    memcpy(ld, cs_legacy_dir, n + 1);
  }
  pthread_mutex_unlock(&cs_lock);
  if (legacy_out) *legacy_out = ld;
  else free(ld);
  return d;
}

#define CS_NO_DIR "secure: no data directory"

// What is wrong with key `p` (`n` bytes): 0 nothing, 1 none (empty), 2 it holds a NUL, a line feed or a carriage
// return. Apple's Keychain accounts are "<dir>\n<key>[\nuser]", so a key with a line break could name another key's
// `user` account: refused on every platform alike.
static int cs_key_fault(const char *p, int64_t n) {
  if (!p || n <= 0) return 1;
  for (int64_t i = 0; i < n; i++)
    if (p[i] == 0 || p[i] == '\n' || p[i] == '\r') return 2;
  return 0;
}

// A string of `n` bytes at `p`, malloc'd and NUL-ended.
static char *cs_str(const char *p, int64_t n) {
  size_t len = p && n > 0 ? (size_t)n : 0;
  char *s = (char *)malloc(len + 1);
  if (!s) abort();
  if (len) memcpy(s, p, len);
  s[len] = 0;
  return s;
}

// The answer to call `id` made under `gen`: `error`, else `json` (and `bytes`, where `has_bytes`). The core's thread is
// woken to take it.
#ifdef PION_CORE_APP_CALLS_TEST
static void (*cs_test_on_dropped)(void);
#endif
static void cs_answer(uint64_t gen, int64_t id, const char *json, const char *error, const uint8_t *bytes, size_t blen, int has_bytes) {
  const char *text = error ? error : (json ? json : "{}");
  size_t tn = strlen(text);
  size_t carried = !error && has_bytes ? blen : 0;
  cs_frame *f = (cs_frame *)malloc(sizeof *f + 13 + tn + carried);
  if (!f) abort();
  f->next = NULL;
  f->len = 13 + tn + carried;
  for (int i = 0; i < 8; i++) f->data[i] = (uint8_t)((uint64_t)id >> (8 * i));
  f->data[8] = error ? 2 : (has_bytes ? 1 : 0);
  for (int i = 0; i < 4; i++) f->data[9 + i] = (uint8_t)((uint32_t)tn >> (8 * i));
  memcpy(f->data + 13, text, tn);
  if (carried) memcpy(f->data + 13 + tn, bytes, carried);
  pthread_mutex_lock(&cs_lock);
  int live = gen == cs_gen;
  if (live) {
    if (cs_last) cs_last->next = f;
    else cs_first = f;
    cs_last = f;
  }
  pthread_mutex_unlock(&cs_lock);
  if (!live) {
    cs_wipe(f->data, f->len);
    free(f);
#ifdef PION_CORE_APP_CALLS_TEST
    if (cs_test_on_dropped) cs_test_on_dropped();
#endif
    return;
  }
  mb_core_wake();
}

// `{"sizes":[…]}` of `n` values (`lens[i]`, or -1 where `got[i]` is 0), malloc'd. (core_secure_android.c has its
// sizes from Java.)
#if defined(__GNUC__) || defined(__clang__)
__attribute__((unused))
#endif
static char *cs_sizes_json(size_t n, const size_t *lens, const int *got) {
  size_t cap = 16 + n * 24;
  char *j = (char *)malloc(cap);
  if (!j) abort();
  size_t at = (size_t)snprintf(j, cap, "{\"sizes\":[");
  for (size_t i = 0; i < n; i++) {
    if (i) j[at++] = ',';
    if (!got || got[i]) at += (size_t)snprintf(j + at, cap - at, "%zu", lens[i]);
    else at += (size_t)snprintf(j + at, cap - at, "-1");
  }
  snprintf(j + at, cap - at, "]}");
  return j;
}

// Split NUL-ended keys: their count, and `out` (malloc'd, pointing into `keys`); -1 when one is empty, holds a line
// break (cs_key_fault), or the last is not ended.
static int64_t cs_split_keys(const char *keys, int64_t n, const char ***out) {
  *out = NULL;
  if (!keys || n <= 0) return 0;
  if (keys[n - 1] != 0) return -1;
  int64_t count = 0;
  for (int64_t i = 0; i < n; i++) {
    if (keys[i] == '\n' || keys[i] == '\r') return -1;
    if (!keys[i]) count++;
  }
  const char **list = (const char **)malloc((size_t)count * sizeof *list);
  if (!list) abort();
  int64_t k = 0, start = 0;
  for (int64_t i = 0; i < n; i++) {
    if (keys[i]) continue;
    if (i == start) {
      free(list);
      return -1;
    }
    list[k++] = keys + start;
    start = i + 1;
  }
  *out = list;
  return count;
}

static int32_t cs_open(const char *dir, int64_t dir_len) {
  char *d = cs_str(dir, dir_len);
  cs_frame *left;
  pthread_mutex_lock(&cs_lock);
  cs_gen++;
  cs_legacy_allow = 0;
  free(cs_legacy_dir);
  cs_legacy_dir = NULL;
  free(cs_dir);
  cs_dir = d;
  left = cs_first;
  cs_first = cs_last = NULL;
  pthread_mutex_unlock(&cs_lock);
  while (left) {
    cs_frame *next = left->next;
    cs_wipe(left->data, left->len);
    free(left);
    left = next;
  }
  return *d ? 1 : 0;
}

// What is queued dropped, and every answer still to come of calls made before (a platform's own close calls it last:
// CORE_SECURE_OWN_CLOSE).
static void cs_close(void) {
  cs_frame *left;
  pthread_mutex_lock(&cs_lock);
  cs_gen++;
  free(cs_legacy_dir);
  cs_legacy_dir = NULL;
  left = cs_first;
  cs_first = cs_last = NULL;
  pthread_mutex_unlock(&cs_lock);
  while (left) {
    cs_frame *next = left->next;
    cs_wipe(left->data, left->len);
    free(left);
    left = next;
  }
}

#ifndef CORE_SECURE_OWN_CLOSE
void pion_core_secure_close(void) { cs_close(); }
#endif

void *pion_core_secure_take(int64_t *out_len) {
  pthread_mutex_lock(&cs_lock);
  cs_frame *f = cs_first;
  if (f) {
    cs_first = f->next;
    if (!cs_first) cs_last = NULL;
  }
  pthread_mutex_unlock(&cs_lock);
  if (!f) {
    if (out_len) *out_len = 0;
    return NULL;
  }
  if (out_len) *out_len = (int64_t)f->len;
  // the frame itself, its bytes moved to its start: wiped and freed by pion_core_secure_free
  size_t len = f->len;
  memmove(f, f->data, len);
  // (the frame's header's bytes, now past its end, wiped too)
  cs_wipe((uint8_t *)f + len, offsetof(cs_frame, data));
  return f;
}

// A frame `pion_core_secure_take` gave, `len` bytes, wiped (it may carry a secret) and freed.
void pion_core_secure_free(void *p, int64_t len) {
  if (!p) return;
  if (len > 0) cs_wipe(p, (size_t)len);
  free(p);
}

// STILLFAIL_SECURE_TEST=1: the core round-trips secure.* once as it starts (src/secure.pion `secure_self_test`).
int32_t pion_core_secure_test_asked(void) {
  const char *v = getenv("STILLFAIL_SECURE_TEST");
  return v && strcmp(v, "1") == 0;
}

#endif
