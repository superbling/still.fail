// What else only an app does for the Pion core, beside `secure.*` (core_secure.h): the calls
// client/hermes-host/apple_core.mm, linux_core.c, win_core.c and android_core.c answer for the Hermes core instead of
// the shell (engine.cpp `appCall`), made here by `src/app_calls.pion` through typed C entry points:
//   pion_core_kept_read(id, at, start, end)               → {} + the bytes, or {"none":true}: a file the app saved
//     where the person keeps files (its path, as the keep said it) read back, bytes start to end (drive-kept.ts
//     `saved`); on Apple only an absolute path, as apple_core.mm `core_kept`
//   pion_core_listen_open(id, host, port)                 → {"id":n,"port":p}, or the listener's word ("Address
//     already in use"; "not a loopback address": 127.0.0.1 and ::1 alone, never 0.0.0.0)
//   pion_core_listen_next(id, lid)                        → {request, method, path, headers} + the body, or
//     {"end":true} once the listener is closed (a call waiting then told so)
//   pion_core_listen_respond(id, lid, request, status, heads, body) → {}
//   pion_core_listen_close(id, lid)                       → {}
//   pion_core_picked_read(id, file, start, end)           → {} + the bytes (Apple: the host's held picked files)
//   pion_core_picked_hash(id, file)                       → {"sha256":"<hex>"}
//   pion_core_picked_release(id, file)                    → {}
// `heads` are the headers' names and values one after another, each ended by a NUL byte. Every answer goes into
// core_secure.h's queue, framed as its are and taken by `secure_drain` on the core's thread. The listeners are the
// host's (`listen_api.h`: invar's apple_listen.m, linux_listen.c, win_listen.c); what they take waits here for a
// listen.next, as linux_core.c keeps it. `pion_core_listen_close_all` closes every one of them (the core stops).
//
// Included once, after core_secure.h, by core_secure_apple.m, core_secure_posix.c and core_secure_win.c;
// core_secure_android.c hands the same calls to dev.mbui.CoreHost's onApp instead, as android_core.c does. Listening
// takes the app's host (`PION_CORE_IN_PION_APP`, pion/app's stillfail_host); a program without it (the runtime's own
// tests and drivers) listens nowhere: `listen.*` answers `unsupported` and `pion_core_listen_can` 0, as a host without
// `listen` (hosts/bridge.ts on the web) has the core say `canRelay` false. A platform file that reads saved or picked
// files its own way says so first (`CA_OWN_KEPT`, `CA_OWN_PICKED`: Apple's, on a queue of its own).
#ifndef PION_CORE_APP_CALLS_H
#define PION_CORE_APP_CALLS_H

#ifdef PION_CORE_IN_PION_APP
#include "listen_api.h"
#endif
#ifndef _WIN32
#include <fcntl.h>
#include <unistd.h>
#endif

void pion_core_kept_read(int64_t id, const char *at, int64_t at_len, int64_t start, int64_t end);
void pion_core_kept_stage(int64_t id, const char *json, int64_t json_len, const uint8_t *bytes, int64_t len);
void pion_core_listen_open(int64_t id, const char *host, int64_t host_len, int32_t port);
void pion_core_listen_next(int64_t id, int32_t lid);
void pion_core_listen_respond(int64_t id, int32_t lid, int64_t request, int32_t status, const char *heads, int64_t heads_len,
                              const uint8_t *body, int64_t body_len);
void pion_core_listen_close(int64_t id, int32_t lid);
void pion_core_listen_close_all(void);
void pion_core_picked_read(int64_t id, int32_t file, int64_t start, int64_t end);
void pion_core_picked_hash(int64_t id, int32_t file);
void pion_core_picked_release(int64_t id, int32_t file);
int32_t pion_core_listen_can(void);

/// Most of a saved file read back at once (linux_core.c and win_core.c `core_kept`: 64 MiB).
#ifndef CA_KEPT_MOST
#define CA_KEPT_MOST (64LL * 1024 * 1024)
#endif

// Android hands this call to the app that owns the staging directory.
void pion_core_kept_stage(int64_t id, const char *json, int64_t json_len, const uint8_t *bytes, int64_t len) {
  (void)json; (void)json_len; (void)bytes; (void)len;
  cs_answer(cs_now_gen(), id, NULL, "unsupported", NULL, 0, 0);
}

// ── kept.read ──

