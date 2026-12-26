// core_app_calls.h's own test, on a real loopback listener (invar's linux_listen.c, or apple_listen.m on a Mac) and
// real files, through core_secure_posix.c as an app links it (PION_CORE_IN_PION_APP):
// - kept.read: a range read back; a range past the end cut short; a start past the end nothing; a file gone or never
//   there {"none":true}; a range turned round or past 64 MiB refused;
// - listen.*: 0.0.0.0 and a name refused before anything listens; 127.0.0.1 on a port the system picks answered
//   {id, port}; the same port taken again refused ("Address already in use"); a request that came before its
//   listen.next kept for it, two in order; a listen.next waiting woken by the next request, its body beside it; an
//   answer with its headers and body reaching the browser; a listen.next waiting woken {"end":true} by listen.close;
//   listen.next of a listener closed {"end":true} at once; pion_core_listen_close_all ending every listener (past 64
//   of them); an answer
//   to a call made before pion_core_secure_close dropped;
// - picked.*: answered `unsupported` (no picked file is held on Linux).
// cc -Wall -Wextra -Werror -I<pion/client-core/packages/core_abi/native> core_app_calls_test.c <invar>/packages/host/native/linux_listen.c -lpthread
// (add -fsanitize=address,undefined or -fsanitize=thread)
#define PION_CORE_IN_PION_APP 1
#define PION_CORE_APP_CALLS_TEST 1
#include "core_secure_posix.c"

#include <arpa/inet.h>
#include <netinet/in.h>
#include <stdio.h>
#include <sys/stat.h>
#include <sys/socket.h>
#include <time.h>

static int bad;
static pthread_mutex_t woke_lock = PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t woke_more = PTHREAD_COND_INITIALIZER;
static int woken;
void mb_core_wake(void) {
  pthread_mutex_lock(&woke_lock);
  woken++;
  pthread_cond_broadcast(&woke_more);
  pthread_mutex_unlock(&woke_lock);
}

#define CHECK(c, ...)                         \
  do {                                        \
    if (!(c)) {                               \
      fprintf(stderr, "FAIL %s:%d: ", __FILE__, __LINE__); \
      fprintf(stderr, __VA_ARGS__);           \
      fputc('\n', stderr);                    \
      bad++;                                  \
    }                                         \
  } while (0)

typedef struct {
  int64_t id;
  int kind;
  char text[4096];
  uint8_t bytes[4096];
  size_t blen;
} answer_t;

static int decode_answer(uint8_t *f, int64_t n, answer_t *a) {
  memset(a, 0, sizeof *a);
  for (int i = 0; i < 8; i++) a->id |= (int64_t)f[i] << (8 * i);
  a->kind = f[8];
  uint32_t tn = 0;
  for (int i = 0; i < 4; i++) tn |= (uint32_t)f[9 + i] << (8 * i);
  size_t tl = tn < sizeof a->text - 1 ? tn : sizeof a->text - 1;
  memcpy(a->text, f + 13, tl);
  a->blen = (size_t)n - 13 - tn;
  if (a->blen > sizeof a->bytes) a->blen = sizeof a->bytes;
  memcpy(a->bytes, f + 13 + tn, a->blen);
  pion_core_secure_free(f, n);
  return 1;
}

// The next answer queued (waiting up to 5 s for one to come), 0 when none came.
static int take(answer_t *a) {
  struct timespec until;
  clock_gettime(CLOCK_REALTIME, &until);
  until.tv_sec += 5;
  for (;;) {
    // Snapshot `woken` before checking the queue so a `cs_answer` + `mb_core_wake`
    // racing between `pion_core_secure_take` returning NULL and `pthread_cond_timedwait`
    // cannot be missed.
    pthread_mutex_lock(&woke_lock);
    int before = woken;
    pthread_mutex_unlock(&woke_lock);
    int64_t n = 0;
    uint8_t *f = (uint8_t *)pion_core_secure_take(&n);
    if (f) return decode_answer(f, n, a);
    pthread_mutex_lock(&woke_lock);
    int r = 0;
    while (woken == before && r == 0) r = pthread_cond_timedwait(&woke_more, &woke_lock, &until);
    pthread_mutex_unlock(&woke_lock);
    if (r != 0) {
      int64_t m = 0;
      uint8_t *g = (uint8_t *)pion_core_secure_take(&m);
      if (!g) return 0;
      return decode_answer(g, m, a);
    }
  }
}

