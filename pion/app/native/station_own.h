// The station the app runs itself where this machine has none running (`local_station_act open`; Mac and Linux, POSIX
// alone; Windows' twin is in stillfail_station_win.c): the release the app carries, unpacked once into
// <data>/bundled/<build>, or the installer's own (<data>/app) where that is the newer; run as the app's child
// (stillfail-station run --with-parent: it ends once the app is gone and no turn runs), never a login service, and
// started again as the app asks for it after it ended (no sooner than a backoff where it ended within a minute).
//
// What the app is told of a running one is its local door, <data>/run/app.json ({"port", "token", "station"}, the
// person's alone, written as the station serves and removed as it ends): handed to the core, never logged nor put in
// `local_station`'s words, which say its port alone.
//
// Plain C over POSIX, one copy a translation unit; held by station_own_test.c.
#ifndef MB_STATION_OWN_H
#define MB_STATION_OWN_H
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <pthread.h>
#include <signal.h>
#include <spawn.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/file.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

extern char **environ;

// the launcher's exit when another station runs this data already
#define STATION_OWN_HELD 3
#ifndef STATION_OWN_STEADY_MS
#define STATION_OWN_STEADY_MS 60000
#endif
#ifndef STATION_OWN_WATCH_MS
#define STATION_OWN_WATCH_MS 1000
#endif

static inline int64_t station_own_now_ms(void) {
  struct timespec ts;
  clock_gettime(CLOCK_MONOTONIC, &ts);
  return (int64_t)ts.tv_sec * 1000 + ts.tv_nsec / 1000000;
}

static inline char *station_own_join(const char *a, const char *b) {
  size_t n = strlen(a) + strlen(b) + 2;
  char *s = (char *)malloc(n);
  if (s) snprintf(s, n, "%s/%s", a, b);
  return s;
}

// a small file's text whole (malloc'd), NULL where there is none, it is empty or it is longer than `most`
static inline char *station_own_read(const char *path, size_t most) {
  FILE *f = path ? fopen(path, "rb") : NULL;
  if (!f) return NULL;
  char *s = (char *)malloc(most + 2);
  size_t n = s ? fread(s, 1, most + 1, f) : 0;
  fclose(f);
  if (!s || n == 0 || n > most) {
    free(s);
    return NULL;
  }
  s[n] = 0;
  return s;
}

// <data>/run/app.json's text (malloc'd), NULL where the station says no door. Only a file of this person's own that
// nobody else may read is taken: another's would name a port of theirs to send what is written here.
static inline char *station_own_door(const char *data) {
  char *path = station_own_join(data, "run/app.json");
  struct stat st;
  char *s = NULL;
  if (path && lstat(path, &st) == 0 && S_ISREG(st.st_mode) && st.st_uid == geteuid() && (st.st_mode & 077) == 0)
    s = station_own_read(path, 4096);
  free(path);
  return s;
}

// the build `leaf` in `dir` says (a release's BUILD, station.build beside the archive carried: digits), -1 none
static inline long station_own_build(const char *dir, const char *leaf) {
  char *path = station_own_join(dir, leaf);
  char *s = station_own_read(path, 32);
  long n = s && s[0] >= '1' && s[0] <= '9' ? strtol(s, NULL, 10) : -1;
  free(s);
  free(path);
  return n;
}

// How long to wait before the next start, after `failures` starts in a row that ended within a minute.
static inline int64_t station_own_backoff_ms(int failures) {
  if (failures <= 0) return 0;
  return failures >= 6 ? 30000 : (int64_t)1000 << (failures - 1);
}

