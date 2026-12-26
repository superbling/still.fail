// The runner processes of one id, found by what they were started with (`stillfail-runner --dir <dir> --id <id> … --
// <program>`) and ended with their agents. A runner detaches from the launcher the station started and writes its
// `<id>.json` only once the disk lets it, so neither the launcher's pid nor that file says whether one runs: its
// command line does, from its first moment to its last, whatever release started it.
#define _GNU_SOURCE
#include <stdint.h>

#ifdef _WIN32
// (a runner there is served on a named pipe, no file, and says so to its station once it is up: runner_win.c)
#define WIN32_LEAN_AND_MEAN
#include <stdlib.h>
#include <windows.h>
#include <tlhelp32.h>
#include "../../../station/packages/host_shim/native/runner_program_win.h"

int hu_runner_count(const char *dir, const char *id) { (void)dir; (void)id; return -1; }
int hu_runner_is(int pid, const char *dir, const char *id) { (void)pid; (void)dir; (void)id; return 0; }
int hu_runner_held(int pid) { (void)pid; return -1; }
int hu_group_over(int pgid, int wait_ms) { (void)pgid; (void)wait_ms; return 1; }
// (nothing is left to reap there: its end is the system's to say)
int hu_process_over(int pid, int group) { (void)pid; (void)group; return 0; }
int hu_runner_end(const char *dir, const char *id, int launcher, uint64_t since, int wait_ms) {
    (void)dir; (void)id; (void)launcher; (void)since; (void)wait_ms;
    return -1;
}

enum { TREE_MOST = 1024, TREE_ROUNDS = 8, START_SLACK_MS = 60000, CLOCK_SLACK_MS = 1000 };

typedef struct {
    DWORD pid;
    HANDLE h;
    uint64_t start;
} Member;

// When the process of `h` began (ms, the wall's). 0: not known.
static uint64_t began(HANDLE h) {
    FILETIME c, e, k, u;
    if (!GetProcessTimes(h, &c, &e, &k, &u)) return 0;
    return (((uint64_t)c.dwHighDateTime << 32) | c.dwLowDateTime) / 10000 - 11644473600000ULL;
}

static int is_live(HANDLE h) { return WaitForSingleObject(h, 0) == WAIT_TIMEOUT; }

// When process `pid`, which its caller still holds, began (ms, the wall's). 0: not known.
uint64_t hu_proc_start(int pid) {
    HANDLE h = pid > 4 ? OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, (DWORD)pid) : NULL;
    uint64_t at = h ? began(h) : 0;
    if (h) CloseHandle(h);
    return at;
}

// Whether `pid` runs, and no runner has it any more: Windows gives a pid out again, at times at once, so that when its
// process began does not tell it from the runner. It is told by its program, or by its name in the system's list where
// nobody may open it (a system service's as a rule).
int hu_runner_pid_taken(int pid) {
    if (pid <= 4) return 0;
    HANDLE h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE, FALSE, (DWORD)pid);
    if (!h) return GetLastError() == ERROR_ACCESS_DENIED && !sf_runner_named((DWORD)pid);
    int taken = is_live(h) && sf_other_program(h);
    CloseHandle(h);
    return taken;
}

// Whether the runner that ran as `pid` when it said `started` runs still. -1: not known.
static int runner_live(int pid, uint64_t started) {
    HANDLE h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE, FALSE, (DWORD)pid);
    // (one nobody may open is a system service's as a rule: Windows started again since, and its pid is given out again)
    if (!h) return GetLastError() == ERROR_INVALID_PARAMETER || !sf_runner_named((DWORD)pid) ? 0 : -1;
    int live = is_live(h);
    if (live) {
        // (one that began later, or is no runner, has its pid since: `hu_runner_pid_taken` must say the same, or a new
        // agent is started and the one before not ended)
        uint64_t at = began(h);
        live = sf_other_program(h) ? 0 : !at ? -1 : at <= started + CLOCK_SLACK_MS;
    }
    CloseHandle(h);
    return live;
}