typedef struct {
  pthread_mutex_t lock;
  pthread_cond_t more;
  int count;
} ev_t;

static ev_t ev_enqueued = {PTHREAD_MUTEX_INITIALIZER, PTHREAD_COND_INITIALIZER, 0};
static ev_t ev_waiter = {PTHREAD_MUTEX_INITIALIZER, PTHREAD_COND_INITIALIZER, 0};
static ev_t ev_ended = {PTHREAD_MUTEX_INITIALIZER, PTHREAD_COND_INITIALIZER, 0};
static ev_t ev_dropped = {PTHREAD_MUTEX_INITIALIZER, PTHREAD_COND_INITIALIZER, 0};

static void ev_bump(ev_t *ev) {
  pthread_mutex_lock(&ev->lock);
  ev->count++;
  pthread_cond_broadcast(&ev->more);
  pthread_mutex_unlock(&ev->lock);
}

static int ev_count(ev_t *ev) {
  pthread_mutex_lock(&ev->lock);
  int n = ev->count;
  pthread_mutex_unlock(&ev->lock);
  return n;
}

static int ev_wait(ev_t *ev, int want) {
  struct timespec deadline;
  clock_gettime(CLOCK_REALTIME, &deadline);
  deadline.tv_sec += 5;
  pthread_mutex_lock(&ev->lock);
  int r = 0;
  while (ev->count < want && r == 0) r = pthread_cond_timedwait(&ev->more, &ev->lock, &deadline);
  int ok = ev->count >= want;
  pthread_mutex_unlock(&ev->lock);
  return ok;
}

static void on_enqueued(int lid) {
  (void)lid;
  ev_bump(&ev_enqueued);
}
static void on_waiter(int lid) {
  (void)lid;
  ev_bump(&ev_waiter);
}
static void on_ended(int lid) {
  (void)lid;
  ev_bump(&ev_ended);
}
static void on_dropped(void) { ev_bump(&ev_dropped); }

// Whether nothing is queued right now (a call still waiting, as it should).
static int none_queued(void) {
  int64_t n = 0;
  void *f = pion_core_secure_take(&n);
  if (!f) return 1;
  pion_core_secure_free(f, n);
  return 0;
}

static int number_of(const char *json, const char *field) {
  char want[64];
  snprintf(want, sizeof want, "\"%s\":", field);
  const char *p = strstr(json, want);
  return p ? atoi(p + strlen(want)) : -1;
}

// A browser's request to 127.0.0.1:`port`, its whole answer read into `out` (the connection left open where `keep`).
static int dial(int port) {
  int s = socket(AF_INET, SOCK_STREAM, 0);
  struct sockaddr_in a = {0};
  a.sin_family = AF_INET;
  a.sin_port = htons((uint16_t)port);
  a.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
  if (connect(s, (struct sockaddr *)&a, sizeof a) != 0) {
    close(s);
    return -1;
  }
  return s;
}

static void say(int s, const char *what) {
  size_t n = strlen(what), at = 0;
  while (at < n) {
    ssize_t w = write(s, what + at, n - at);
    if (w <= 0) return;
    at += (size_t)w;
  }
}

static size_t heard(int s, char *out, size_t cap) {
  struct timeval tv = {5, 0};
  setsockopt(s, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof tv);
  size_t at = 0;
  for (;;) {
    ssize_t r = read(s, out + at, cap - 1 - at);
    if (r <= 0) break;
    at += (size_t)r;
  }
  out[at] = 0;
  close(s);
  return at;
}