// `argv` run to its end with nothing to read and what it says put after `log` (NULL: nowhere): its exit, -1 not run.
static inline int station_own_run(char *const argv[], const char *log) {
  posix_spawn_file_actions_t fa;
  if (posix_spawn_file_actions_init(&fa) != 0) return -1;
  posix_spawn_file_actions_addopen(&fa, 0, "/dev/null", O_RDONLY, 0);
  posix_spawn_file_actions_addopen(&fa, 1, log ? log : "/dev/null", O_WRONLY | O_CREAT | O_APPEND, 0600);
  posix_spawn_file_actions_adddup2(&fa, 1, 2);
  pid_t pid = 0;
  int rc = posix_spawnp(&pid, argv[0], &fa, NULL, argv, environ);
  posix_spawn_file_actions_destroy(&fa);
  if (rc != 0) return -1;
  int st = 0;
  while (waitpid(pid, &st, 0) < 0)
    if (errno != EINTR) return -1;
  return WIFEXITED(st) ? WEXITSTATUS(st) : -1;
}

// The release carried unpacked where it is not yet ($1 the data, $2 the archive, $3 its build), whole or not at all
// (beside its place, then renamed), the ones before it removed where no other app can be at it ($4 "alone"). Its paths
// are arguments, never in its words.
static const char *const station_own_unpack_sh =
    "set -eu\n"
    "dir=$1/bundled to=$1/bundled/$3\n"
    "umask 077\n"
    "[ -d \"$1\" ] || mkdir -p \"$1\"\n"
    "mkdir -p \"$dir\"\n"
    "if [ ! -x \"$to/stillfail/mesh/target/release/stillfail-station\" ]; then\n"
    "  part=$dir/.part.$$\n"
    "  mkdir \"$part\"\n"
    "  trap 'rm -rf \"$part\"' EXIT\n"
    "  tar -xf \"$2\" -C \"$part\"\n"
    // (with others maybe at it, one put there meanwhile is used, never taken away)
    "  if [ \"$4\" = alone ]; then rm -rf \"$to\"; fi\n"
    "  if [ ! -e \"$to\" ]; then mv \"$part\" \"$to\"; fi\n"
    // (one put there just then took this one inside it)
    "  rm -rf \"$to/${part##*/}\"\n"
    "  [ -x \"$to/stillfail/mesh/target/release/stillfail-station\" ]\n"
    "fi\n"
    // (a station running here may be of one of them: let be till none runs)
    "[ \"$4\" = alone ] || exit 0\n"
    "pid=$(sed -n 's/.*\"pid\":[ ]*\\([0-9][0-9]*\\).*/\\1/p' \"$1/run/station.json\" 2>/dev/null || true)\n"
    "if [ -n \"$pid\" ] && kill -0 \"$pid\" 2>/dev/null; then exit 0; fi\n"
    "for d in \"$dir\"/* \"$dir\"/.part.*; do\n"
    // (another app's, unpacking just now: let be)
    "  case $d in */.part.*) if kill -0 \"${d##*.}\" 2>/dev/null; then continue; fi ;; esac\n"
    "  if [ -e \"$d\" ] && [ \"$d\" != \"$to\" ] && [ \"$d\" != \"${part:-}\" ]; then rm -rf \"$d\"; fi\n"
    "done\n";

// The newest release unpacked here before that can still run (its build), 0 none: a station never goes back to one
// older than ran over the same data, whose tables a newer one may have changed.
static inline long station_own_newest(const char *data) {
  char *dir = station_own_join(data, "bundled");
  DIR *d = dir ? opendir(dir) : NULL;
  long newest = 0;
  for (struct dirent *e; d && (e = readdir(d));) {
    char *end = NULL, path[96];
    long n = e->d_name[0] >= '1' && e->d_name[0] <= '9' ? strtol(e->d_name, &end, 10) : 0;
    if (n <= newest || *end) continue;
    snprintf(path, sizeof path, "%ld/stillfail/mesh/target/release/stillfail-station", n);
    char *bin = station_own_join(dir, path);
    if (bin && access(bin, X_OK) == 0) newest = n;
    free(bin);
  }
  if (d) closedir(d);
  free(dir);
  return newest;
}