static int is_member(const Member *m, int n, DWORD pid) {
    for (int i = 0; i < n; i++)
        if (m[i].pid == pid) return i;
    return -1;
}

// Ends the runner `pid` that said it began at `started` (ms), and with it its agent, which is in a job of that runner's.
// Waited for up to `wait_ms`. 1: ended. 0: it does not run (its pid none's, or another's). -1: it cannot be told, or may
// not be ended. -2: not over yet.
int hu_runner_stop(int pid, int64_t started, int wait_ms) {
    if (pid <= 4 || started <= 0) return 0;
    int live = runner_live(pid, (uint64_t)started);
    if (live <= 0) return live;
    HANDLE h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_TERMINATE | SYNCHRONIZE, FALSE, (DWORD)pid);
    if (!h) return GetLastError() == ERROR_INVALID_PARAMETER ? 0 : -1;
    uint64_t at = began(h);
    int is = sf_runner_of(h), said = -1;
    // (asked again of what is held now)
    if (at && is >= 0) {
        if (!is || at > (uint64_t)started + CLOCK_SLACK_MS || at + START_SLACK_MS < (uint64_t)started) said = 0;
        else if (TerminateProcess(h, 1) || !is_live(h)) said = WaitForSingleObject(h, wait_ms > 0 ? (DWORD)wait_ms : 0) == WAIT_OBJECT_0 ? 1 : -2;
    }
    CloseHandle(h);
    return said;
}

// Ends the agent `pid` of a runner that ended without it, and all it started: a release from before left one so
// whenever its station ended, for a runner ended with the station while its agent went on. It is that agent alone where
// the system names that runner as its parent, it began as the runner said it was starting it (`started`, ms), and the
// runner is over. Waited for up to `wait_ms`. 1: ended. 0: none runs. -1: it cannot be told, and nothing was ended.
// -2: not over yet.
// Whose it is is told before any right to end it is asked for, and the runner is asked after only for that agent: a pid
// may be a system service's since, and a chat whose agent is long gone would never start another.
int hu_orphan_end(int pid, int runner, int64_t started, int wait_ms) {
    if (pid <= 4 || runner <= 4 || started <= 0) return 0;
    Member *m = calloc(TREE_MOST, sizeof *m);
    if (!m) return -1;
    int n = 0, said = -2;
    uint64_t until = GetTickCount64() + (uint64_t)(wait_ms > 0 ? wait_ms : 0);
    // (looked through again until nobody new is there: one may have been started as the others were ended)
    for (int round = 0; round < TREE_ROUNDS; round++) {
        HANDLE snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        PROCESSENTRY32W e = {.dwSize = sizeof e};
        if (snap == INVALID_HANDLE_VALUE) { said = n ? -2 : -1; goto out; }
        int before = n;
        if (!n) {
            for (BOOL more = Process32FirstW(snap, &e); more; more = Process32NextW(snap, &e)) {
                if (e.th32ProcessID != (DWORD)pid || e.th32ParentProcessID != (DWORD)runner) continue;
                HANDLE h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE, FALSE, (DWORD)pid);
                if (!h) { said = GetLastError() == ERROR_INVALID_PARAMETER ? 0 : -1; CloseHandle(snap); goto out; }
                // (one that has just ended is told the same way: what it started is ended only where it is that agent)
                uint64_t at = began(h);
                int its = !at ? -1 : at + CLOCK_SLACK_MS >= (uint64_t)started && at <= (uint64_t)started + START_SLACK_MS;
                int live = its > 0 ? runner_live(runner, (uint64_t)started) : 0;
                // (the handle held keeps the pid this process's own)
                HANDLE its_end = its > 0 && !live ? OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_TERMINATE | SYNCHRONIZE, FALSE, (DWORD)pid) : NULL;
                if (!its_end && its > 0 && !live && !is_live(h)) its_end = h;
                else CloseHandle(h);
                if (!its_end) {
                    said = its > 0 ? (live > 0 ? 0 : -1) : its;
                    CloseHandle(snap);
                    goto out;
                }
                m[n++] = (Member){(DWORD)pid, its_end, at};
                break;
            }
            // (gone, or its pid is another's: what it started has no way back to it)
            if (!n) { said = 0; CloseHandle(snap); goto out; }
        }
        // A child is of the tree where its parent is, and it began after that one: a pid is given out again.
        for (int grew = 1; grew;) {
            grew = 0;
            for (BOOL more = Process32FirstW(snap, &e); more; more = Process32NextW(snap, &e)) {
                int p = is_member(m, n, e.th32ParentProcessID);
                if (p < 0 || n == TREE_MOST || is_member(m, n, e.th32ProcessID) >= 0 || e.th32ProcessID == GetCurrentProcessId()) continue;
                HANDLE h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_TERMINATE | SYNCHRONIZE, FALSE, e.th32ProcessID);
                if (!h) continue;
                uint64_t at = began(h);
                if (!at || at < m[p].start) { CloseHandle(h); continue; }
                m[n++] = (Member){e.th32ProcessID, h, at};
                grew = 1;
            }
        }
        CloseHandle(snap);
        if (n == before) { said = 1; break; }
        for (int i = before; i < n; i++) TerminateProcess(m[i].h, 1);
        for (int i = before; i < n; i++) {
            uint64_t now = GetTickCount64();
            if (WaitForSingleObject(m[i].h, now < until ? (DWORD)(until - now) : 0) != WAIT_OBJECT_0) goto out;
        }
    }