#ifndef CA_OWN_KEPT
// linux_core.c and win_core.c `core_kept`, on the core's thread: none where the file cannot be opened or its start
// cannot be reached; what there is of it up to `end` else.
void pion_core_kept_read(int64_t id, const char *at, int64_t at_len, int64_t start, int64_t end) {
  uint64_t gen = cs_now_gen();
  if (!at || at_len <= 0 || start < 0 || end < start || end - start > CA_KEPT_MOST) {
    cs_answer(gen, id, NULL, "kept.read: at, start and end", NULL, 0, 0);
    return;
  }
  char *path = cs_str(at, at_len);
  size_t want = (size_t)(end - start), got = 0;
  uint8_t *buf = (uint8_t *)malloc(want ? want : 1);
  if (!buf) abort();
  int ok = 0;
#ifdef _WIN32
  WCHAR *w = wide(path);
  HANDLE f = w ? CreateFileW(w, GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, NULL, OPEN_EXISTING,
                             FILE_ATTRIBUTE_NORMAL, NULL)
               : INVALID_HANDLE_VALUE;
  free(w);
  if (f != INVALID_HANDLE_VALUE) {
    LARGE_INTEGER at_byte;
    at_byte.QuadPart = (LONGLONG)start;
    ok = SetFilePointerEx(f, at_byte, NULL, FILE_BEGIN) != 0;
    while (ok && got < want) {
      DWORD n = 0;
      DWORD ask = (DWORD)((want - got) > 0x7fffffff ? 0x7fffffff : (want - got));
      if (!ReadFile(f, buf + got, ask, &n, NULL) || n == 0) break;
      got += n;
    }
    CloseHandle(f);
  }
#else
  int fd = open(path, O_RDONLY | O_CLOEXEC);
  if (fd >= 0) {
    ok = lseek(fd, (off_t)start, SEEK_SET) == (off_t)start;
    while (ok && got < want) {
      ssize_t n = read(fd, buf + got, want - got);
      if (n <= 0) break;
      got += (size_t)n;
    }
    close(fd);
  }
#endif
  free(path);
  if (!ok) cs_answer(gen, id, "{\"none\":true}", NULL, NULL, 0, 0);
  else cs_answer(gen, id, "{}", NULL, buf, got, 1);
  free(buf);
}
#endif

// ── picked.* ──

#ifndef CA_OWN_PICKED
// No picked file is held here (the Hermes core's desktop hosts hand these to the shell, which has none either).
void pion_core_picked_read(int64_t id, int32_t file, int64_t start, int64_t end) {
  (void)file, (void)start, (void)end;
  cs_answer(cs_now_gen(), id, NULL, "unsupported", NULL, 0, 0);
}
void pion_core_picked_hash(int64_t id, int32_t file) {
  (void)file;
  cs_answer(cs_now_gen(), id, NULL, "unsupported", NULL, 0, 0);
}
void pion_core_picked_release(int64_t id, int32_t file) {
  (void)file;
  cs_answer(cs_now_gen(), id, NULL, "unsupported", NULL, 0, 0);
}
#endif

// ── listen.* ──

#ifndef PION_CORE_IN_PION_APP
int32_t pion_core_listen_can(void) { return 0; }
void pion_core_listen_open(int64_t id, const char *host, int64_t host_len, int32_t port) {
  (void)host, (void)host_len, (void)port;
  cs_answer(cs_now_gen(), id, NULL, "unsupported", NULL, 0, 0);
}
void pion_core_listen_next(int64_t id, int32_t lid) {
  (void)lid;
  cs_answer(cs_now_gen(), id, "{\"end\":true}", NULL, NULL, 0, 0);
}
void pion_core_listen_respond(int64_t id, int32_t lid, int64_t request, int32_t status, const char *heads, int64_t heads_len,
                              const uint8_t *body, int64_t body_len) {
  (void)lid, (void)request, (void)status, (void)heads, (void)heads_len, (void)body, (void)body_len;
  cs_answer(cs_now_gen(), id, "{}", NULL, NULL, 0, 0);
}
void pion_core_listen_close(int64_t id, int32_t lid) {
  (void)lid;
  cs_answer(cs_now_gen(), id, "{}", NULL, NULL, 0, 0);
}
void pion_core_listen_close_all(void) {}
#else
int32_t pion_core_listen_can(void) { return 1; }

/// Whether `host` (`n` bytes) is a loopback address a login's listener may take (hosts/bridge.ts `listen`).
static int ca_loopback(const char *host, int64_t n) {
  return (n == 9 && memcmp(host, "127.0.0.1", 9) == 0) || (n == 3 && memcmp(host, "::1", 3) == 0);
}