// The release to run (malloc'd): the one the app carries in `carried` (station.tar, station.tar.xz, or station.tar.gz,
// plus station.build), unpacked, or the installer's at <data>/app where that is as new or there is none carried. NULL
// where there is neither, `why` saying it.
static inline char *station_own_release(const char *data, const char *carried, const char **why) {
  char *app = station_own_join(data, "app");
  long own = station_own_build(app, "BUILD"), has = carried ? station_own_build(carried, "station.build") : -1;
  long ran = station_own_newest(data);
  *why = NULL;
  if (own > 0 && own >= has && own >= ran) return app;
  free(app);
  if (ran > 0 && ran > has) {
    char leaf[64];
    snprintf(leaf, sizeof leaf, "bundled/%ld/stillfail", ran);
    return station_own_join(data, leaf);
  }
  if (has <= 0) {
    *why = "noStation";
    return NULL;
  }
  char build[32], *archive = NULL;
  snprintf(build, sizeof build, "%ld", has);
  static const char *const names[] = {"station.tar", "station.tar.xz", "station.tar.gz"};
  for (size_t i = 0; i < sizeof names / sizeof names[0] && !archive; i++) {
    archive = station_own_join(carried, names[i]);
    if (archive && access(archive, R_OK) != 0) free(archive), archive = NULL;
  }
  if (!archive) {
    *why = "noStation";
    return NULL;
  }
  char *argv[] = {"/bin/sh", "-c", (char *)station_own_unpack_sh, "sh", (char *)data, archive, build, "alone", NULL};
  // (one app at a time over this data: another's, unpacking now, is waited for, then found there)
  mkdir(data, 0700);
  char *held = station_own_join(data, ".unpack.lock");
  int lock = held ? open(held, O_RDWR | O_CREAT | O_CLOEXEC, 0600) : -1;
  int taken;
  while ((taken = lock < 0 ? -1 : flock(lock, LOCK_EX)) != 0 && lock >= 0 && errno == EINTR) {
  }
  // (a disk that has no locks: still unpacked, nothing of another's taken away; any other failure is tried again)
  if (taken != 0 && lock >= 0 && (errno == EOPNOTSUPP || errno == ENOTSUP || errno == ENOLCK || errno == ENOSYS || errno == EINVAL)) argv[7] = "shared", taken = 0;
  // (and may have put a newer one there: that one is run, and never taken away for this)
  long now = station_own_newest(data);
  int code = taken != 0 ? -1 : now > has ? 0 : station_own_run(argv, NULL);
  if (now > has) snprintf(build, sizeof build, "%ld", now);
  if (lock >= 0) close(lock);
  free(held);
  free(archive);
  if (code != 0) {
    *why = "unpack";
    return NULL;
  }
  char leaf[64];
  snprintf(leaf, sizeof leaf, "bundled/%s/stillfail", build);
  return station_own_join(data, leaf);
}

// `KEY=value` strings for the station: this process's, with the person's login shell's PATH and proxies put over them
// (`more`: NULL-ended `KEY=value`s) and its data named. NULL-ended, malloc'd whole (station_own_env_free).
static inline void station_own_env_free(char **env) {
  for (char **e = env; e && *e; e++) free(*e);
  free(env);
}
static inline void station_own_env_put(char **env, size_t *n, const char *kv) {
  const char *eq = strchr(kv, '=');
  if (!eq) return;
  size_t k = (size_t)(eq - kv) + 1;
  for (size_t i = 0; i < *n; i++) {
    if (strncmp(env[i], kv, k)) continue;
    char *s = strdup(kv);
    if (s) free(env[i]), env[i] = s;
    return;
  }
  char *s = strdup(kv);
  if (s) env[(*n)++] = s;
}
static inline char **station_own_env(const char *data, char *const *more) {
  size_t cap = 4, n = 0;
  for (char **e = environ; e && *e; e++) cap++;
  for (char *const *e = more; e && *e; e++) cap++;
  char **env = (char **)calloc(cap, sizeof *env);
  size_t room = strlen(data) + 32;
  char *named = (char *)malloc(room);
  if (!env || !named) {
    free(env);
    free(named);
    return NULL;
  }
  for (char **e = environ; e && *e; e++) station_own_env_put(env, &n, *e);
  for (char *const *e = more; e && *e; e++) station_own_env_put(env, &n, *e);
  snprintf(named, room, "STILLFAIL_DATA=%s", data);
  station_own_env_put(env, &n, named);
  free(named);
  return env;
}