out:
    for (int i = 0; i < n; i++) CloseHandle(m[i].h);
    free(m);
    return said;
}
#else
int hu_orphan_end(int pid, int runner, long long started, int wait_ms) {
    (void)pid; (void)runner; (void)started; (void)wait_ms;
    return 0;
}
int hu_runner_stop(int pid, long long started, int wait_ms) {
    (void)pid; (void)started; (void)wait_ms;
    return 0;
}
int hu_runner_pid_taken(int pid) { (void)pid; return 0; }
#include <errno.h>
#include <limits.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/types.h>
#include <time.h>
#include <unistd.h>
#ifdef __APPLE__
#include <libproc.h>
#include <sys/proc.h>
#include <sys/proc_info.h>
#include <sys/socket.h>
#include <sys/socketvar.h>
#else
#include <dirent.h>
#include <fcntl.h>
#include <sys/stat.h>
#endif

extern int host_proc_said(int pid, int what, char *buf, int cap);

enum { ARGS_CAP = 1 << 20, RUNNERS_MOST = 32, KIN_MOST = 4096 };

typedef struct {
    int pid, ppid, pgid, sid;
    // Its state as Linux says it ('T' stopped, 'D' in the kernel, 'Z' over).
    char state;
    // When it started, in the system's own unit: a pid with another start is another process.
    uint64_t start;
    // The name of the program's file, its first 15 bytes (both systems keep no more).
    char name[16];
} Proc;

static const char RUNNER[] = "stillfail-runner";