typedef struct ca_request {
  struct ca_request *next;
  char *json;
  uint8_t *body;
  size_t blen;
} ca_request;

typedef struct ca_waiter {
  struct ca_waiter *next;
  uint64_t gen;
  int64_t id;
} ca_waiter;

typedef struct ca_listening {
  struct ca_listening *next;
  int lid;
  int ended;
  int in_open;  // mb_listen_open has not returned: its end (said meanwhile) leaves it to the open to free
  int closing;  // asked to close by pion_core_listen_close_all
  ca_request *requests, *requests_tail;  // come, not yet taken by a listen.next
  ca_waiter *waiting, *waiting_tail;     // listen.next calls waiting for one
} ca_listening;

static pthread_mutex_t ca_lock = PTHREAD_MUTEX_INITIALIZER;
static ca_listening *ca_listens;
#ifdef PION_CORE_APP_CALLS_TEST
static void (*ca_test_on_enqueued)(int lid);
static void (*ca_test_on_waiter)(int lid);
static void (*ca_test_on_ended)(int lid);
#endif

static ca_listening *ca_find(int lid) {
  for (ca_listening *l = ca_listens; l; l = l->next)
    if (l->lid == lid && !l->ended) return l;
  return NULL;
}

static void ca_unlink_locked(ca_listening *l) {
  for (ca_listening **p = &ca_listens; *p; p = &(*p)->next)
    if (*p == l) {
      *p = l->next;
      return;
    }
}

// What a listener says, from its own queue: a request (handed to a waiting listen.next, else kept), or its end (every
// call waiting told `{"end":true}`, what was kept let go of).
static void ca_listen_took(void *ctx, const char *json, size_t len, const uint8_t *body, size_t blen) {
  ca_listening *l = (ca_listening *)ctx;
  pthread_mutex_lock(&ca_lock);
  if (!json) {
    l->ended = 1;
#ifdef PION_CORE_APP_CALLS_TEST
    int ended_lid = l->lid;
#endif
    ca_waiter *w = l->waiting;
    l->waiting = l->waiting_tail = NULL;
    for (ca_request *r = l->requests, *n; r; r = n) n = r->next, free(r->json), free(r->body), free(r);
    l->requests = l->requests_tail = NULL;
    ca_unlink_locked(l);
    int opening = l->in_open;
    pthread_mutex_unlock(&ca_lock);
    for (ca_waiter *n; w; w = n) n = w->next, cs_answer(w->gen, w->id, "{\"end\":true}", NULL, NULL, 0, 0), free(w);
    // (ended before its open returned: the open still writes its id, and frees it)
    if (!opening) free(l);
#ifdef PION_CORE_APP_CALLS_TEST
    if (ca_test_on_ended) ca_test_on_ended(ended_lid);
#endif
    return;
  }
  char *j = (char *)malloc(len + 1);
  if (!j) abort();
  memcpy(j, json, len);
  j[len] = 0;
  if (l->waiting) {
    ca_waiter *w = l->waiting;
    l->waiting = w->next;
    if (!l->waiting) l->waiting_tail = NULL;
    pthread_mutex_unlock(&ca_lock);
    cs_answer(w->gen, w->id, j, NULL, body, blen, 1);
    free(j);
    free(w);
    return;
  }
  ca_request *r = (ca_request *)calloc(1, sizeof *r);
  if (!r) abort();
  r->json = j;
  r->body = (uint8_t *)malloc(blen ? blen : 1);
  if (!r->body) abort();
  if (blen) memcpy(r->body, body, blen);
  r->blen = blen;
#ifdef PION_CORE_APP_CALLS_TEST
  int req_lid = l->lid;
#endif
  if (l->requests_tail) l->requests_tail->next = r;
  else l->requests = r;
  l->requests_tail = r;
  pthread_mutex_unlock(&ca_lock);
#ifdef PION_CORE_APP_CALLS_TEST
  if (ca_test_on_enqueued) ca_test_on_enqueued(req_lid);
#endif
}