// The one this app started: its pid while it runs, how it ended, and how many in a row ended within a minute.
static pthread_mutex_t station_own_lock = PTHREAD_MUTEX_INITIALIZER;
static pid_t station_own_pid;
static int64_t station_own_started;
static int station_own_failures;
static void (*station_own_ended)(void);

static void *station_own_wait(void *arg) {
  pid_t pid = (pid_t)(intptr_t)arg;
  int st = 0;
  while (waitpid(pid, &st, 0) < 0)
    if (errno != EINTR) break;
  int held = WIFEXITED(st) && WEXITSTATUS(st) == STATION_OWN_HELD;
  pthread_mutex_lock(&station_own_lock);
  station_own_pid = 0;
  int steady = station_own_now_ms() - station_own_started >= STATION_OWN_STEADY_MS;
  station_own_failures = held || steady ? 0 : station_own_failures + 1;
  void (*ended)(void) = station_own_ended;
  pthread_mutex_unlock(&station_own_lock);
  if (ended) ended();
  return NULL;
}

static inline int station_own_running(void) {
  pthread_mutex_lock(&station_own_lock);
  int up = station_own_pid > 0;
  pthread_mutex_unlock(&station_own_lock);
  return up;
}

// `release` run over `data`, its words after <data>/stillfail.log's; `ended` told (on a thread of its own) as it ends.
// 0, or an errno. Never on the window's thread: it waits out the backoff first.
static inline int station_own_start(const char *release, const char *data, char *const *more, void (*ended)(void)) {
  pthread_mutex_lock(&station_own_lock);
  int up = station_own_pid > 0, failures = station_own_failures;
  pthread_mutex_unlock(&station_own_lock);
  if (up) return 0;
  int64_t wait = station_own_backoff_ms(failures);
  struct timespec ts = {(time_t)(wait / 1000), (long)(wait % 1000) * 1000000L};
  while (wait > 0 && nanosleep(&ts, &ts) != 0 && errno == EINTR) {
  }
  char *bin = station_own_join(release, "mesh/target/release/stillfail-station");
  char *log = station_own_join(data, "stillfail.log");
  char **env = station_own_env(data, more);
  posix_spawn_file_actions_t fa;
  posix_spawnattr_t attr;
  int rc = ENOMEM;
  pid_t pid = 0;
  if (bin && log && env && posix_spawn_file_actions_init(&fa) == 0) {
    if (posix_spawnattr_init(&attr) == 0) {
      posix_spawn_file_actions_addopen(&fa, 0, "/dev/null", O_RDONLY, 0);
      posix_spawn_file_actions_addopen(&fa, 1, log, O_WRONLY | O_CREAT | O_APPEND, 0600);
      posix_spawn_file_actions_adddup2(&fa, 1, 2);
      short flags = POSIX_SPAWN_SETPGROUP | POSIX_SPAWN_SETSIGMASK | POSIX_SPAWN_SETSIGDEF;
      sigset_t none, all;
      sigemptyset(&none);
      sigemptyset(&all);
      sigaddset(&all, SIGPIPE);
      sigaddset(&all, SIGINT);
      sigaddset(&all, SIGTERM);
      posix_spawnattr_setsigmask(&attr, &none);
      posix_spawnattr_setsigdefault(&attr, &all);
      // (a group of its own: a ^C given the app in a terminal ends the app, and the station then by itself)
      posix_spawnattr_setpgroup(&attr, 0);
#ifdef POSIX_SPAWN_CLOEXEC_DEFAULT
      flags |= POSIX_SPAWN_CLOEXEC_DEFAULT;
#endif
      posix_spawnattr_setflags(&attr, flags);
      char *argv[] = {bin, "run", "--app", (char *)release, "--data", (char *)data, "--with-parent", NULL};
      rc = posix_spawn(&pid, bin, &fa, &attr, argv, env);
      posix_spawnattr_destroy(&attr);
    }
    posix_spawn_file_actions_destroy(&fa);
  }
  free(bin);
  free(log);
  station_own_env_free(env);
  if (rc != 0) return rc;
  pthread_mutex_lock(&station_own_lock);
  station_own_pid = pid;
  station_own_started = station_own_now_ms();
  station_own_ended = ended;
  pthread_mutex_unlock(&station_own_lock);
  pthread_t t;
  if (pthread_create(&t, NULL, station_own_wait, (void *)(intptr_t)pid) == 0) pthread_detach(t);
  return 0;
}