// 0: `pid` read. -1: gone, or not readable.
static int look(int pid, Proc *p) {
#ifdef __APPLE__
    struct proc_bsdinfo b;
    // (1: one that is over and not reaped yet is told too)
    if (proc_pidinfo(pid, PROC_PIDTBSDINFO, 1, &b, (int)sizeof b) != (int)sizeof b) return -1;
    p->pid = pid;
    snprintf(p->name, sizeof p->name, "%.*s", (int)sizeof b.pbi_comm, b.pbi_comm);
    p->ppid = (int)b.pbi_ppid;
    p->pgid = (int)b.pbi_pgid;
    p->sid = (int)getsid(pid);
    p->state = b.pbi_status == SZOMB ? 'Z' : b.pbi_status == SSTOP ? 'T' : 'R';
    p->start = b.pbi_start_tvsec * 1000000u + b.pbi_start_tvusec;
    return 0;
#else
    char path[64], buf[4096];
    snprintf(path, sizeof path, "/proc/%d/stat", pid);
    FILE *f = fopen(path, "re");
    if (!f) return -1;
    size_t n = fread(buf, 1, sizeof buf - 1, f);
    fclose(f);
    buf[n] = '\0';
    char *open = strchr(buf, '('), *s = strrchr(buf, ')');
    unsigned long long start = 0;
    int threads = 0;
    if (!open || !s || sscanf(s + 1, " %c %d %d %d %*d %*d %*u %*u %*u %*u %*u %*u %*u %*d %*d %*d %*d %d %*d %llu",
                     &p->state, &p->ppid, &p->pgid, &p->sid, &threads, &start) != 6) return -1;
    // (its first thread alone has ended: the others run on)
    if (p->state == 'Z' && threads > 1) p->state = 'S';
    p->pid = pid;
    p->start = start;
    *s = '\0';
    snprintf(p->name, sizeof p->name, "%s", open + 1);
    return 0;
#endif
}

// When `pid` started, in the unit of `Proc.start`, over and not reaped too. 0: not known.
uint64_t hu_proc_start(int pid) {
    Proc p;
    return pid > 1 && look(pid, &p) == 0 ? p.start : 0;
}

static int over(const Proc *was) {
    Proc now;
    return look(was->pid, &now) != 0 || now.start != was->start || now.state == 'Z' || now.state == 'X';
}

// This user's processes (`mine` 0, Linux: everybody's). NULL: the system does not list them.
static int *pids_listed(int mine, int *count) {
    int cap = 1024, n = 0;
    int *out = malloc((size_t)cap * sizeof *out);
    if (!out) return NULL;
#ifdef __APPLE__
    (void)mine;
    for (;;) {
        int got = proc_listpids(PROC_UID_ONLY, (uint32_t)geteuid(), out, cap * (int)sizeof *out);
        if (got <= 0) { free(out); return NULL; }
        n = got / (int)sizeof *out;
        if (n < cap) break;
        cap *= 2;
        int *more = realloc(out, (size_t)cap * sizeof *out);
        if (!more) { free(out); return NULL; }
        out = more;
    }
#else
    DIR *d = opendir("/proc");
    if (!d) { free(out); return NULL; }
    struct dirent *e;
    while ((e = readdir(d))) {
        char *end;
        long pid = strtol(e->d_name, &end, 10);
        struct stat st;
        if (*end || pid <= 1 || pid > INT_MAX || (mine && (fstatat(dirfd(d), e->d_name, &st, 0) || st.st_uid != geteuid()))) continue;
        if (n == cap) {
            cap *= 2;
            int *more = realloc(out, (size_t)cap * sizeof *out);
            if (!more) { free(out); closedir(d); return NULL; }
            out = more;
        }
        out[n++] = (int)pid;
    }
    closedir(d);
#endif
    *count = n;
    return out;
}

static int *pids_of_user(int *count) { return pids_listed(1, count); }

static int same_dir(const char *said, const char *dir, const char *real) {
    char a[PATH_MAX];
    return !strcmp(said, dir) || (real && realpath(said, a) && !strcmp(a, real));
}

// What `pid` was started with, NUL-ended each, into `args` (ARGS_CAP + 1 bytes, a NUL after them): how many bytes, as
// many as fit. -1: not readable.
static int args_of(int pid, char *args) {
#ifdef __APPLE__
    int n = host_proc_said(pid, 2, args, ARGS_CAP);
#else
    char path[64];
    snprintf(path, sizeof path, "/proc/%d/cmdline", pid);
    int fd = open(path, O_RDONLY | O_CLOEXEC), n = 0;
    if (fd < 0) return -1;
    while (n < ARGS_CAP) {
        ssize_t got = read(fd, args + n, (size_t)(ARGS_CAP - n));
        if (got < 0 && errno == EINTR) continue;
        if (got < 0) n = -1;
        if (got <= 0) break;
        n += (int)got;
    }
    close(fd);
#endif
    if (n >= 0) args[n] = '\0';
    return n;
}

