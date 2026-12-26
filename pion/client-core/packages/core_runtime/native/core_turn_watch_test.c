// Tests for `core_turn_watch.h`: its parsing, its words and its plan on every platform; on Linux the watcher itself, on
// a thread of this process alone (the only signal sent goes to that thread by its id).
// Build & run:
//   cc -std=gnu11 -O2 -Wall -Wextra -Werror -fno-omit-frame-pointer core_turn_watch_test.c -lpthread -o t && ./t
// and again with -fsanitize=address,undefined and with -fsanitize=thread.

#undef NDEBUG
#define PION_CORE_TURN_WATCH_TEST
// Longer than this test may run: nothing in it passes by an answer given up on.
#define CTW_ANSWER_NS (3600000 * CTW_MS)
#include "core_turn_watch.h"

#include <assert.h>
#include <stdlib.h>

static void test_stat(void) {
    ctw_stat_t st;
    const char *plain = "123 (RenderThread) S 1 2 3 0 -1 4194304 10 0 5 0 700 30 0 0 20 0 90 0\n";
    assert(ctw_parse_stat(plain, strlen(plain), &st));
    assert(strcmp(st.comm, "RenderThread") == 0 && st.state == 'S' && st.cpu_ticks == 730);
    // A name with what separates the fields in it.
    const char *odd = "9 (a) R (b) D 1 2 3 0 -1 0 1 0 0 0 4 5 0 0";
    assert(ctw_parse_stat(odd, strlen(odd), &st));
    assert(strcmp(st.comm, "a) R (b") == 0 && st.state == 'D' && st.cpu_ticks == 9);
    const char *bad[] = {"", "1", "1 (x", "1 (x)", "1 (x) ", "1 () S 1", "1 (x) S 1 2 3", "1 (x) S 1 2 3 0 -1 0 1 0 0 0 4 z",
                         // (what stands between the letters' two cases is none: `\\` would end the JSON it is said in)
                         "1 (x) \\ 1 2 3 0 -1 0 1 0 0 0 4 5", "1 (x) [ 1 2 3 0 -1 0 1 0 0 0 4 5", "1 (x) ] 1 2 3 0 -1 0 1 0 0 0 4 5",
                         "1 (x) ^ 1 2 3 0 -1 0 1 0 0 0 4 5", "1 (x) _ 1 2 3 0 -1 0 1 0 0 0 4 5", "1 (x) ` 1 2 3 0 -1 0 1 0 0 0 4 5"};
    for (size_t i = 0; i < sizeof(bad) / sizeof(bad[0]); i++) assert(!ctw_parse_stat(bad[i], strlen(bad[i]), &st));
}

static void test_words(void) {
    char w[72];
    ctw_frame_word(w, sizeof(w), "/data/app/~~x==/p-1/base.apk!/lib/arm64-v8a/libinvar_android.so", NULL, 0x1a2b3c);
    assert(strcmp(w, "libinvar_android.so+1a2b3c") == 0);
    ctw_frame_word(w, sizeof(w), "/apex/com.android.runtime/lib64/bionic/libc.so", "madvise", 0x99);
    assert(strcmp(w, "libc.so:madvise") == 0);
    ctw_frame_word(w, sizeof(w), NULL, NULL, 0);
    assert(strcmp(w, "?") == 0);
    // Nothing that ends a JSON string, and never a longer word than there is room for.
    ctw_frame_word(w, sizeof(w), "/a/b\"c\\d\n.so", "f\"", 0);
    assert(strcmp(w, "b_c_d_.so:f_") == 0);
    char longest[200];
    memset(longest, 'n', sizeof(longest) - 1);
    longest[sizeof(longest) - 1] = '\0';
    ctw_frame_word(w, sizeof(w), longest, longest, 0);
    assert(strlen(w) == 65);
}