void pion_core_listen_open(int64_t id, const char *host, int64_t host_len, int32_t port) {
  uint64_t gen = cs_now_gen();
  if (!host || !ca_loopback(host, host_len)) {
    cs_answer(gen, id, NULL, "not a loopback address", NULL, 0, 0);
    return;
  }
  if (port < 0 || port > 65535) {
    cs_answer(gen, id, NULL, "listen.open: port and host", NULL, 0, 0);
    return;
  }
  char *h = cs_str(host, host_len);
  ca_listening *l = (ca_listening *)calloc(1, sizeof *l);
  if (!l) abort();
  // in the list before it can say anything
  pthread_mutex_lock(&ca_lock);
  l->lid = -1;
  l->in_open = 1;
  l->next = ca_listens;
  ca_listens = l;
  pthread_mutex_unlock(&ca_lock);
  char why[160] = "";
  int bound = 0;
  int lid = mb_listen_open(h, (int)port, ca_listen_took, l, &bound, why, sizeof why);
  free(h);
  pthread_mutex_lock(&ca_lock);
  l->in_open = 0;
  if (!lid) {
    ca_unlink_locked(l);
    pthread_mutex_unlock(&ca_lock);
    free(l);
    cs_answer(gen, id, NULL, why[0] ? why : "listen.open: refused", NULL, 0, 0);
    return;
  }
  l->lid = lid;
  // (it ended as it opened: unlinked already, its end said; a listen.next of its id is answered `{end}`)
  int ended = l->ended;
  pthread_mutex_unlock(&ca_lock);
  if (ended) free(l);
  char buf[64];
  snprintf(buf, sizeof buf, "{\"id\":%d,\"port\":%d}", lid, bound);
  cs_answer(gen, id, buf, NULL, NULL, 0, 0);
}

void pion_core_listen_next(int64_t id, int32_t lid) {
  uint64_t gen = cs_now_gen();
  pthread_mutex_lock(&ca_lock);
  ca_listening *l = ca_find(lid);
  if (!l) {
    pthread_mutex_unlock(&ca_lock);
    cs_answer(gen, id, "{\"end\":true}", NULL, NULL, 0, 0);
    return;
  }
  if (l->requests) {
    ca_request *r = l->requests;
    l->requests = r->next;
    if (!l->requests) l->requests_tail = NULL;
    pthread_mutex_unlock(&ca_lock);
    cs_answer(gen, id, r->json, NULL, r->body, r->blen, 1);
    free(r->json), free(r->body), free(r);
    return;
  }
  ca_waiter *w = (ca_waiter *)calloc(1, sizeof *w);
  if (!w) abort();
  w->gen = gen;
  w->id = id;
  if (l->waiting_tail) l->waiting_tail->next = w;
  else l->waiting = w;
  l->waiting_tail = w;
  pthread_mutex_unlock(&ca_lock);
#ifdef PION_CORE_APP_CALLS_TEST
  if (ca_test_on_waiter) ca_test_on_waiter(lid);
#endif
}

void pion_core_listen_respond(int64_t id, int32_t lid, int64_t request, int32_t status, const char *heads, int64_t heads_len,
                              const uint8_t *body, int64_t body_len) {
  uint64_t gen = cs_now_gen();
  // the names and values, NUL-ended one after another (an odd one out, or one not ended, left out)
  const char *names[128];
  int n = 0;
  if (heads && heads_len > 0 && heads[heads_len - 1] == 0) {
    int64_t at = 0;
    while (at < heads_len && n < 128) {
      names[n++] = heads + at;
      at += (int64_t)strlen(heads + at) + 1;
    }
  }
  n -= n % 2;
  mb_listen_respond((int)lid, (long)request, (int)status, names, n / 2, body, body && body_len > 0 ? (size_t)body_len : 0);
  cs_answer(gen, id, "{}", NULL, NULL, 0, 0);
}

void pion_core_listen_close(int64_t id, int32_t lid) {
  uint64_t gen = cs_now_gen();
  mb_listen_close((int)lid);
  cs_answer(gen, id, "{}", NULL, NULL, 0, 0);
}

// Every listener closed, however many: taken a batch at a time (each marked as asked, so one whose end comes later is
// not asked again) until none is left to ask.
void pion_core_listen_close_all(void) {
  for (;;) {
    int lids[64], n = 0;
    pthread_mutex_lock(&ca_lock);
    for (ca_listening *l = ca_listens; l && n < 64; l = l->next)
      if (l->lid > 0 && !l->ended && !l->closing) l->closing = 1, lids[n++] = l->lid;
    pthread_mutex_unlock(&ca_lock);
    if (n == 0) return;
    for (int i = 0; i < n; i++) mb_listen_close(lids[i]);
  }
}
#endif

#endif