// Whether `p` was started as the runner `id` of `dir`: 1 yes, 0 no, -1 not known (a runner by its name, and what it was
// started with is not readable, or cut short before its `--` with no other id or directory said). No other process is asked what it was started with: that may
// have to come from the disk. `args`: ARGS_CAP + 1 bytes to read into.
static int is_runner(const Proc *p, const char *dir, const char *real, const char *id, char *args) {
    if (strncmp(p->name, RUNNER, sizeof p->name - 1)) return 0;
    int n = args_of(p->pid, args);
    // (none, or another name than its own: it is exiting, or wrote over them)
    if (n <= 0 || !*args) return -1;
    int whole = args[n - 1] == '\0' && n < ARGS_CAP;
    int at = (int)strlen(args) + 1;
    if (at > n) return -1;
    const char *base = strrchr(args, '/');
    if (strncmp(base ? base + 1 : args, RUNNER, sizeof RUNNER - 1)) return -1;
    const char *id_said = NULL, *dir_said = NULL;
    // (as cli.pion reads them: each with its value, up to `--`)
    while (at < n && strcmp(args + at, "--")) {
        const char *key = args + at;
        at += (int)strlen(key) + 1;
        if (at >= n) break;
        const char *value = args + at;
        at += (int)strlen(value) + 1;
        if (!strcmp(key, "--id")) id_said = value;
        else if (!strcmp(key, "--dir")) dir_said = value;
    }
    // (cut short: the last word read is perhaps the start of a longer one)
    if (whole ? at >= n : at + 2 >= n) {
        if (whole || (id_said && id_said + strlen(id_said) + 1 < args + n && strcmp(id_said, id))) return 0;
        return dir_said && dir_said + strlen(dir_said) + 1 < args + n && !same_dir(dir_said, dir, real) ? 0 : -1;
    }
    return id_said && dir_said && !strcmp(id_said, id) && same_dir(dir_said, dir, real);
}

static int held(int pid);

// The runners `id` of `dir` running now, the launcher of one too until it is let go. With a `launcher`, those alone that
// come of the start whose launcher is, or was, that process, begun at `since`: itself, its child, or one begun since
// that left it and that no station is connected to (not known, where that is not readable). One of the same id from before is another start's, its turn perhaps
// under way. -1: not known.
static int find_once(const char *dir, const char *id, int launcher, uint64_t since, Proc *out) {
    if (!dir || !*dir || !id || !*id) return -1;
    char realbuf[PATH_MAX];
    const char *real = realpath(dir, realbuf);
    int all = 0, n = 0, unknown = 0;
    int *pids = pids_of_user(&all);
    char *args = malloc(ARGS_CAP + 1);
    if (!pids || !args) { free(pids); free(args); return -1; }
    for (int i = 0; i < all && n >= 0; i++) {
        Proc p, again;
        if (pids[i] <= 1 || pids[i] == getpid() || look(pids[i], &p) || strchr("ZX", p.state)) continue;
        // (the launcher and its child are that start's whatever the clock says: it may have been set back between them)
        int left = launcher > 1 && p.pid != launcher && p.ppid != launcher;
        if (left && p.start < since) continue;
        int is = is_runner(&p, dir, real, id, args);
        if (!is) continue;
        int other = left ? held(p.pid) : 0;
        if (other > 0) continue;
        if (other < 0) is = -1;
        if (look(pids[i], &again) || again.start != p.start || strchr("ZX", again.state)) continue;
        if (is < 0) unknown = 1;
        else if (n == RUNNERS_MOST) n = -1;
        else out[n++] = again;
    }
    free(pids);
    free(args);
    return unknown ? -1 : n;
}