static void kept_read(void) {
  const char *tmp = getenv("TMPDIR");
  struct stat info;
  if (!tmp || !*tmp || stat(tmp, &info) != 0 || !S_ISDIR(info.st_mode)) tmp = "/tmp";
  char dir[512];
  int n = snprintf(dir, sizeof dir, "%s/core_app_calls_test.XXXXXX", tmp);
  CHECK(n >= 0 && (size_t)n < sizeof dir, "temporary path too long");
  CHECK(mkdtemp(dir) != NULL, "mkdtemp");
  char path[sizeof dir + sizeof "/saved.bin"];
  snprintf(path, sizeof path, "%s/saved.bin", dir);
  FILE *f = fopen(path, "wb");
  fputs("0123456789", f);
  fclose(f);
  answer_t a;
  pion_core_kept_read(1, path, (int64_t)strlen(path), 2, 6);
  CHECK(take(&a) && a.id == 1 && a.kind == 1 && !strcmp(a.text, "{}") && a.blen == 4 && !memcmp(a.bytes, "2345", 4), "kept.read 2..6: %d %s %zu", a.kind, a.text, a.blen);
  pion_core_kept_read(2, path, (int64_t)strlen(path), 8, 20);
  CHECK(take(&a) && a.id == 2 && a.kind == 1 && a.blen == 2 && !memcmp(a.bytes, "89", 2), "kept.read past its end cut short: %zu", a.blen);
  pion_core_kept_read(3, path, (int64_t)strlen(path), 30, 40);
  CHECK(take(&a) && a.id == 3 && a.kind == 1 && a.blen == 0, "kept.read from past its end: nothing, %d %zu", a.kind, a.blen);
  pion_core_kept_read(4, path, (int64_t)strlen(path), 6, 2);
  CHECK(take(&a) && a.id == 4 && a.kind == 2 && strstr(a.text, "kept.read: at, start and end"), "kept.read turned round refused: %s", a.text);
  pion_core_kept_read(5, path, (int64_t)strlen(path), 0, CA_KEPT_MOST + 1);
  CHECK(take(&a) && a.id == 5 && a.kind == 2, "kept.read past 64 MiB refused");
  unlink(path);
  pion_core_kept_read(6, path, (int64_t)strlen(path), 0, 4);
  CHECK(take(&a) && a.id == 6 && a.kind == 0 && !strcmp(a.text, "{\"none\":true}"), "kept.read of one gone: %s", a.text);
  pion_core_kept_read(7, "", 0, 0, 4);
  CHECK(take(&a) && a.id == 7 && a.kind == 2, "kept.read with no path refused");
  rmdir(dir);
}

static void picked(void) {
  answer_t a;
  pion_core_picked_read(10, 3, 0, 4);
  CHECK(take(&a) && a.id == 10 && a.kind == 2 && !strcmp(a.text, "unsupported"), "picked.read: %s", a.text);
  pion_core_picked_hash(11, 3);
  CHECK(take(&a) && a.id == 11 && a.kind == 2, "picked.hash");
  pion_core_picked_release(12, 3);
  CHECK(take(&a) && a.id == 12 && a.kind == 2, "picked.release");
}

