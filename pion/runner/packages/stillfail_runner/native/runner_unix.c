#define _GNU_SOURCE
#include "runner.h"
#include <sys/ioctl.h>
#include <sys/un.h>
#include <sys/stat.h>
#include <sys/socket.h>
#include <sys/wait.h>
#include <unistd.h>
#include <signal.h>
#include <poll.h>
#include <time.h>
#include <fcntl.h>
#ifdef __APPLE__
#include <util.h>
#include <libproc.h>
#else
#include <pty.h>
#endif

static int listener = -1, client = -1, fd[2] = {-1, -1}, file[2] = {-1, -1}, input = -1, notify[2], ready = -1;
static pid_t child;
static bool exited, closing, failed[2];
// What an agent's stream gave that its file had no room for. Nothing more is read of that stream until it is written.
static struct {
  int n;
  uint64_t at, wait;
  uint8_t b[CHUNK];
} held[2];
static char socket_name[108], result[128];
static int status;
static void closefd(int *p) {
  if (*p >= 0)
    close(*p);
  *p = -1;
}
static int nonblock(int f) { return fcntl(f, F_SETFL, fcntl(f, F_GETFL) | O_NONBLOCK); }
static int clo(int f) { return fcntl(f, F_SETFD, FD_CLOEXEC); }
static int pair(int p[2]) { return pipe(p) || clo(p[0]) || clo(p[1]); }
static void changed(int sig) {
  int e = errno;
  (void)sig;
  ssize_t n = write(notify[1], "x", 1);
  (void)n;
  errno = e;
}
uint64_t rr_now(int wall) {
  struct timespec t;
  clock_gettime(wall ? CLOCK_REALTIME : CLOCK_MONOTONIC, &t);
  return (uint64_t)t.tv_sec * 1000 + t.tv_nsec / 1000000;
}
int rr_pid(void) { return getpid(); }
int rr_uid(void) { return geteuid(); }
int rr_win(void) { return 0; }
int rr_live(int pid, uint64_t start) {
  if (pid <= 1 || pid == getpid() || kill(pid, 0))
    return 0;
  uint64_t t = 0;
#ifdef __APPLE__
  struct proc_bsdinfo b;
  if (proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &b, sizeof b) == sizeof b)
    t = b.pbi_start_tvsec * 1000 + b.pbi_start_tvusec / 1000;
#else
  char path[80], buf[4096];
  snprintf(path, sizeof path, "/proc/%d/stat", pid);
  FILE *f = fopen(path, "r");
  if (!f)
    return 1;
  char *s = fgets(buf, sizeof buf, f) ? strrchr(buf, ')') : NULL;
  fclose(f);
  if (!s)
    return 1;
  char *v = strtok(s + 1, " ");
  for (int i = 0; i < 19 && v; i++)
    v = strtok(NULL, " ");
  if (!v)
    return 1;
  uint64_t ticks = strtoull(v, NULL, 10);
  long hz = sysconf(_SC_CLK_TCK);
  f = fopen("/proc/stat", "r");
  if (!f)
    return 1;
  while (fgets(buf, sizeof buf, f))
    if (!strncmp(buf, "btime ", 6) && hz > 0) {
      t = strtoull(buf + 6, NULL, 10) * 1000 + ticks * 1000 / hz;
      break;
    }
  fclose(f);