static int64_t now_ms(void) {
    struct timespec t;
    clock_gettime(CLOCK_MONOTONIC, &t);
    return (int64_t)t.tv_sec * 1000 + t.tv_nsec / 1000000;
}

static void pause_ms(int ms) {
    struct timespec t = { ms / 1000, (long)(ms % 1000) * 1000000L };
    nanosleep(&t, NULL);
}

// `find_once`, again until `until` while it is not known: one exiting says no more what it was started with, and is over
// in a moment.
static int find(const char *dir, const char *id, int launcher, uint64_t since, Proc *out, int64_t until) {
    for (;;) {
        int n = find_once(dir, id, launcher, since, out);
        if (n >= 0 || now_ms() >= until) return n;
        pause_ms(5);
    }
}

int hu_runner_count(const char *dir, const char *id) {
    Proc found[RUNNERS_MOST];
    return find(dir, id, 0, 0, found, now_ms() + 500);
}

// Whether `pid` was started as the runner `id` of `dir`: 1 yes, 0 no (or gone), -1 not known.
int hu_runner_is(int pid, const char *dir, const char *id) {
    Proc p;
    if (pid <= 1 || !dir || !id || look(pid, &p) || strchr("ZX", p.state)) return 0;
    char realbuf[PATH_MAX];
    char *args = malloc(ARGS_CAP + 1);
    if (!args) return -1;
    int is = is_runner(&p, dir, realpath(dir, realbuf), id, args);
    free(args);
    // (one just over is asked nothing more)
    return is < 0 && over(&p) ? 0 : is;
}

// Whether a station is connected to the runner `pid`: 1 yes, 0 no, -1 not known. Its socket's file says nothing of it:
// a connection made before the file went goes on, with a turn on it.
static int held(int pid) {
#ifdef __APPLE__
    int size = proc_pidinfo(pid, PROC_PIDLISTFDS, 0, NULL, 0);
    if (size <= 0) return -1;
    size += 32 * (int)sizeof(struct proc_fdinfo);
    struct proc_fdinfo *fds = malloc((size_t)size);
    if (!fds) return -1;
    int got = proc_pidinfo(pid, PROC_PIDLISTFDS, 0, fds, size);
    int is = got <= 0 ? -1 : 0;
    for (int i = 0; i < got / (int)sizeof *fds && is == 0; i++) {
        if (fds[i].proc_fdtype != PROX_FDTYPE_SOCKET) continue;
        struct socket_fdinfo s;
        if (proc_pidfdinfo(pid, fds[i].proc_fd, PROC_PIDFDSOCKETINFO, &s, (int)sizeof s) != (int)sizeof s) is = -1;
        else if (s.psi.soi_family == AF_UNIX && (s.psi.soi_state & SOI_S_ISCONNECTED)) is = 1;
    }
    free(fds);
    return is;
#else
    char path[64], line[4096];
    unsigned long inodes[256];
    int n = 0, is = 0;
    snprintf(path, sizeof path, "/proc/%d/fd", pid);
    DIR *d = opendir(path);
    if (!d) return -1;
    struct dirent *e;
    errno = 0;
    while (is == 0 && (e = readdir(d))) {
        char to[128];
        if (e->d_name[0] == '.') continue;
        ssize_t len = readlinkat(dirfd(d), e->d_name, to, sizeof to - 1);
        if (len < 0) {
            if (errno == ENOENT) continue;
            is = -1;
            break;
        }
        to[len] = '\0';
        unsigned long inode;
        if (sscanf(to, "socket:[%lu]", &inode) != 1) continue;
        if (n == 256) is = -1;
        else inodes[n++] = inode;
    }
    closedir(d);
    if (is || n == 0) return is;
    snprintf(path, sizeof path, "/proc/%d/net/unix", pid);
    FILE *f = fopen(path, "re");
    if (!f) return -1;
    while (is == 0 && fgets(line, sizeof line, f)) {
        unsigned state;
        unsigned long inode;
        // (Num: RefCount Protocol Flags Type St Inode Path; 03: connected)
        if (sscanf(line, "%*s %*s %*s %*s %*s %x %lu", &state, &inode) != 2 || state != 3) continue;
        for (int i = 0; i < n; i++) if (inodes[i] == inode) is = 1;
    }
    if (ferror(f)) is = -1;
    fclose(f);
    return is;
#endif
}