static void test_said(void) {
    ctw_report_t r;
    char out[CTW_SAID_MAX];
    memset(&r, 0, sizeof(r));
    r.lag_ms = -1;
    r.sys = -2;
    assert(ctw_said(&r, out, sizeof(out)) == 0);
    r.n = 1;
    r.looks[0] = (ctw_look_t){50, 0, 'R'};
    size_t n = ctw_said(&r, out, sizeof(out));
    assert(n == strlen(out) && strcmp(out, "{\"at\":[50],\"st\":\"R\",\"late\":0}") == 0);
    r.n = 2;
    r.looks[1] = (ctw_look_t){73, 3, 'D'};
    r.lag_ms = 21;
    r.sys = -1;
    strcpy(r.wchan, "rwsem_down_read_slowpath");
    r.busy_n = 1;
    r.busy_window_ms = 23;
    r.busy[0] = (ctw_busy_t){"RenderThread", 'R', 20};
    r.frames_n = 2;
    strcpy(r.frames[0], "libc.so:memcpy");
    strcpy(r.frames[1], "libinvar_android.so+12ab");
    ctw_said(&r, out, sizeof(out));
    assert(strcmp(out, "{\"at\":[50,73],\"st\":\"RD\",\"late\":3,\"lag\":21,\"sys\":-1,\"wchan\":\"rwsem_down_read_slowpath\","
                       "\"win\":23,\"top\":[[\"RenderThread\",\"R\",20]],"
                       "\"pc\":[\"libc.so:memcpy\",\"libinvar_android.so+12ab\"]}") == 0);
    // A state that is no letter is never said as it is.
    r.looks[0].state = '\\';
    r.looks[1].state = '"';
    r.busy[0].state = '\0';
    ctw_said(&r, out, sizeof(out));
    assert(strstr(out, "\"st\":\"??\",") != NULL && strstr(out, "[\"RenderThread\",\"?\",20]") != NULL && strchr(out, '\\') == NULL);
    // Everything as long as it can be: under the bound still, closed, and the innermost frames kept.
    r.n = CTW_LOOKS;
    for (int i = 0; i < CTW_LOOKS; i++) r.looks[i] = (ctw_look_t){2147483647, 2147483647, 'D'};
    r.lag_ms = 2147483647;
    r.sys = 9223372036854775807L;
    memset(r.wchan, 'w', sizeof(r.wchan) - 1);
    r.busy_n = 2;
    r.busy_window_ms = 2147483647;
    for (int i = 0; i < 2; i++) r.busy[i] = (ctw_busy_t){"fifteen letters", 'R', 2147483647};
    r.frames_n = CTW_FRAMES;
    for (int i = 0; i < CTW_FRAMES; i++) memset(r.frames[i], 'a' + i, 65);
    n = ctw_said(&r, out, sizeof(out));
    assert(n == strlen(out) && n < CTW_SAID_MAX);
    assert(strcmp(out + n - 3, "\"]}") == 0 && strstr(out, "\"pc\":[\"aaaa") != NULL);
}

static void test_walk(void) {
    // Records in a made-up stack: 0 -> 4 -> 8, the last one's caller unknown.
    uintptr_t s[12] = {0};
    uintptr_t lo = (uintptr_t)&s[0], hi = (uintptr_t)(&s[11] + 1), out[8];
    s[0] = (uintptr_t)&s[4];
    s[1] = 0x1001;
    s[4] = (uintptr_t)&s[8];
    s[5] = 0x1002;
    s[9] = 0x1003;
    assert(ctw_walk(lo, lo, hi, out, 8) == 3 && out[0] == 0x1001 && out[1] == 0x1002 && out[2] == 0x1003);
    assert(ctw_walk(lo, lo, hi, out, 2) == 2);
    // A record pointing inwards or at itself ends it; one outside the stack, at its very end or askew is never read.
    s[4] = lo;
    assert(ctw_walk(lo, lo, hi, out, 8) == 2);
    s[4] = (uintptr_t)&s[4];
    assert(ctw_walk(lo, lo, hi, out, 8) == 2);
    s[4] = hi + 64;
    assert(ctw_walk(lo, lo, hi, out, 8) == 2);
    assert(ctw_walk(0, lo, hi, out, 8) == 0 && ctw_walk(hi, lo, hi, out, 8) == 0);
    assert(ctw_walk((uintptr_t)&s[11], lo, hi, out, 8) == 0 && ctw_walk(lo + 1, lo, hi, out, 8) == 0);
}

static void test_plan(void) {
    ctw_plan_t p = {0, 0, 0};
    int64_t until = 0;
    // A quick turn: never looked at, then parked once quiet for long enough.
    assert(ctw_next(&p, 1, 10 * CTW_MS, 12 * CTW_MS, &until) == CTW_NAP && until == 60 * CTW_MS);
    assert(ctw_next(&p, 2, 10 * CTW_MS, 60 * CTW_MS, &until) == CTW_NAP && until == 110 * CTW_MS);
    assert(ctw_next(&p, 2, 10 * CTW_MS, 309 * CTW_MS, &until) == CTW_NAP);
    assert(ctw_next(&p, 2, 10 * CTW_MS, 310 * CTW_MS, &until) == CTW_PARK);
    // A turn begun while it naps is seen before its first look is due.
    assert(ctw_next(&p, 3, 1000 * CTW_MS, 1040 * CTW_MS, &until) == CTW_NAP && until == 1050 * CTW_MS);
    assert(ctw_next(&p, 3, 1000 * CTW_MS, 1050 * CTW_MS, &until) == CTW_LOOK && until == 1050 * CTW_MS && p.looks == 1);
    assert(ctw_next(&p, 3, 1000 * CTW_MS, 1051 * CTW_MS, &until) == CTW_NAP && until == 1070 * CTW_MS);
    // A watcher stopped past several looks takes one, late.
    assert(ctw_next(&p, 3, 1000 * CTW_MS, 1160 * CTW_MS, &until) == CTW_LOOK && until == 1070 * CTW_MS && p.looks == 4);
    assert(ctw_next(&p, 3, 1000 * CTW_MS, 1161 * CTW_MS, &until) == CTW_NAP && until == 1211 * CTW_MS);
    assert(ctw_next(&p, 3, 1000 * CTW_MS, 1250 * CTW_MS, &until) == CTW_LOOK && ctw_next(&p, 3, 1000 * CTW_MS, 1450 * CTW_MS, &until) == CTW_LOOK);
    // A turn that never ends is looked at no more, and lets the watcher park; the next is looked at from its start.
    assert(p.looks == CTW_LOOKS && ctw_next(&p, 3, 1000 * CTW_MS, 1699 * CTW_MS, &until) == CTW_NAP);
    assert(ctw_next(&p, 3, 1000 * CTW_MS, 1700 * CTW_MS, &until) == CTW_PARK);
    assert(ctw_next(&p, 5, 3000 * CTW_MS, 3050 * CTW_MS, &until) == CTW_LOOK && p.looks == 1);
}