#endif
  return t <= start || t - start <= 60000;
}
static char resolved[PATH_MAX], canonical[PATH_MAX];
const char *rr_canonical(void) { return realpath(resolved, canonical) ? canonical : resolved; }
const char *rr_path(void) { return resolved; }
int rr_dir(const char *dir) {
  if (!dir || !*dir || strlen(dir) >= PATH_MAX)
    return -1;
  if (*dir == '/')
    strcpy(resolved, dir);
  else {
    if (!getcwd(resolved, sizeof resolved))
      return -1;
    size_t used = strlen(resolved);
    if (used + strlen(dir) + 2 > sizeof resolved)
      return -1;
    if (used > 1)
      resolved[used++] = '/';
    strcpy(resolved + used, dir);
  }
  size_t len = strlen(resolved);
  while (len > 1 && resolved[len - 1] == '/')
    resolved[--len] = 0;
  for (char *p = resolved + 1;; p++) {
    if (*p && *p != '/')
      continue;
    char saved = *p;
    *p = 0;
    if (mkdir(resolved, 0700) && errno != EEXIST)
      return -1;
    *p = saved;
    if (!saved)
      break;
  }

  return strlen(resolved);
}
int rr_session(void) {
  // Keep the listener and ready pipe out of the slots rr_ready redirects.
  for (int i = 0; i < 3; i++) {
    if (fcntl(i, F_GETFD) < 0 && (errno != EBADF || open("/dev/null", O_RDWR) != i))
      return -1;
  }
  if (getsid(0) == getpid() || setsid() >= 0)
    return 0;
  int p[2];
  if (pair(p))
    return -1;
  pid_t c = fork();
  if (c < 0)
    return -1;
  if (c == 0) {
    close(p[0]);
    ready = p[1];
    return setsid() < 0 ? -1 : 0;
  }
  close(p[1]);
  char b;
  ssize_t n;
  do
    n = read(p[0], &b, 1);
  while (n < 0 && errno == EINTR);
  if (n == 1)
    _exit(0);
  int st = 0;
  while (waitpid(c, &st, 0) < 0 && errno == EINTR) {
  }
  _exit(WIFEXITED(st) ? WEXITSTATUS(st) : 1);
}
static int writeall(int f, const void *buf, size_t len) {
  const char *p = buf;
  while (len) {
    ssize_t n = write(f, p, len);
    if (n < 0 && errno == EINTR)
      continue;
    if (n <= 0)
      return -1;
    len -= n;
    p += n;
  }
  return 0;
}
int rr_bind(const char *sock, const char *out, const char *err, int shortened) {
  struct sockaddr_un addr = {.sun_family = AF_UNIX};
  if (!sock || !out || !err || strlen(sock) >= sizeof addr.sun_path)
    return -1;
  if (shortened) {
    char dir[64];
    snprintf(dir, sizeof dir, "/tmp/sf-r-%u", (unsigned)geteuid());
    if (mkdir(dir, 0700) && errno != EEXIST)
      return -1;
    int d = open(dir, O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
    struct stat st;
    if (d < 0)
      return -1;
    int bad = fstat(d, &st) || st.st_uid != geteuid() || ((st.st_mode & 0777) != 0700 && fchmod(d, 0700));
    if (close(d) || bad)
      return -1;
  }
  strcpy(addr.sun_path, sock);
  listener = socket(AF_UNIX, SOCK_STREAM, 0);
  if (listener < 0 || clo(listener) || nonblock(listener))
    return -1;
  unlink(sock);
  mode_t old = umask(0177);
  int rc = bind(listener, (void *)&addr, sizeof addr);
  umask(old);
  if (rc)
    return -1;
  strcpy(socket_name, sock);
  if (listen(listener, 32))
    return -1;
  for (int i = 0; i < 2; i++) {
    const char *name = i ? err : out;
    unlink(name);
    file[i] = open(name, O_CREAT | O_EXCL | O_RDWR | O_CLOEXEC, 0600);
    if (file[i] < 0)
      return -1;
  }
  return 0;
}
int rr_signal(int which, int group) {
  if (child <= 1 || (!group && exited) || which < 1 || which > 3)
    return -1;
  return kill(group ? -child : child, which == 1 ? SIGTERM : which == 2 ? SIGKILL : SIGINT);
}
int rr_spawn(char **argv, const char *cwd, int c, int r) {
  int p[3][2], check[2], master = -1, slave = -1;
  if (!argv || !argv[0] || pair(notify) || nonblock(notify[0]) || nonblock(notify[1]) || pair(check))
    return -1;
  struct sigaction sa = {0};
  sa.sa_handler = changed;
  sa.sa_flags = SA_NOCLDSTOP;
  sigemptyset(&sa.sa_mask);
  if (sigaction(SIGCHLD, &sa, NULL))
    return -1;
  sigset_t unblocked;
  sigemptyset(&unblocked);
  sigaddset(&unblocked, SIGCHLD);
  if (sigprocmask(SIG_UNBLOCK, &unblocked, NULL))
    return -1;
  signal(SIGPIPE, SIG_IGN);
  if (c) {
    struct winsize ws = {.ws_col = c, .ws_row = r};
    if (openpty(&master, &slave, NULL, NULL, &ws) || clo(master) || clo(slave))
      return -1;
    input = dup(master);
    fd[0] = master;
    if (input < 0 || clo(input))
      return -1;
    setenv("TERM", "xterm-256color", 1);
    setenv("COLORTERM", "truecolor", 1);
  } else {
    for (int i = 0; i < 3; i++)
      if (pair(p[i]))
        return -1;
#ifdef __linux__
    // A larger pipe lets the child run while the previous frame is encoded.
    // Linux may refuse the increase under the per-user page limit.
    for (int i = 1; i < 3; i++)
      (void)fcntl(p[i][0], F_SETPIPE_SZ, 256 * 1024);
#endif
    input = p[0][1];
    fd[0] = p[1][0];
    fd[1] = p[2][0];
  }
  if (nonblock(input) || nonblock(fd[0]) || (!c && nonblock(fd[1])))
    return -1;
  child = fork();
  if (child < 0)
    return -1;
  if (!child) {
    signal(SIGPIPE, SIG_DFL);
    for (int i = 0; i < 3; i++) {
      int src = c ? slave : p[i][i != 0];
      if ((src == i ? fcntl(i, F_SETFD, 0) : dup2(src, i)) < 0)
        goto bad;
    }
    if (c ? (setsid() < 0 || ioctl(0, TIOCSCTTY, 0) < 0) : setpgid(0, 0) < 0)
      goto bad;
    if (cwd && chdir(cwd))
      goto bad;
    execvp(argv[0], argv);
  bad:
    {
      int e = errno;
      writeall(check[1], &e, sizeof e);
      _exit(127);
    }
  }
  if (c)
    close(slave);
  else
    for (int i = 0; i < 3; i++)
      close(p[i][i != 0]);
  close(check[1]);
  int e = 0;
  ssize_t n;
  do
    n = read(check[0], &e, sizeof e);
  while (n < 0 && errno == EINTR);
  close(check[0]);
  if (n) {
    waitpid(child, NULL, 0);
    exited = true;
    errno = e;
    return -1;
  }
  return child;
}
int rr_ready(const char *path, const char *meta, const char *line) {
  char tmp[PATH_MAX];
  if (snprintf(tmp, sizeof tmp, "%s.tmp", path) >= (int)sizeof tmp)
    return -1;
  unlink(tmp);
  int f = open(tmp, O_CREAT | O_EXCL | O_WRONLY, 0600);
  if (f < 0)
    return -1;
  // Never fsync: the runner does not outlive a power cut, so the file need not, and a busy disk would keep the agent from
  // getting ready. One cut short is for the station to clean up.
  int bad = writeall(f, meta, strlen(meta));
  if (close(f) || bad || rename(tmp, path)) {
    unlink(tmp);
    return -1;
  }
  writeall(1, line, strlen(line));
  int dev = open("/dev/null", O_RDWR);
  if (dev >= 0) {
    for (int i = 0; i < 3; i++)
      dup2(dev, i);
    if (dev > 2)
      close(dev);
  }
  if (ready >= 0) {
    writeall(ready, "x", 1);
    closefd(&ready);
  }
  return 0;
}
int rr_punch(int i, uint64_t at, uint64_t len) {
  if ((unsigned)i > 1)
    return -1;
#ifdef __APPLE__
  fpunchhole_t h = {.fp_offset = at, .fp_length = len};
  return fcntl(file[i], F_PUNCHHOLE, &h);
#else
  return fallocate(file[i], FALLOC_FL_PUNCH_HOLE | FALLOC_FL_KEEP_SIZE, at, len);
#endif
}
int rr_read(int i, uint64_t at, uint8_t *b, int n) {
  if ((unsigned)i > 1 || !b || n < 0 || n > CHUNK)
    return -1;
  while (n) {
    ssize_t k = pread(file[i], b, n, at);
    if (k < 0 && errno == EINTR)
      continue;
    if (k <= 0)
      return -1;
    b += k;
    at += k;
    n -= k;
  }
  return 0;
}
int rr_resize(int c, int r) {
  struct winsize w = {.ws_col = c, .ws_row = r};
  return vt_resize(c, r) || ioctl(fd[0], TIOCSWINSZ, &w);
}
// What the runner leaves as the system ends it (SIGTERM: the machine or the service stops; no station sends it one):
// a file that says which run of it that was. Its station only sees the line drop, and an agent may end 0 on the same
// signal, so nothing else tells it from a crash. All of it is made ready here: the handler opens, writes, closes, and
// the signal then ends the runner as it always did, whether that worked or not.
static char told_path[PATH_MAX], told_run[64];
static size_t told_len;
static void told(int sig) {
  int f = open(told_path, O_CREAT | O_EXCL | O_WRONLY | O_CLOEXEC | O_NOFOLLOW, 0600);
  if (f >= 0) {
    ssize_t n = write(f, told_run, told_len);
    (void)n;
    close(f);
  }
  // (SA_RESETHAND: the default is back, and the signal, held while this runs, comes as it returns)
  raise(sig);
}
int rr_mark_stop(const char *path, const char *run) {
  size_t n = strlen(path);
  told_len = strlen(run);
  // (one an earlier run of this id left is not this run's)
  if (n >= sizeof told_path || told_len >= sizeof told_run || (unlink(path) && errno != ENOENT))
    return -1;
  memcpy(told_path, path, n + 1);
  memcpy(told_run, run, told_len + 1);
  struct sigaction sa = {0}, was;
  if (sigaction(SIGTERM, NULL, &was) || was.sa_handler != SIG_DFL)
    return -1;
  sa.sa_handler = told;
  sa.sa_flags = SA_RESETHAND;
  sigfillset(&sa.sa_mask);
  return sigaction(SIGTERM, &sa, NULL);
}
void rr_clean(const char *meta, const char *out, const char *err) {
  if (*socket_name) {
    unlink(socket_name);
    unlink(out);
    unlink(err);
    unlink(meta);
  }
  vt_drop();
}
typedef struct {
  uint8_t *p;
  size_t off, end, cap;
} Queue;
static Queue in, rx, tx, late;
static const uint8_t *message;
static int length;
static bool lost, rx_eof;
static int append(Queue *q, const void *p, size_t n) {
  if (!n)
    return 0;
  if (q->off && (q->off >= q->end / 2 || n > q->cap - q->end)) {
    memmove(q->p, q->p + q->off, q->end - q->off);
    q->end -= q->off;
    q->off = 0;
  }
  if (!p || n > INT_MAX - q->end)
    return -1;
  if (q->end + n > q->cap) {
    size_t cap = (q->end + n) * 2;
    void *v = realloc(q->p, cap);
    if (!v)
      return -1;
    q->p = v;
    q->cap = cap;
  }
  memcpy(q->p + q->end, p, n);
  q->end += n;
  return 0;
}
static int flush(Queue *q, int f) {
  if (q->off == q->end)
    return 0;
  ssize_t n = write(f, q->p + q->off, q->end - q->off);
  if (n < 0 && (errno == EINTR || errno == EAGAIN))
    return 1;
  if (n <= 0)
    return -1;
  q->off += n;
  if (q->off < q->end)
    return 1;
  q->off = q->end = 0;
  return 0;
}
static void feed(void) {
  int rc = flush(&in, input);
  if (rc < 0 || (!rc && closing)) {
    closefd(&input);
    free(in.p);
    in = (Queue){0};
  }
}
int rr_feed(const void *b, int n) {
  if (closing || input < 0)
    return 0;
  if (n < 0)
    closing = true;
  else if (append(&in, b, n))
    return -1;
  feed();
  return 0;
}
int rr_send(const uint8_t *b, int n) {
  if (client < 0 || !b || n < 0 || tx.end)
    return -1;
  ssize_t k = write(client, b, n);
  if (k < 0 && (errno == EINTR || errno == EAGAIN))
    k = 0;
  if (k < 0 || append(&tx, b + k, n - k)) {
    lost = true;
    return -1;
  }
  return k == n ? 0 : 1;
}
// Lets the connection go, keeping what had arrived of it for LATE: up to its last whole line. Only what is there now is
// read, so a station that still writes holds up nothing.
static void reset(void) {
  int there = 0;
  if (client >= 0 && ioctl(client, FIONREAD, &there))
    there = 0;
  while (there > 0) {
    uint8_t b[4096];
    ssize_t n = read(client, b, there < (int)sizeof b ? (size_t)there : sizeof b);
    if (n < 0 && errno == EINTR)
      continue;
    if (n <= 0 || append(&rx, b, n))
      break;
    there -= n;
  }
  while (rx.end > rx.off && rx.p[rx.end - 1] != '\n')
    rx.end--;
  Queue spare = late;
  late = rx;
  rx = spare;
  closefd(&client);
  rx.end = rx.off = tx.end = tx.off = 0;
  lost = rx_eof = false;
}
static const char *sig_name(int sig) {
  switch (sig) {
#define S(x)                                                                                                           \
  case SIG##x:                                                                                                         \
    return #x
    S(TERM);
    S(KILL);
    S(INT);
    S(HUP);
    S(QUIT);
    S(ABRT);
    S(SEGV);
    S(BUS);
    S(ILL);
    S(FPE);
    S(PIPE);
    S(ALRM);
    S(USR1);
    S(USR2);
#undef S
  default:
    snprintf(result, sizeof result, "%d", sig);
    return result;
  }
}
static int reap(void) {
  char b[64];
  while (read(notify[0], b, sizeof b) > 0) {
  }
  siginfo_t si = {0};
  if (exited || child <= 1)
    return 0;
  int rc;
  do
    rc = waitid(P_PID, child, &si, WEXITED | WNOHANG | WNOWAIT);
  while (rc < 0 && errno == EINTR);
  if (rc || !si.si_pid)
    return 0;
  exited = true;
  while (waitpid(child, &status, 0) < 0 && errno == EINTR) {
  }
  return 1;
}
int rr_code(void) { return WIFSIGNALED(status) ? -1 : WEXITSTATUS(status); }
const char *rr_sig(void) { return sig_name(WTERMSIG(status)); }
int rr_len(void) { return length; }
const uint8_t *rr_data(void) { return message; }
static int line(Queue *from, bool end) {
  if (from->end == from->off)
    return 0;
  uint8_t *p = from->p + from->off, *q = memchr(p, '\n', from->end - from->off);
  if (!q && !end)
    return 0;
  length = q ? (size_t)(q - p) + 1 : from->end - from->off;
  from->off += length;
  message = p;
  return from == &late ? LATE : MESSAGE;
}
static int keep(int i, uint8_t *b, int n, uint64_t at) {
  for (int k = 0; k < n;) {
    ssize_t wrote = pwrite(file[i], b + k, n - k, at + k);
    if (wrote < 0 && errno == EINTR)
      continue;
    if (wrote < 0 && (errno == ENOSPC || errno == EDQUOT)) {
      bool first = !held[i].n;
      if (first) {
        memcpy(held[i].b, b, n);
        held[i].n = n;
        held[i].wait = FULL_FIRST_MS;
      } else if ((held[i].wait *= 2) > FULL_LAST_MS)
        held[i].wait = FULL_LAST_MS;
      held[i].at = rr_now(0) + held[i].wait;
      return first ? FULL : TICK;
    }
    if (wrote <= 0) {
      held[i].n = 0;
      failed[i] = true;
      return FAULT;
    }
    k += wrote;
  }
  held[i].n = 0;
  if (!i)
    vt_write(b, n);
  length = n;
  return RR_OUT + i;
}
static int pump(int i, uint8_t *b, uint64_t at) {
  ssize_t n = 0;
  while (n < CHUNK) {
    ssize_t k = read(fd[i], b + n, CHUNK - n);
    if (k < 0 && errno == EINTR)
      continue;
    if (k <= 0) {
      if (!n)
        n = k;
      break;
    }
    n += k;
  }
  if (n < 0 && (errno == EINTR || errno == EAGAIN))
    return TICK;
  if (n <= 0) {
    closefd(&fd[i]);
    return EOF_OUT + i;
  }
  return keep(i, b, n, at);
}
int rr_poll(uint8_t *b, uint64_t out, uint64_t err, int ms) {
  static int turn;
  if (line(&late, false))
    return LATE;
  if (lost) {
    reset();
    return DISCONNECT;
  }
  for (int i = 0; i < 2; i++) {
    if (!held[i].n)
      continue;
    uint64_t now = rr_now(0);
    if (now >= held[i].at) {
      memcpy(b, held[i].b, held[i].n);
      int ev = keep(i, b, held[i].n, i ? err : out);
      if (ev != TICK)
        return ev;
    }
    int left = held[i].at > now ? (int)(held[i].at - now) : 0;
    if (ms < 0 || left < ms)
      ms = left;
  }
  // Give a replacement connection and child exit priority over buffered requests, which reset() then keeps.
  enum { RX_DRAIN_CAP = 1024 * 1024 };
  bool buffered = !tx.end && (rx_eof || (rx.end > rx.off && memchr(rx.p + rx.off, '\n', rx.end - rx.off)));
  // Keep draining client control frames while tx is backpressured so a small Unix socket buffer
  // (e.g. 8 KB on macOS) cannot deadlock when the station sends acks before reading the next frame.
  short cevents = rx_eof ? 0 : POLLIN;
  if (tx.end)
    cevents = (!rx_eof && rx.end - rx.off < RX_DRAIN_CAP) ? (POLLIN | POLLOUT) : POLLOUT;
  struct pollfd p[] = {{listener, POLLIN, 0},
                       {client, cevents, 0},
                       {failed[0] || held[0].n ? -1 : fd[0], POLLIN, 0},
                       {failed[1] || held[1].n ? -1 : fd[1], POLLIN, 0},
                       {in.end ? input : -1, POLLOUT, 0},
                       {notify[0], POLLIN, 0}};
  int n = poll(p, 6, buffered ? 0 : ms);
  if (n < 0)
    return TICK;
  if (p[5].revents && reap())
    return EXITED;
  if (p[0].revents) {
    int c = accept(listener, NULL, NULL);
    if (c >= 0) {
      if (nonblock(c) || clo(c))
        close(c);
      else {
        reset();
        client = c;
        return CONNECT;
      }
    }
  }
  if (p[4].revents)
    feed();
  if (buffered) {
    if (line(&rx, rx_eof))
      return MESSAGE;
    if (rx_eof) {
      reset();
      return DISCONNECT;
    }
  }
  if (p[1].revents) {
    if (tx.end) {
      if ((p[1].revents & POLLIN) && !rx_eof && rx.end - rx.off < RX_DRAIN_CAP) {
        if (rx.off) {
          memmove(rx.p, rx.p + rx.off, rx.end - rx.off);
          rx.end -= rx.off;
          rx.off = 0;
        }
        ssize_t k = read(client, b, CHUNK);
        if (k > 0) {
          if (append(&rx, b, k)) {
            reset();
            return DISCONNECT;
          }
        } else if (k == 0) {
          rx_eof = true;
        } else if (errno != EAGAIN && errno != EINTR) {
          reset();
          return DISCONNECT;
        }
      }
      if (p[1].revents & (POLLOUT | POLLERR | POLLHUP)) {
        int rc = flush(&tx, client);
        if (rc < 0) {
          reset();
          return DISCONNECT;
        }
        if (!rc)
          return FLUSH;
      }
    } else {
      if (rx.off) {
        memmove(rx.p, rx.p + rx.off, rx.end - rx.off);
        rx.end -= rx.off;
        rx.off = 0;
      }
      ssize_t k = read(client, b, CHUNK);
      if (k < 0 && (errno == EAGAIN || errno == EINTR))
        return TICK;
      if (k <= 0 || append(&rx, b, k)) {
        if (!k && line(&rx, true))
          return MESSAGE;
        reset();
        return DISCONNECT;
      }
      if (line(&rx, false))
        return MESSAGE;
    }
  }
  for (int j = 0; j < 2; j++) {
    int i = (turn + j) % 2;
    if (p[i + 2].revents) {
      turn = 1 - i;
      return pump(i, b, i ? err : out);
    }
  }
  return TICK;
}
int rr_relay(void) {
  uint8_t b[CHUNK];
  uint64_t until = 0;
  for (;;) {
    uint64_t now = rr_now(0);
    if (until && now >= until)
      break;
    struct pollfd p[] = {
        {closing ? -1 : 0, POLLIN, 0}, {fd[0], POLLIN, 0}, {notify[0], POLLIN, 0}, {in.end ? input : -1, POLLOUT, 0}};
    if (poll(p, 4, until ? (int)(until - now) : -1) < 0 && errno != EINTR)
      break;
    if (p[2].revents && reap()) {
      until = rr_now(0) + 1000;
      closing = true;
    }
    if (p[3].revents)
      feed();
    if (p[0].revents && !closing) {
      ssize_t n = read(0, b, sizeof b);
      if (n > 0)
        rr_feed(b, n);
      else if (n == 0 || errno != EINTR) {
        closing = true;
        if (!exited)
          rr_signal(2, 1);
      }
    }
    if (p[1].revents) {
      ssize_t n = read(fd[0], b, sizeof b);
      if (n > 0) {
        if (writeall(1, b, n)) {
          if (!exited)
            rr_signal(2, 1);
          break;
        }
      } else if (!n || (errno != EINTR && errno != EAGAIN))
        closefd(&fd[0]);
    }
    if (exited && fd[0] < 0)
      break;
  }
  return exited && rr_code() >= 0 ? rr_code() : 1;
}
void rr_leave(void) { reset(); }
int rr_signaled(void) { return WIFSIGNALED(status); }