int hu_runner_held(int pid) {
    return pid > 1 ? held(pid) : -1;
}

static int among(const Proc *ps, int n, int pid) {
    for (int i = 0; i < n; i++) if (ps[i].pid == pid) return 1;
    return 0;
}

static void signal_all(const Proc *ps, int n, int sig) {
    for (int i = 0; i < n; i++) if (!over(&ps[i])) kill(ps[i].pid, sig);
}

// Waits until each of `ps` is over. 0: one was not by `until`.
static int all_over(const Proc *ps, int n, int64_t until) {
    for (int i = 0; i < n; i++)
        while (!over(&ps[i])) {
            if (now_ms() >= until) return 0;
            pause_ms(5);
        }
    return 1;
}

static int ended(const Proc *p) { return p->state == 'Z' || p->state == 'X'; }

#ifndef __APPLE__
// Whether a `/proc` mounted here hides processes from some users (`hidepid`), or that cannot be read. Which of several
// mounts is the one looked at is not asked.
static int proc_hides(void) {
    FILE *f = fopen("/proc/self/mountinfo", "re");
    if (!f) return 1;
    char *line = NULL;
    size_t cap = 0;
    int hides = 0;
    while (!hides && getline(&line, &cap, f) > 0) {
        const char *how = strstr(line, "hidepid=");
        hides = how && how[8] != '0' && strncmp(how + 8, "off", 3);
    }
    if (ferror(f)) hides = 1;
    free(line);
    fclose(f);
    return hides;
}
#endif

// The processes that may be in the group `pgid`, whoever's they are. NULL: the system does not list them all.
static int *pids_near(int pgid, int *count) {
#ifdef __APPLE__
    int cap = 256;
    for (;;) {
        int *out = malloc((size_t)cap * sizeof *out);
        if (!out) return NULL;
        int got = proc_listpids(PROC_PGRP_ONLY, (uint32_t)pgid, out, cap * (int)sizeof *out);
        if (got > 0 && got / (int)sizeof *out < cap) { *count = got / (int)sizeof *out; return out; }
        free(out);
        if (got <= 0) return NULL;
        cap *= 2;
    }
#else
    (void)pgid;
    // (it would not say who else is in the group)
    if (proc_hides()) return NULL;
    return pids_listed(0, count);
#endif
}

// Whether every process of the group `pgid` was seen to be over: 1 yes, 0 one runs, -1 not known (one could not be
// looked at, or none was seen).
static int group_ended(int pgid) {
    Proc p;
    // (most often its leader runs, and nobody else need be asked)
    if (!look(pgid, &p) && p.pgid == pgid && !ended(&p)) return 0;
    int all = 0, seen = 0, is = 1;
    int *pids = pids_near(pgid, &all);
    if (!pids) return -1;
    for (int i = 0; i < all && is > 0; i++) {
        if (pids[i] <= 1) continue;
        if (look(pids[i], &p)) {
            // (gone since it was listed; else it may be of the group)
            if (kill(pids[i], 0) && errno == ESRCH) continue;
            is = -1;
        } else if (p.pgid == pgid) {
            seen = 1;
            if (!ended(&p)) is = 0;
        }
    }
    free(pids);
    return is > 0 && !seen ? -1 : is;
}