// Waits for the door of the station started here or by its service, looked at every 50 ms (another program's file
// coming), until `most_ms`, or until the one started here ended: 1 when it is there.
static inline int station_own_door_wait(const char *data, int64_t most_ms, int ours) {
  int64_t until = station_own_now_ms() + most_ms;
  for (;;) {
    char *door = station_own_door(data);
    free(door);
    if (door) return 1;
    if ((ours && !station_own_running()) || station_own_now_ms() >= until) return 0;
    struct timespec ts = {0, 50000000L};
    nanosleep(&ts, NULL);
  }
}

// Waits for the door of a station already up, `pid` its launcher's: 1 once it is there, 0 when `most_ms` passed with it
// up and none (one from before stations had a door), -1 when it ended (one still closing after the app was quit), so
// the station is to be started.
static inline int station_own_door_or_end(const char *data, int64_t most_ms, pid_t pid) {
  int64_t until = station_own_now_ms() + most_ms;
  for (;;) {
    if (station_own_door_wait(data, 0, 0)) return 1;
    if (kill(pid, 0) != 0 && errno == ESRCH) return -1;
    if (station_own_now_ms() >= until) return 0;
    struct timespec ts = {0, 50000000L};
    nanosleep(&ts, NULL);
  }
}

// What the person's login shell sets that an app opened from the Finder, the Dock or a desktop's launcher does not
// have: its PATH (nvm's Node, Homebrew's) and its proxies, as NULL-ended `KEY=value`s; read once, by the shell run as a
// terminal's; nothing where it fails or takes over 5 s. Never on the window's thread.
static char **station_own_shell_kept;
static pthread_once_t station_own_shell_once = PTHREAD_ONCE_INIT;
static inline int station_own_shell_takes(const char *line) {
  const char *eq = strchr(line, '=');
  size_t k = eq ? (size_t)(eq - line) : 0;
  if (k == 4 && !strncmp(line, "PATH", 4)) return 1;
  return k > 6 && (!strncmp(eq - 6, "_proxy", 6) || !strncmp(eq - 6, "_PROXY", 6));
}
static void station_own_shell_read(void) {
  const char *shell = getenv("SHELL");
  static const char mark[] = "__stillfail_env__";
  int p[2];
  if (!shell || !*shell || pipe(p) != 0) return;
  fcntl(p[0], F_SETFD, FD_CLOEXEC);
  posix_spawn_file_actions_t fa;
  posix_spawnattr_t attr;
  pid_t pid = 0;
  int rc = -1;
  if (posix_spawn_file_actions_init(&fa) == 0) {
    if (posix_spawnattr_init(&attr) == 0) {
      posix_spawn_file_actions_addopen(&fa, 0, "/dev/null", O_RDONLY, 0);
      posix_spawn_file_actions_adddup2(&fa, p[1], 1);
      posix_spawn_file_actions_addopen(&fa, 2, "/dev/null", O_WRONLY, 0);
      posix_spawn_file_actions_addclose(&fa, p[1]);
      // (a group of its own, ended whole where it takes too long; an interactive shell in the background would
      // otherwise take the terminal the app was started from)
      posix_spawnattr_setpgroup(&attr, 0);
      posix_spawnattr_setflags(&attr, POSIX_SPAWN_SETPGROUP);
      char *argv[] = {(char *)shell, "-ilc", "printf '__stillfail_env__\\n'; env; printf '__stillfail_env__\\n'", NULL};
      rc = posix_spawn(&pid, shell, &fa, &attr, argv, environ);
      posix_spawnattr_destroy(&attr);
    }
    posix_spawn_file_actions_destroy(&fa);
  }
  close(p[1]);
  size_t cap = 1 << 20, n = 0;
  char *said = rc == 0 ? (char *)malloc(cap + 1) : NULL;
  int64_t until = station_own_now_ms() + 5000;
  int whole = 0;
  while (said && n < cap) {
    int64_t left = until - station_own_now_ms();
    struct pollfd f = {p[0], POLLIN, 0};
    if (left <= 0) break;
    int r = poll(&f, 1, (int)left);
    if (r < 0 && errno == EINTR) continue;
    if (r <= 0) break;
    ssize_t got = read(p[0], said + n, cap - n);
    if (got < 0 && errno == EINTR) continue;
    if (got <= 0) break;
    n += (size_t)got;
    said[n] = 0;
    // (its second mark said: what it does as it ends, a login shell's logout, is not waited for)
    char *first = strstr(said, mark);
    if (first && strstr(first + sizeof mark - 1, mark)) {
      whole = 1;
      break;
    }
  }
  close(p[0]);
  if (rc == 0 && pid > 1) {
    kill(-pid, SIGKILL);
    while (waitpid(pid, NULL, 0) < 0 && errno == EINTR) {
    }
  }
  if (whole) {
    char **env = (char **)calloc(64, sizeof *env);
    size_t k = 0;
    char *at = NULL, *start = strstr(said, mark) + sizeof mark - 1;
    *strstr(start, mark) = 0;
    for (char *line = strtok_r(start, "\n", &at); env && line && k < 63; line = strtok_r(NULL, "\n", &at))
      if (station_own_shell_takes(line)) env[k++] = strdup(line);
    station_own_shell_kept = env;
  }
  free(said);
}
static inline char *const *station_own_shell_env(void) {
  pthread_once(&station_own_shell_once, station_own_shell_read);
  return station_own_shell_kept;
}