static void listen_calls(void) {
  answer_t a;
  CHECK(pion_core_listen_can() == 1, "an app can listen");
  pion_core_listen_open(20, "0.0.0.0", 7, 0);
  CHECK(take(&a) && a.id == 20 && a.kind == 2 && strstr(a.text, "not a loopback address"), "0.0.0.0 refused: %s", a.text);
  pion_core_listen_open(21, "localhost", 9, 0);
  CHECK(take(&a) && a.id == 21 && a.kind == 2, "a name refused");
  pion_core_listen_open(22, "127.0.0.1", 9, 0);
  CHECK(take(&a) && a.id == 22 && a.kind == 0, "listen.open: %s", a.text);
  int lid = number_of(a.text, "id"), port = number_of(a.text, "port");
  CHECK(lid > 0 && port > 0, "an id and a port: %s", a.text);
  pion_core_listen_open(23, "127.0.0.1", 9, port);
  CHECK(take(&a) && a.id == 23 && a.kind == 2 && strstr(a.text, "in use"), "the port taken refused: %s", a.text);

  // two requests before any listen.next: kept, taken in order
  int enq_before = ev_count(&ev_enqueued);
  int c1 = dial(port);
  say(c1, "GET /cb?state=one HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n");
  CHECK(ev_wait(&ev_enqueued, enq_before + 1), "first request queued");
  int c2 = dial(port);
  say(c2, "POST /cb HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 7\r\n\r\nstate=2");
  CHECK(ev_wait(&ev_enqueued, enq_before + 2), "second request queued");
  CHECK(none_queued(), "nothing said before a listen.next asks");
  pion_core_listen_next(24, lid);
  CHECK(take(&a) && a.id == 24 && a.kind == 1 && strstr(a.text, "\"path\":\"/cb?state=one\"") && strstr(a.text, "\"method\":\"GET\""), "the first request: %s", a.text);
  int first = number_of(a.text, "request");
  pion_core_listen_next(25, lid);
  CHECK(take(&a) && a.id == 25 && a.kind == 1 && strstr(a.text, "\"method\":\"POST\"") && a.blen == 7 && !memcmp(a.bytes, "state=2", 7), "the second, its body beside: %s", a.text);
  int second = number_of(a.text, "request");
  static const char heads[] = "content-type\0text/plain\0x-told\0yes\0";
  pion_core_listen_respond(26, lid, first, 200, heads, (int64_t)sizeof heads - 1, (const uint8_t *)"done", 4);
  CHECK(take(&a) && a.id == 26 && !strcmp(a.text, "{}"), "listen.respond answered");
  char got[4096];
  heard(c1, got, sizeof got);
  CHECK(strstr(got, "200") && strstr(got, "x-told: yes") && strstr(got, "done"), "the browser heard the answer: %s", got);
  pion_core_listen_respond(27, lid, second, 404, NULL, 0, NULL, 0);
  CHECK(take(&a) && a.id == 27, "the second answered");
  heard(c2, got, sizeof got);
  CHECK(strstr(got, "404"), "404 heard: %s", got);

  // a listen.next waiting, woken by the next request
  int w_before = ev_count(&ev_waiter);
  pion_core_listen_next(28, lid);
  CHECK(ev_count(&ev_waiter) == w_before + 1 && none_queued(), "listen.next waits");
  int c3 = dial(port);
  say(c3, "GET /later HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n");
  CHECK(take(&a) && a.id == 28 && a.kind == 1 && strstr(a.text, "/later"), "the waiting listen.next woken: %s", a.text);
  close(c3);

  // a listen.next waiting woken {"end":true} by listen.close; then at once
  w_before = ev_count(&ev_waiter);
  int ended_before = ev_count(&ev_ended);
  pion_core_listen_next(29, lid);
  CHECK(ev_count(&ev_waiter) == w_before + 1 && none_queued(), "listen.next waits again");
  pion_core_listen_close(30, lid);
  int saw_end = 0, saw_close = 0;
  for (int i = 0; i < 2; i++) {
    if (!take(&a)) break;
    if (a.id == 29 && !strcmp(a.text, "{\"end\":true}")) saw_end = 1;
    if (a.id == 30 && !strcmp(a.text, "{}")) saw_close = 1;
  }
  CHECK(saw_end && saw_close, "close woke the waiting listen.next (%d) and was answered (%d)", saw_end, saw_close);
  CHECK(ev_wait(&ev_ended, ended_before + 1), "listener closed");
  pion_core_listen_next(31, lid);
  CHECK(take(&a) && a.id == 31 && !strcmp(a.text, "{\"end\":true}"), "listen.next of one closed: %s", a.text);

  // close_all: every listener ends, what waited told so
  pion_core_listen_open(32, "127.0.0.1", 9, 0);
  CHECK(take(&a) && a.id == 32 && a.kind == 0, "a second listener");
  int l2 = number_of(a.text, "id");
  pion_core_listen_open(33, "::1", 3, 0);
  int have_v6 = take(&a) && a.id == 33 && a.kind == 0;
  int l3 = have_v6 ? number_of(a.text, "id") : -1;
  w_before = ev_count(&ev_waiter);
  ended_before = ev_count(&ev_ended);
  pion_core_listen_next(34, l2);
  CHECK(ev_count(&ev_waiter) == w_before + 1 && none_queued(), "waits");
  pion_core_listen_close_all();
  CHECK(take(&a) && a.id == 34 && !strcmp(a.text, "{\"end\":true}"), "close_all ended it: %s", a.text);
  CHECK(ev_wait(&ev_ended, ended_before + (l3 > 0 ? 2 : 1)), "close_all finished ending listeners");
  pion_core_listen_next(35, l2);
  CHECK(take(&a) && a.id == 35 && !strcmp(a.text, "{\"end\":true}"), "ended");
  if (l3 > 0) {
    pion_core_listen_next(36, l3);
    CHECK(take(&a) && a.id == 36 && !strcmp(a.text, "{\"end\":true}"), "::1's ended too");
  }

  // close_all past 64 listeners: every one of them ended, what waited on each told so
  {
    enum { MANY = 70 };
    int lids[MANY], opened = 0;
    for (int i = 0; i < MANY; i++) {
      pion_core_listen_open(100 + i, "127.0.0.1", 9, 0);
      if (take(&a) && a.id == 100 + i && a.kind == 0) lids[opened++] = number_of(a.text, "id");
    }
    CHECK(opened == MANY, "%d listeners opened", opened);
    w_before = ev_count(&ev_waiter);
    ended_before = ev_count(&ev_ended);
    for (int i = 0; i < opened; i++) pion_core_listen_next(200 + i, lids[i]);
    CHECK(ev_count(&ev_waiter) == w_before + opened && none_queued(), "all wait");
    pion_core_listen_close_all();
    int ends = 0;
    for (int i = 0; i < opened && take(&a); i++)
      if (a.id >= 200 && a.id < 200 + MANY && !strcmp(a.text, "{\"end\":true}")) ends++;
    CHECK(ends == opened, "close_all ended every one of %d: %d", opened, ends);
    CHECK(ev_wait(&ev_ended, ended_before + opened), "close_all finished ending all listeners");
    pion_core_listen_next(300, lids[opened - 1]);
    CHECK(take(&a) && a.id == 300 && !strcmp(a.text, "{\"end\":true}"), "the last one ended too");
  }

  // an answer to a call made before the core closed is dropped
  pion_core_listen_open(37, "127.0.0.1", 9, 0);
  CHECK(take(&a) && a.id == 37 && a.kind == 0, "a third listener");
  int l4 = number_of(a.text, "id");
  w_before = ev_count(&ev_waiter);
  ended_before = ev_count(&ev_ended);
  int dropped_before = ev_count(&ev_dropped);
  pion_core_listen_next(38, l4);
  CHECK(ev_count(&ev_waiter) == w_before + 1 && none_queued(), "stale-gen call waits");
  pion_core_secure_close();
  pion_core_listen_close_all();
  CHECK(ev_wait(&ev_ended, ended_before + 1), "third listener closed");
  CHECK(ev_wait(&ev_dropped, dropped_before + 1), "stale-generation answer dropped");
  CHECK(none_queued(), "nothing answered of a generation before");
}

int main(void) {
  ca_test_on_enqueued = on_enqueued;
  ca_test_on_waiter = on_waiter;
  ca_test_on_ended = on_ended;
  cs_test_on_dropped = on_dropped;
  kept_read();
  picked();
  listen_calls();
  if (bad) {
    fprintf(stderr, "core_app_calls_test: %d failed\n", bad);
    return 1;
  }
  printf("core_app_calls_test: ok\n");
  return 0;
}
