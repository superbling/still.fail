// station_own.h's test, over a made-up release (a shell script for its launcher) in a directory of its own: the release
// carried unpacked once and whole, the newer of it and the installer's taken; the station run as this process's child
// with its data and the shell's PATH named, its end told; the door read only where it is this person's alone.
//   cc -std=c11 -Wall -Wextra -Werror -pthread -I native native/station_own_test.c -o out/station_own_test && out/station_own_test
#ifndef __APPLE__
#define _GNU_SOURCE
#endif
#define STATION_OWN_WATCH_MS 20
#include "station_own.h"
#include <assert.h>
#include <errno.h>
#include <fcntl.h>
#include <stdatomic.h>
#include <stdio.h>
#ifdef NDEBUG
#undef assert
#define assert(expr)                                                                         \
  do {                                                                                       \
    if (!(expr)) {                                                                           \
      fprintf(stderr, "station_own_test:%d: assertion failed: %s\n", __LINE__, #expr);       \
      abort();                                                                               \
    }                                                                                        \
  } while (0)
#endif

static atomic_int ended;
static atomic_int watched;
static void on_ended(void) { atomic_fetch_add(&ended, 1); }
static void on_watched(void) { atomic_fetch_add(&watched, 1); }

static char *at(const char *dir, const char *leaf) { return station_own_join(dir, leaf); }
static void sh(const char *script, const char *a, const char *b) {
  char *argv[] = {"/bin/sh", "-c", (char *)script, "sh", (char *)a, (char *)b, NULL};
  assert(station_own_run(argv, NULL) == 0);
}
static int until(int (*fn)(void)) {
  for (int i = 0; i < 200; i++) {
    if (fn()) return 1;
    struct timespec ts = {0, 20000000L};
    nanosleep(&ts, NULL);
  }
  return 0;
}
static int has_ended(void) { return atomic_load(&ended) > 0; }
static int has_watched(void) { return atomic_load(&watched) > 0; }
static void wait_watched(void) { assert(until(has_watched)); }
static pid_t spawn_sleeper(int *write_fd) {
  int fds[2];
  if (pipe(fds) != 0) {
    fprintf(stderr, "station_own_test: pipe: %s\n", strerror(errno));
    _exit(2);
  }
  if (fcntl(fds[1], F_SETFD, FD_CLOEXEC) != 0) {
    fprintf(stderr, "station_own_test: fcntl: %s\n", strerror(errno));
    close(fds[0]);
    close(fds[1]);
    _exit(2);
  }
  pid_t p = fork();
  if (p < 0) {
    fprintf(stderr, "station_own_test: fork: %s\n", strerror(errno));
    close(fds[0]);
    close(fds[1]);
    _exit(2);
  }
  if (p == 0) {
    close(fds[1]);
    char b;
    ssize_t r;
    for (;;) {
      r = read(fds[0], &b, 1);
      if (r > 0 || (r < 0 && errno == EINTR)) continue;
      break;
    }
    close(fds[0]);
    _exit(0);
  }
  close(fds[0]);
  *write_fd = fds[1];
  return p;
}
static void stop_sleeper(pid_t p, int write_fd) {
  close(write_fd);
  pid_t w;
  do {
    w = waitpid(p, NULL, 0);
  } while (w < 0 && errno == EINTR);
  if (w != p) {
    fprintf(stderr, "station_own_test: waitpid(%ld): %s\n", (long)p, w < 0 ? strerror(errno) : "unexpected pid");
    _exit(2);
  }
}

int main(void) {
  char root[] = "/tmp/station-own-XXXXXX";
  assert(mkdtemp(root));
  char *data = at(root, "data"), *carried = at(root, "carried");
  const char *why = NULL;

  // none carried and none installed
  assert(!station_own_release(data, NULL, &why) && !strcmp(why, "noStation"));
  assert(!station_own_release(data, carried, &why) && !strcmp(why, "noStation"));

  // the release carried: what its launcher was run with, and the door it writes
  sh("set -e; mkdir -p \"$1/s/stillfail/mesh/target/release\" \"$2\"; b=$1/s/stillfail/mesh/target/release/stillfail-station\n"
     "printf '%s\\n' '#!/bin/sh' 'mkdir -p \"$STILLFAIL_DATA/run\"' 'echo \"$*|$PATH\" > \"$STILLFAIL_DATA/said\"'"
     " 'umask 077; echo \"{\\\"port\\\":7}\" > \"$STILLFAIL_DATA/run/app.json\"'"
     " 'while [ ! -e \"$STILLFAIL_DATA/go\" ]; do sleep 0.05; done; rm \"$STILLFAIL_DATA/run/app.json\"' > \"$b\"; chmod +x \"$b\"\n"
     "echo 120 > \"$1/s/stillfail/BUILD\"; echo 120 > \"$2/station.build\"; tar -C \"$1/s\" -czf \"$2/station.tar.gz\" stillfail",
     root, carried);
  char *release = station_own_release(data, carried, &why);
  assert(release && strstr(release, "/bundled/120/stillfail"));
  free(release);
  // asked again: kept as it is; what an older app left beside it goes
  sh("mkdir \"$1/bundled/90\" \"$1/bundled/.part.1\"; : > \"$1/bundled/120/kept\"", data, NULL);
  release = station_own_release(data, carried, &why);
  sh("[ -e \"$1/bundled/120/kept\" ] && [ ! -e \"$1/bundled/90\" ] && [ ! -e \"$1/bundled/.part.1\" ]", data, NULL);

  // one up with no door: waited for while it is up, and no longer
  int closing_fd = -1;
  pid_t closing = spawn_sleeper(&closing_fd);
  assert(station_own_door_or_end(data, 0, closing) == 0);
  stop_sleeper(closing, closing_fd);
  assert(station_own_door_or_end(data, 60000, closing) == -1);

  // run: its data and what the shell says named; the door is there while it runs, its end told
  char *more[] = {"PATH=/usr/bin:/bin:/from/the/shell", NULL};
  assert(!station_own_door(data));
  assert(station_own_start(release, data, more, on_ended) == 0 && station_own_running());
  assert(station_own_start(release, data, more, on_ended) == 0);
  assert(station_own_door_wait(data, 5000, 1) == 1);
  assert(station_own_door_or_end(data, 0, getpid()) == 1);
  char *door = station_own_door(data), *said_at = at(data, "said"), *said = station_own_read(said_at, 4096);
  assert(door && strstr(door, "\"port\":7"));
  assert(said && strstr(said, "run --app ") && strstr(said, "--with-parent|/usr/bin:/bin:/from/the/shell"));
  // (one others may read is not taken)
  char *door_at = at(data, "run/app.json");
  assert(chmod(door_at, 0644) == 0 && !station_own_door(data) && chmod(door_at, 0600) == 0);
  assert(!has_ended());
  sh(": > \"$1/go\"", data, NULL);
  assert(until(has_ended) && !station_own_running());
  assert(station_own_failures == 1 && station_own_door_wait(data, 60000, 1) == 0);

  // watched: door change alone, PID exit alone, and cloud.json change alone each fire the callback
  atomic_store(&watched, 0);
  station_own_watch(data, on_watched);
  sh("echo '{\"pid\": 1}' > \"$1/run/station.json\"; umask 077; echo '{\"port\":8}' > \"$1/run/app.json.tmp\"; mv \"$1/run/app.json.tmp\" \"$1/run/app.json\"", data, NULL);
  wait_watched();
  assert(station_own_said_pid(data) == 0);
  int dying_fd = -1;
  pid_t dying = spawn_sleeper(&dying_fd);
  char pid_json[128];
  snprintf(pid_json, sizeof pid_json, "{\"pid\": %d}", (int)dying);
  atomic_store(&watched, 0);
  sh("printf '%s\\n' \"$2\" > \"$1/run/station.json\"; umask 077; echo '{\"port\":9}' > \"$1/run/app.json.tmp\"; mv \"$1/run/app.json.tmp\" \"$1/run/app.json\"", data, pid_json);
  wait_watched();
  assert(station_own_said_pid(data) == dying);
  atomic_store(&watched, 0);
  stop_sleeper(dying, dying_fd);
  wait_watched();
  atomic_store(&watched, 0);
  sh("mkdir -p \"$1/mesh\"; echo '{\"workspace\":\"w1\"}' > \"$1/mesh/cloud.json\"", data, NULL);
  wait_watched();
  sh("echo '{\"a\":2,\"pid\": 4321,\"b\":3}' > \"$1/run/station.json\"", data, NULL);
  assert(station_own_said_pid(data) == 4321);
  assert(!station_own_can("/nowhere", NULL) && station_own_can("/nowhere", carried));

  // the installer's, where it is as new
  sh("mkdir -p \"$1/app\"; echo 119 > \"$1/app/BUILD\"", data, NULL);
  char *older = station_own_release(data, carried, &why);
  assert(older && strstr(older, "/bundled/120/"));
  sh("echo 120 > \"$1/app/BUILD\"", data, NULL);
  char *same = station_own_release(data, carried, &why), *app = at(data, "app");
  assert(same && !strcmp(same, app));

  // never one older than ran here
  sh("cp -R \"$1/bundled/120\" \"$1/bundled/130\"", data, NULL);
  assert(station_own_can(data, NULL));
  char *newest = station_own_release(data, carried, &why);
  assert(newest && strstr(newest, "/bundled/130/"));
  free(newest);
  sh("rm -r \"$1/bundled/130\"", data, NULL);

  // another app's unpacked a newer one while this one waited for it: that one is taken, and kept
  sh("rm \"$1/app/BUILD\"", data, NULL);
  char *held_at = at(data, ".unpack.lock");
  int held = open(held_at, O_RDWR | O_CREAT, 0600);
  assert(held >= 0 && flock(held, LOCK_EX) == 0);
  pid_t waits = fork();
  if (waits == 0) {
    close(held);
    char *got = station_own_release(data, carried, &why);
    _exit(got && strstr(got, "/bundled/131/") ? 0 : 1);
  }
  int waited = 0;
  sh("cp -R \"$1/bundled/120\" \"$1/bundled/131\"", data, NULL);
  close(held);
  assert(waitpid(waits, &waited, 0) == waits && WIFEXITED(waited) && WEXITSTATUS(waited) == 0);
  free(held_at);
  sh("[ -d \"$1/bundled/131\" ] && rm -r \"$1/bundled/131\"", data, NULL);

  // no locks on the disk, so another app may be at it: what is there already is never taken away for this
  sh("mkdir -p \"$1/bundled/140/mine\"", data, NULL);
  char *archive = at(carried, "station.tar.gz");
  char *shared[] = {"/bin/sh", "-c", (char *)station_own_unpack_sh, "sh", data, archive, "140", "shared", NULL};
  assert(station_own_run(shared, NULL) != 0);
  sh("[ -d \"$1/bundled/140/mine\" ] && [ -z \"$(ls -A \"$1/bundled\" | grep part)\" ] && rm -r \"$1/bundled/140\"", data, NULL);
  assert(station_own_run(shared, NULL) == 0);
  sh("[ -x \"$1/bundled/140/stillfail/mesh/target/release/stillfail-station\" ] && [ -d \"$1/bundled/120\" ] && rm -r \"$1/bundled/140\"", data, NULL);
  free(archive);

  // an archive cut short: nothing half unpacked is left to run
  sh("echo 121 > \"$2/station.build\"; head -c 40 \"$2/station.tar.gz\" > \"$2/cut\"; mv \"$2/cut\" \"$2/station.tar.gz\"", root, carried);
  sh("rm -r \"$1/bundled/120\"; echo 119 > \"$1/app/BUILD\"", data, NULL);
  assert(!station_own_release(data, carried, &why) && !strcmp(why, "unpack"));
  sh("[ ! -e \"$1/bundled/121\" ] && [ -z \"$(ls -A \"$1/bundled\" | grep part)\" ]", data, NULL);

  // uncompressed station.tar: preferred over station.tar.gz, unpacked and runnable, truncated copy leaves nothing behind
  sh("set -e; rm -f \"$1/data/go\" \"$1/data/run/app.json\"; echo 122 > \"$2/station.build\"; echo 122 > \"$1/s/stillfail/BUILD\"; tar -C \"$1/s\" -cf \"$2/station.tar\" stillfail", root, carried);
  char *uncompressed = station_own_release(data, carried, &why);
  assert(uncompressed && strstr(uncompressed, "/bundled/122/stillfail"));
  atomic_store(&ended, 0);
  assert(station_own_start(uncompressed, data, more, on_ended) == 0 && station_own_running());
  assert(station_own_door_wait(data, 5000, 1) == 1);
  sh(": > \"$1/go\"", data, NULL);
  assert(until(has_ended) && !station_own_running());
  free(uncompressed);
  sh("echo 123 > \"$2/station.build\"; head -c 100 \"$2/station.tar\" > \"$2/cut\"; mv \"$2/cut\" \"$2/station.tar\"", root, carried);
  sh("rm -r \"$1/bundled/122\"; rm -f \"$1/go\" \"$1/run/app.json\"; echo 119 > \"$1/app/BUILD\"", data, NULL);
  assert(!station_own_release(data, carried, &why) && !strcmp(why, "unpack"));
  sh("[ ! -e \"$1/bundled/123\" ] && [ -z \"$(ls -A \"$1/bundled\" | grep part)\" ]", data, NULL);

  assert(station_own_backoff_ms(0) == 0 && station_own_backoff_ms(1) == 1000 && station_own_backoff_ms(4) == 8000 && station_own_backoff_ms(40) == 30000);
  assert(station_own_shell_takes("PATH=/a") && station_own_shell_takes("https_proxy=x") && station_own_shell_takes("ALL_PROXY=x"));
  assert(!station_own_shell_takes("PATHS=/a") && !station_own_shell_takes("TOKEN=a_proxy=b") && !station_own_shell_takes("_proxy"));

  // the login shell's words: a banner before them is not taken for them; one that never ends its own is given up
  char *fake = at(root, "sh");
  sh("printf '%s\\n' '#!/bin/sh' 'echo welcome PATH=/no' 'printf \"__stillfail_env__\\nPATH=/x/bin\\nHOME=/h\\nno_proxy=l\\n__stillfail_env__\\n\"' 'sleep 60' > \"$1/sh\"; chmod +x \"$1/sh\"", root, NULL);
  setenv("SHELL", fake, 1);
  int64_t from = station_own_now_ms();
  char *const *env = station_own_shell_env();
  assert(env && !strcmp(env[0], "PATH=/x/bin") && !strcmp(env[1], "no_proxy=l") && !env[2]);
  assert(station_own_now_ms() - from < 4000);

  sh("rm -rf \"$1\"", root, NULL);
  free(data), free(carried), free(release), free(door), free(said_at), free(said), free(door_at), free(older), free(same), free(app), free(fake);
  puts("station_own: ok");
  return 0;
}