// Whether the app is told another door than before, by what it says of it: words of no use to whoever reads them (32 bits
// of a text holding a token far longer).
static inline unsigned station_own_door_mark(const char *door) {
  unsigned h = 2166136261u;
  for (const unsigned char *p = (const unsigned char *)door; *p; p++) h = (h ^ *p) * 16777619u;
  return h;
}

// The station here joined to a workspace beside those it is in, with a one-time token for it (its release's own
// `enroll --stay`, which the running station hears of): 0 when it did.
static inline int station_own_enroll(const char *data, const char *carried, const char *origin, const char *token, const char *lock) {
  const char *why = NULL;
  char *release = station_own_release(data, carried, &why);
  char *bin = release ? station_own_join(release, "mesh/target/release/stillfail-station") : NULL;
  char *log = station_own_join(data, "stillfail.log");
  char *argv[] = {bin, "enroll", (char *)origin, (char *)token, "--stay", "--data", (char *)data, lock && *lock ? "--lock" : NULL, (char *)lock, NULL};
  int code = bin && log && *token ? station_own_run(argv, log) : -1;
  free(log);
  free(bin);
  free(release);
  return code;
}

// Whether a station can be made to run here with nothing downloaded: a release of the installer's, one carried
// or one unpacked before.
static inline int station_own_can(const char *data, const char *carried) {
  char *app = station_own_join(data, "app");
  int can = station_own_build(app, "BUILD") > 0 || (carried && station_own_build(carried, "station.build") > 0) || station_own_newest(data) > 0;
  free(app);
  return can;
}