// Whether nothing runs in the group `pgid`, waited for up to `wait_ms`: 1 yes, 0 one does still, -1 not known. (`kill`
// alone finds those over and not reaped too.)
int hu_group_over(int pgid, int wait_ms) {
    if (pgid <= 1) return -1;
    int64_t until = now_ms() + (wait_ms > 0 ? wait_ms : 0);
    for (;;) {
        if (kill(-pgid, 0) && errno == ESRCH) return 1;
        int is = group_ended(pgid);
        // (asked twice: one that ended as they were looked through may have started another just before)
        if (is > 0) is = group_ended(pgid);
        if (is > 0) return 1;
        if (now_ms() >= until) return is;
        pause_ms(5);
    }
}

// Whether `pid` (`group`: every process of the group it leads) has ended and only waits for its parent to reap it, which
// `kill` does not tell from one that runs. 0: it runs, or is not known to have ended.
int hu_process_over(int pid, int group) {
    Proc p;
    return group ? hu_group_over(pid, 0) == 1 : pid > 1 && !look(pid, &p) && ended(&p);
}

// Ends every runner `id` of `dir` with its agent, and waits until all of them are over; with a `launcher` begun at
// `since`, those of its start alone (`of_start`). How many there were; -1: not known; -2: one is not over yet (killed,
// but still in a call of the kernel's, a disk's); -3: a station is connected to one, or whether it is could not be read,
// and none was ended (never said with a `launcher`).
int hu_runner_end(const char *dir, const char *id, int launcher, uint64_t since, int wait_ms) {
    if (launcher > 1 && !since) return -1;
    int64_t until = now_ms() + wait_ms;
    int ended = 0;
    // (again until none is found: a launcher seen may have let its runner go just before it was stopped)
    for (int round = 0; round < 8; round++) {
        Proc rs[RUNNERS_MOST];
        int n = find(dir, id, launcher, since, rs, until);
        if (n <= 0) return n < 0 ? -1 : ended;
        if (launcher <= 1)
            for (int i = 0; i < n; i++) if (held(rs[i].pid) != 0) return -3;
        // Stopped first, so that it starts no agent once its agents were looked for. One in the kernel stops as it
        // comes back from there.
        signal_all(rs, n, SIGSTOP);
        int64_t stop_by = now_ms() + 1000;
        for (int i = 0; i < n; i++) {
            Proc p;
            while (!look(rs[i].pid, &p) && p.start == rs[i].start && !strchr("TtDZX", p.state) && now_ms() < stop_by)
                pause_ms(1);
        }
        if (launcher <= 1)
            for (int i = 0; i < n; i++)
                if (!over(&rs[i]) && held(rs[i].pid) != 0) { signal_all(rs, n, SIGCONT); return -3; }
        // Its agent (a child of its own) and what runs in the agent's group: of the runner's session, or of a terminal's
        // the agent leads.
        int all = 0, kin_n = 0, full = 0;
        int *pids = pids_of_user(&all);
        Proc *kin = malloc(KIN_MOST * sizeof *kin);
        if (!pids || !kin) {
            free(pids);
            free(kin);
            signal_all(rs, n, SIGCONT);
            return -1;
        }
        for (int i = 0; i < all; i++) {
            Proc p;
            if (pids[i] <= 1 || pids[i] == getpid() || among(rs, n, pids[i]) || look(pids[i], &p)) continue;
            if (!among(rs, n, p.ppid) && !among(rs, n, p.sid)) continue;
            if (kin_n == KIN_MOST) { full = 1; break; }
            kin[kin_n++] = p;
        }
        free(pids);
        for (int i = 0; i < kin_n; i++) {
            if (over(&kin[i])) continue;
            if (kin[i].pgid > 1 && kin[i].pgid != getpgrp() && !among(rs, n, kin[i].pgid) &&
                (kin[i].pgid == kin[i].pid || among(rs, n, kin[i].sid))) kill(-kin[i].pgid, SIGKILL);
            kill(kin[i].pid, SIGKILL);
        }
        signal_all(rs, n, SIGKILL);
        int done = all_over(rs, n, until) && all_over(kin, kin_n, until);
        free(kin);
        if (!done || full) return -2;
        ended += n;
    }
    return -2;
}
#endif