#if defined(__linux__)

#include <semaphore.h>

// ThreadSanitizer hands a signal over only as the thread leaves what it waits in: no frames meanwhile.
#if defined(__SANITIZE_THREAD__)
#define SEES_FRAMES 0
#else
#define SEES_FRAMES 1
#endif

typedef struct {
    pthread_mutex_t gate;
    sem_t go;
    int ends;
} held_t;

// The turn's work: waits in the kernel for a lock this test holds until the watcher has said what it saw.
__attribute__((noinline)) static void turn_waits(held_t *h) {
    pthread_mutex_lock(&h->gate);
    pthread_mutex_unlock(&h->gate);
}

static int said_has(uint64_t seq, const char *word) {
    pthread_mutex_lock(&g_ctw.said_lock);
    int has = g_ctw.said_seq == seq && g_ctw.said_n > 0 && memmem(g_ctw.said, g_ctw.said_n, word, strlen(word)) != NULL;
    pthread_mutex_unlock(&g_ctw.said_lock);
    return has;
}

static void *turns(void *arg) {
    held_t *h = (held_t *)arg;
    char out[CTW_SAID_MAX + 1];
    char then[CTW_SAID_MAX + 1] = "";
    for (int i = 0; i < 1000; i++) {
        ctw_begin();
        ctw_end();
    }
    assert(g_ctw.state == 1 && g_ctw.sig != 0);
    // A turn stopped: it goes on once looked at.
    ctw_begin();
    (void)sem_post(&h->go);
    turn_waits(h);
    ctw_end();
    // (nothing is taken while the watcher writes: what it saw of this turn stays until it is taken)
    int64_t n;
    while ((n = ctw_take(out, CTW_SAID_MAX)) == 0) (void)sched_yield();
    assert(n < CTW_SAID_MAX);
    out[n] = '\0';
    printf("seen: %s\n", out);
    assert(strstr(out, "\"st\":\"S") != NULL && (!SEES_FRAMES || strstr(out, "\"pc\":[") != NULL) && strstr(out, "\"top\":[[\"") != NULL);
    assert(strchr(out, '/') == NULL && strstr(out, "0x") == NULL);
    // Never said of another turn (this one is quick, but a loaded machine may stop it long enough to be looked at).
    ctw_begin();
    ctw_end();
    n = ctw_take(then, CTW_SAID_MAX);
    then[n] = '\0';
    assert(strcmp(out, then) != 0);
    // Parked once quiet, and woken by the next turn alone.
    while (!__atomic_load_n(&g_ctw.parked, __ATOMIC_SEQ_CST)) (void)sched_yield();
    ctw_begin();
    assert(!__atomic_load_n(&g_ctw.parked, __ATOMIC_SEQ_CST));
    ctw_end();
    return NULL;
}

// Another thread of the process that runs all the while.
static int g_spin = 1;
static void *spins(void *arg) {
    (void)pthread_setname_np(pthread_self(), "spinner");
    while (__atomic_load_n(&g_spin, __ATOMIC_RELAXED)) {}
    return arg;
}