// Once the app uses the station here, its door is watched for as long as the app runs: a station that took over from
// another (an update, a crash) says a door anew, and one another app left running ends by itself; neither is this
// process's to be told of. One stat a second and a look at the pid it was last said by; `changed` told on this thread.
typedef struct {
  char *data;
  char *door;
  char *cloud;
  struct stat was[2];
  pid_t pid;
  int up;
  void (*changed)(void);
} station_own_watched;
static inline pid_t station_own_said_pid(const char *data) {
  char *path = station_own_join(data, "run/station.json"), *s = station_own_read(path, 65536);
  const char *at = s ? strstr(s, "\"pid\"") : NULL;
  if (at) at += 5 + strspn(at + 5, " \t\r\n:");
  long pid = at ? strtol(at, NULL, 10) : 0;
  free(path);
  free(s);
  return pid > 1 ? (pid_t)pid : 0;
}
static inline int station_own_same(const struct stat *a, const struct stat *b) {
#ifdef __APPLE__
  return a->st_ino == b->st_ino && a->st_mtimespec.tv_sec == b->st_mtimespec.tv_sec && a->st_mtimespec.tv_nsec == b->st_mtimespec.tv_nsec;
#else
  return a->st_ino == b->st_ino && a->st_mtim.tv_sec == b->st_mtim.tv_sec && a->st_mtim.tv_nsec == b->st_mtim.tv_nsec;
#endif
}
static inline void station_own_watch_sample(const char *door, const char *cloud, struct stat st[2]) {
  if (lstat(door, &st[0]) != 0) memset(&st[0], 0, sizeof st[0]);
  if (lstat(cloud, &st[1]) != 0) memset(&st[1], 0, sizeof st[1]);
}
static inline void station_own_watch_free(station_own_watched *w) {
  if (!w) return;
  free(w->data);
  free(w->door);
  free(w->cloud);
  free(w);
}
static void *station_own_watch_loop(void *arg) {
  station_own_watched *w = (station_own_watched *)arg;
  // its door, and what it is in (a workspace joined, or left)
  for (;;) {
    // timer: a sample of this machine (another program's file and its end)
    struct timespec ts = {STATION_OWN_WATCH_MS / 1000, (long)(STATION_OWN_WATCH_MS % 1000) * 1000000L};
    nanosleep(&ts, NULL);
    struct stat st[2];
    station_own_watch_sample(w->door, w->cloud, st);
    int same = station_own_same(&st[0], &w->was[0]);
    if (!same) w->pid = station_own_said_pid(w->data);
    int now = w->pid > 1 && (kill(w->pid, 0) == 0 || errno == EPERM);
    if (!same || now != w->up || !station_own_same(&st[1], &w->was[1])) w->changed();
    memcpy(w->was, st, sizeof w->was), w->up = now;
  }
  return NULL;
}
static inline void station_own_watch(const char *data, void (*changed)(void)) {
  static pthread_mutex_t lock = PTHREAD_MUTEX_INITIALIZER;
  static int watching;
  pthread_mutex_lock(&lock);
  int begin = !watching;
  watching = 1;
  pthread_mutex_unlock(&lock);
  if (!begin) return;
  station_own_watched *w = (station_own_watched *)calloc(1, sizeof *w);
  if (!w) goto fail;
  w->data = strdup(data);
  w->door = station_own_join(data, "run/app.json");
  w->cloud = station_own_join(data, "mesh/cloud.json");
  w->changed = changed;
  pthread_t t;
  if (!w->data || !w->door || !w->cloud) goto fail;
  station_own_watch_sample(w->door, w->cloud, w->was);
  w->pid = station_own_said_pid(w->data);
  w->up = w->pid > 1 && (kill(w->pid, 0) == 0 || errno == EPERM);
  if (pthread_create(&t, NULL, station_own_watch_loop, w) == 0) {
    pthread_detach(t);
    return;
  }
fail:
  station_own_watch_free(w);
  pthread_mutex_lock(&lock);
  watching = 0;
  pthread_mutex_unlock(&lock);
}

// `open` where neither runs nor has a service: the release found, started and its door waited for. NULL when it is
// there, else why not ("noStation", "unpack", "start", "ended", "slow").
static inline const char *station_own_open(const char *data, const char *carried, void (*ended)(void)) {
  const char *why = NULL;
  char *release = station_own_release(data, carried, &why);
  if (!release) return why;
  int rc = station_own_start(release, data, station_own_shell_env(), ended);
  free(release);
  if (rc != 0) return "start";
  if (station_own_door_wait(data, 60000, 1)) return NULL;
  return station_own_running() ? "slow" : "ended";
}

#endif