// A signal that could not be sent, and one that answers late: the next is asked all the same. No watcher runs yet; this
// thread is the core's and the watcher both.
static void test_asked(void) {
    ctw_watch_t *w = calloc(1, sizeof(*w));
    assert(w != NULL && g_ctw.state == 0);
    int self = ctw_gettid();
    __atomic_store_n(&g_ctw.tid, self, __ATOMIC_RELEASE);
    __atomic_store_n(&g_ctw.seq, 1, __ATOMIC_SEQ_CST);
    uint32_t asked = g_ctw.asked;
    g_ctw.sig = 1 << 20; // (no such signal: `tgkill` refuses it)
    ctw_look(w, 1, ctw_now_ns(), ctw_now_ns(), self);
    assert(!w->waiting && g_ctw.asked == asked + 1);
    // One sent before that answered it as `tgkill` was refused.
    __atomic_store_n(&g_ctw.answered, asked + 1, __ATOMIC_RELEASE);
    g_ctw.sig = ctw_take_signal();
    assert(g_ctw.sig != 0);
    ctw_look(w, 1, ctw_now_ns(), ctw_now_ns(), self);
    assert(g_ctw.asked == asked + 2);
    while (w->waiting) ctw_collect(w, ctw_now_ns() + CTW_MS);
    assert(g_ctw.answered == asked + 2 && w->r.frames_n > 0 && w->r.lag_ms >= 0);
    // A second signal with nothing asked since writes nothing.
    int64_t shot = g_ctw.shot_ns;
    assert(syscall(SYS_tgkill, getpid(), self, g_ctw.sig) == 0);
    (void)sched_yield();
    assert(g_ctw.shot_ns == shot && g_ctw.answered == asked + 2 && g_ctw.taking == 0);
    __atomic_store_n(&g_ctw.seq, 2, __ATOMIC_SEQ_CST);
    __atomic_store_n(&g_ctw.tid, 0, __ATOMIC_RELEASE);
    g_ctw.sig = 0;
    free(w);
}

// The core's thread ends with the watcher's signal undelivered: its turn never ended, or (`ends`) ended first, and then
// the watcher parks at once, waiting for no answer.
static void *ends_asked(void *arg) {
    held_t *h = (held_t *)arg;
    ctw_begin();
    sigset_t all;
    (void)sigfillset(&all);
    assert(pthread_sigmask(SIG_SETMASK, &all, NULL) == 0);
    (void)sem_post(&h->go);
    turn_waits(h);
    if (h->ends) {
        ctw_end();
        while (!__atomic_load_n(&g_ctw.parked, __ATOMIC_SEQ_CST)) (void)sched_yield();
    }
    return NULL;
}

static void test_ended(int ends) {
    held_t h = {.ends = ends};
    pthread_t t;
    assert(pthread_mutex_init(&h.gate, NULL) == 0 && sem_init(&h.go, 0, 0) == 0);
    pthread_mutex_lock(&h.gate);
    uint32_t slices = __atomic_load_n(&g_ctw.slices, __ATOMIC_ACQUIRE);
    assert(pthread_create(&t, NULL, ends_asked, &h) == 0);
    while (sem_wait(&h.go) != 0) {}
    // (until the watcher has looked its last and waits for the answer alone)
    while (__atomic_load_n(&g_ctw.slices, __ATOMIC_ACQUIRE) == slices) (void)sched_yield();
    pthread_mutex_unlock(&h.gate);
    assert(pthread_join(t, NULL) == 0);
    (void)sem_destroy(&h.go);
    (void)pthread_mutex_destroy(&h.gate);
}

static void test_watcher(void) {
    held_t h;
    pthread_t t, s;
    __atomic_store_n(&g_spin, 1, __ATOMIC_RELAXED);
    assert(pthread_mutex_init(&h.gate, NULL) == 0 && sem_init(&h.go, 0, 0) == 0);
    pthread_mutex_lock(&h.gate);
    assert(pthread_create(&s, NULL, spins, NULL) == 0 && pthread_create(&t, NULL, turns, &h) == 0);
    while (sem_wait(&h.go) != 0) {}
    uint64_t seq = __atomic_load_n(&g_ctw.seq, __ATOMIC_ACQUIRE);
    while (!said_has(seq, "\"top\":[[\"") || (SEES_FRAMES && !said_has(seq, "\"pc\":[\""))) (void)sched_yield();
    pthread_mutex_unlock(&h.gate);
    assert(pthread_join(t, NULL) == 0);
    __atomic_store_n(&g_spin, 0, __ATOMIC_RELAXED);
    assert(pthread_join(s, NULL) == 0);
    (void)sem_destroy(&h.go);
    (void)pthread_mutex_destroy(&h.gate);
}

#endif

int main(void) {
    test_stat();
    test_words();
    test_said();
    test_walk();
    test_plan();
#if defined(__linux__)
    (void)alarm(120);
    test_asked();
    test_watcher();
    // A core stopped and started again: another thread, watched as the first was.
    test_watcher();
    // And after one that never answers: its slow turn is seen with its frames, though the answer is waited for still.
    test_ended(0);
    test_watcher();
    test_ended(1);
    test_watcher();
#endif
    printf("core_turn_watch_test: ALL OK\n");
    return 0;
}
