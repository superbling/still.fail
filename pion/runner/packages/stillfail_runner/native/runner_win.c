#define WIN32_LEAN_AND_MEAN
#include "runner.h"
#include <windows.h>
#include <tlhelp32.h>
#include <psapi.h>
#include <sddl.h>
#include <winternl.h>
#include "../../../../station/packages/host_shim/native/job_memory_fence.h"
#include "../../../../station/packages/host_shim/native/replace_file_win.h"
#include "../../../../station/packages/host_shim/native/runner_program_win.h"

// Windows headers define OUT as an empty annotation. These values cross the Pion ABI.
_Static_assert(RR_OUT == 3 && RR_ERR == 4, "unexpected output event codes");

static HANDLE job, proc, files[2], input, output[2], listener, client;
static HPCON console;
static wchar_t *pipe_name;
static char pathbuf[131072], lower[131072];
static SECURITY_ATTRIBUTES owner = {sizeof(SECURITY_ATTRIBUTES), NULL, FALSE};
static DWORD code;
static int ended, length;
static bool exited, all_ended;
static wchar_t *wide(const char *s) {
  if (!s)
    return NULL;
  int n = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, s, -1, NULL, 0);
  if (n <= 0)
    return NULL;
  wchar_t *p = calloc(n, sizeof(*p));
  if (!p || !MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, s, -1, p, n)) {
    free(p);
    return NULL;
  }
  return p;
}
static int utf8(const wchar_t *p, char *dst, int cap) {
  return WideCharToMultiByte(CP_UTF8, 0, p, -1, dst, cap, NULL, NULL) - 1;
}
// The event-loop thread copies the result before the next lookup.
const char *win_env(const char *name) {
  static char value[131072];
  wchar_t buf[32768];
  wchar_t *key = wide(name);
  if (!key)
    return NULL;
  SetLastError(ERROR_SUCCESS);
  DWORD n = GetEnvironmentVariableW(key, buf, 32768);
  DWORD error = GetLastError();
  free(key);
  if (n >= 32768 || (!n && error != ERROR_SUCCESS))
    return NULL;
  buf[n] = 0;
  return utf8(buf, value, sizeof value) < 0 ? NULL : value;
}
const char *win_lower(const char *s) {
  wchar_t *p = wide(s);
  if (!p)
    return "";
  int n = LCMapStringEx(LOCALE_NAME_INVARIANT, LCMAP_LOWERCASE, p, -1, NULL, 0, NULL, NULL, 0);
  wchar_t *v = n ? calloc(n, sizeof(*v)) : NULL;
  lower[0] = 0;
  if (v && LCMapStringEx(LOCALE_NAME_INVARIANT, LCMAP_LOWERCASE, p, -1, v, n, NULL, NULL, 0))
    utf8(v, lower, sizeof lower);
  free(p);
  free(v);
  return lower;
}
static void drop(HANDLE *h) {
  if (*h && *h != INVALID_HANDLE_VALUE)
    CloseHandle(*h);
  *h = NULL;
}
static uint64_t epoch(FILETIME ft) {
  return ((((uint64_t)ft.dwHighDateTime << 32) | ft.dwLowDateTime) / 10000) - 11644473600000ULL;
}
// 0: since the machine started. 1: the wall's. 2: as 0, but only while the machine was awake.
uint64_t rr_now(int wall) {
  if (!wall)
    return GetTickCount64();
  if (wall == 2) {
    ULONGLONG awake = 0;
    QueryUnbiasedInterruptTime(&awake);
    return awake / 10000;
  }
  FILETIME ft;
  GetSystemTimeAsFileTime(&ft);
  return epoch(ft);
}
int rr_pid(void) { return GetCurrentProcessId(); }
int rr_win(void) { return 1; }
int rr_live(int pid, uint64_t start) {
  if (pid <= 0 || pid == rr_pid())
    return 0;
  HANDLE p = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE, FALSE, pid);
  // (a system service's since Windows started again: no runner, or its chat would never start another)
  if (!p)
    return GetLastError() == ERROR_ACCESS_DENIED && sf_runner_named(pid) != 0;
  FILETIME ft, e, k, u;
  bool live = WaitForSingleObject(p, 0) == WAIT_TIMEOUT;
  // (Windows gives a pid out again, at times at once: when its process began does not tell it from the runner then. The
  // station judges alike, host_upkeep's runner_proc.c, or it would start a runner that refuses to run)
  if (live && sf_other_program(p))
    live = false;
  if (live && GetProcessTimes(p, &ft, &e, &k, &u)) {
    uint64_t t = epoch(ft);
    live = t <= start || t - start <= 60000;
  }
  drop(&p);
  return live;
}
// What the one that started this one again gave it (win_apart): the event that says it is ready, that one's process, and
// whether that one stays for as long as this one runs. Taken before the handles nobody named are closed, and never the agent's to hold.
#define APART L"STILLFAIL_RUNNER_APART"
static HANDLE up, starter;
static bool starter_stays;
static bool arrive(void) {
  wchar_t said[64];
  unsigned long long a = 0, b = 0;
  int stays = 0;
  DWORD n = GetEnvironmentVariableW(APART, said, 64);
  if (!n)
    return true;
  SetEnvironmentVariableW(APART, NULL);
  if (n >= 64 || swscanf(said, L"%llu:%llu:%d", &a, &b, &stays) != 3)
    return false;
  starter_stays = stays != 0;
  up = (HANDLE)(uintptr_t)a;
  starter = (HANDLE)(uintptr_t)b;
  return SetHandleInformation(up, HANDLE_FLAG_INHERIT, 0) && SetHandleInformation(starter, HANDLE_FLAG_INHERIT, 0);
}
int rr_session(void) {
  typedef struct {
    HANDLE h;
    ULONG_PTR count, ptrs;
    DWORD access, type, attrs, reserved;
  } Entry;
  typedef struct {
    ULONG_PTR count, unused;
    Entry entries[];
  } Snapshot;
  if (!arrive())
    return -1;
  ULONG size = 32768, need = 0;
  for (;;) {
    Snapshot *p = calloc(1, size);
    if (!p)
      return -1;
    NTSTATUS rc = NtQueryInformationProcess(GetCurrentProcess(), (PROCESSINFOCLASS)51, p, size, &need);
    if (rc < 0 && need > size && need < INT_MAX) {
      free(p);
      size = need + 512;
      continue;
    }
    if (rc >= 0 && p->count <= (size - sizeof(*p)) / sizeof(Entry)) {
      for (size_t i = 0; i < p->count; i++) {
        HANDLE h = p->entries[i].h;
        DWORD flags;
        if (h != GetStdHandle(STD_INPUT_HANDLE) && h != GetStdHandle(STD_OUTPUT_HANDLE) &&
            h != GetStdHandle(STD_ERROR_HANDLE) && GetHandleInformation(h, &flags) && (flags & HANDLE_FLAG_INHERIT))
          CloseHandle(h);
      }
    }
    free(p);
    return 0;
  }
}
// The runner leaves the process a station started, as fork and setsid do in runner_unix.c: that one starts itself again
// out of the job it is in, holds the new one until it is ready, and ends. A job a station keeps its children in ends
// them as the station does (std/proc's), and the scheduled task's own may too: a runner left in one ended with the
// station, while its agent, which breaks away, went on with nobody to read it and the next station started another.
// Until it is ready it is in a job that ends it, and the agent with it, as the first one ends: a station that gives up
// on a start ends that one alone.
// Where the job it is in lets nobody leave, there is no apart: the first one stays, and with it that job on the new one,
// so whoever looks (the installer) sees that this runner still ends with its station, and waits for its turn.
// Takes the kill-on-close limit off `j`.
static bool let_live(HANDLE j) {
  JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits;
  if (!QueryInformationJobObject(j, JobObjectExtendedLimitInformation, &limits, sizeof limits, NULL))
    return false;
  limits.BasicLimitInformation.LimitFlags &= ~(DWORD)JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
  return SetInformationJobObject(j, JobObjectExtendedLimitInformation, &limits, sizeof limits);
}
static void let_go_stdio(void) {
  for (DWORD i = STD_INPUT_HANDLE; i >= STD_ERROR_HANDLE; i--) {
    HANDLE h = GetStdHandle(i);
    SetStdHandle(i, NULL);
    drop(&h);
  }
}
// 0: this is the one apart, to go on. Else this is the one started, and its exit code and one: 1 once the other is ready.
int win_apart(void) {
  wchar_t said[64], self[32768];
  if (up)
    return 0;
  SECURITY_ATTRIBUTES sa = {sizeof sa, NULL, TRUE};
  JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits = {0};
  limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
  HANDLE me = GetCurrentProcess(), held = CreateJobObjectW(NULL, NULL);
  up = CreateEventW(&sa, TRUE, FALSE, NULL);
  DWORD n = GetModuleFileNameW(NULL, self, 32768);
  if (!held || !up || !n || n >= 32768 || !DuplicateHandle(me, me, me, &starter, SYNCHRONIZE, TRUE, 0) ||
      !SetInformationJobObject(held, JobObjectExtendedLimitInformation, &limits, sizeof limits))
    return 2;
  // In that job from its first moment: put there only after, it stayed for good, suspended, its program in use, where
  // this one was killed in between.
  STARTUPINFOEXW si = {.StartupInfo = {.cb = sizeof si, .dwFlags = STARTF_USESTDHANDLES}};
  SIZE_T size = 0;
  InitializeProcThreadAttributeList(NULL, 1, 0, &size);
  si.lpAttributeList = malloc(size);
  if (!si.lpAttributeList || !InitializeProcThreadAttributeList(si.lpAttributeList, 1, 0, &size) ||
      !UpdateProcThreadAttribute(si.lpAttributeList, 0, PROC_THREAD_ATTRIBUTE_JOB_LIST, &held, sizeof held, NULL, NULL))
    return 2;
  si.StartupInfo.hStdInput = GetStdHandle(STD_INPUT_HANDLE);
  si.StartupInfo.hStdOutput = GetStdHandle(STD_OUTPUT_HANDLE);
  si.StartupInfo.hStdError = GetStdHandle(STD_ERROR_HANDLE);
  HANDLE std[] = {si.StartupInfo.hStdInput, si.StartupInfo.hStdOutput, si.StartupInfo.hStdError};
  for (size_t i = 0; i < 3; i++)
    if (std[i] && std[i] != INVALID_HANDLE_VALUE)
      SetHandleInformation(std[i], HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT);
  PROCESS_INFORMATION pi = {0};
  bool stays = false, ready = false;
  for (int attempt = 0; attempt < 2 && !pi.hProcess; attempt++) {
    stays = attempt > 0;
    swprintf(said, 64, L"%llu:%llu:%d", (unsigned long long)(uintptr_t)up, (unsigned long long)(uintptr_t)starter,
             stays);
    if (!SetEnvironmentVariableW(APART, said))
      return 2;
    wchar_t *line = _wcsdup(GetCommandLineW());
    if (!line)
      return 2;
    BOOL ok = CreateProcessW(self, line, NULL, NULL, TRUE,
                             EXTENDED_STARTUPINFO_PRESENT | CREATE_NEW_PROCESS_GROUP | CREATE_NO_WINDOW |
                                 (attempt ? 0 : CREATE_BREAKAWAY_FROM_JOB),
                             NULL, NULL, &si.StartupInfo, &pi);
    DWORD e = GetLastError();
    free(line);
    if (!ok && e != ERROR_ACCESS_DENIED)
      break;
  }
  DeleteProcThreadAttributeList(si.lpAttributeList);
  free(si.lpAttributeList);
  if (!pi.hProcess)
    return 2;
  drop(&pi.hThread);
  HANDLE first[] = {up, pi.hProcess};
  if (WaitForMultipleObjects(2, first, FALSE, INFINITE) == WAIT_OBJECT_0) {
    if (!stays)
      return let_live(held) ? 1 : 2;
    let_go_stdio();
    WaitForSingleObject(pi.hProcess, INFINITE);
    ready = true;
  }
  DWORD ended_with = 1;
  GetExitCodeProcess(pi.hProcess, &ended_with);
  // (no code may come out as 0, which would make this one the runner, with an agent of its own)
  return (ended_with || ready) && ended_with < INT_MAX ? (int)ended_with + 1 : 2;
}
const char *rr_path(void) { return pathbuf; }
int rr_dir(const char *dir) {
  wchar_t *p = wide(dir), v[32768];
  if (!p)
    return -1;
  DWORD n = GetFullPathNameW(p, 32768, v, NULL);
  free(p);
  if (!n || n >= 32768)
    return -1;
  // Skip the volume or UNC share, including extended-length paths.
  DWORD root = 3;
  if (wcsncmp(v, L"\\\\", 2) == 0) {
    bool extended = wcsncmp(v, L"\\\\?\\", 4) == 0;
    bool unc = extended && _wcsnicmp(v + 4, L"UNC\\", 4) == 0;
    root = unc ? 8 : extended ? 4 : 2;
    for (int parts = extended && !unc ? 1 : 2; parts && root < n; parts--) {
      while (root < n && v[root] != '\\')
        root++;
      if (root < n)
        root++;
    }
  }
  for (DWORD i = root + 1; i <= n; i++)
    if ((i == n || v[i] == '\\') && v[i - 1] != '\\') {
      wchar_t saved = v[i];
      v[i] = 0;
      if (!CreateDirectoryW(v, NULL) && GetLastError() != ERROR_ALREADY_EXISTS)
        return -1;
      v[i] = saved;
    }
  return utf8(v, pathbuf, sizeof pathbuf);
}
int win_pause(DWORD pid, int pause) {
  if (!pid || pid == GetCurrentProcessId())
    return 1;
  typedef LONG(NTAPI * Call)(HANDLE);
  Call fn =
      (Call)(void *)GetProcAddress(GetModuleHandleW(L"ntdll.dll"), pause ? "NtSuspendProcess" : "NtResumeProcess");
  HANDLE h = OpenProcess(PROCESS_SUSPEND_RESUME, FALSE, pid);
  int bad = !fn || !h || fn(h) < 0;
  drop(&h);
  return bad;
}
int win_ps(void) {
  HANDLE snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
  if (snap == INVALID_HANDLE_VALUE)
    return 1;
  PROCESSENTRY32W e = {.dwSize = sizeof(e)};
  bool first = true;
  putchar('[');
  for (BOOL more = Process32FirstW(snap, &e); more; more = Process32NextW(snap, &e)) {
    DWORD id = e.th32ProcessID;
    HANDLE h = id ? OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_VM_READ, FALSE, id) : NULL;
    if (!h && id)
      h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, id);
    PROCESS_MEMORY_COUNTERS_EX m = {.cb = sizeof(m)};
    wchar_t name[32768];
    DWORD n = 32768;
    if (h)
      GetProcessMemoryInfo(h, (PROCESS_MEMORY_COUNTERS *)&m, sizeof(m));
    if (!h || !QueryFullProcessImageNameW(h, 0, name, &n))
      wcscpy(name, e.szExeFile);
    drop(&h);
    int len = utf8(name, pathbuf, sizeof pathbuf);
    printf("%s{\"pid\":%lu,\"ppid\":%lu,\"bytes\":%llu,\"command\":\"", first ? "" : ",", id, e.th32ParentProcessID,
           (unsigned long long)(m.PrivateUsage ? m.PrivateUsage : m.WorkingSetSize));
    first = false;
    for (int i = 0; i < len; i++) {
      unsigned char c = pathbuf[i];
      if (c == '"' || c == '\\')
        putchar('\\');
      if (c < 32)
        printf("\\u%04x", c);
      else
        putchar(c);
    }
    fputs("\"}", stdout);
  }
  drop(&snap);
  puts("]");
  return fflush(stdout) || ferror(stdout);
}
static int protect(void) {
  HANDLE token = NULL;
  DWORD n = 0;
  if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &token))
    return -1;
  GetTokenInformation(token, TokenUser, NULL, 0, &n);
  TOKEN_USER *u = malloc(n);
  wchar_t *sid = NULL, sddl[256];
  bool ok =
      u && GetTokenInformation(token, TokenUser, u, n, &n) && ConvertSidToStringSidW(u->User.Sid, &sid) &&
      swprintf(sddl, 256, L"D:P(A;;GA;;;%ls)", sid) > 0 &&
      ConvertStringSecurityDescriptorToSecurityDescriptorW(sddl, SDDL_REVISION_1, &owner.lpSecurityDescriptor, NULL);
  LocalFree(sid);
  free(u);
  drop(&token);
  return ok ? 0 : -1;
}
static OVERLAPPED accept_op, io;
static bool connected, writing, reading, lost;
static void prepare_io(OVERLAPPED *op) {
  HANDLE event = op->hEvent;
  *op = (OVERLAPPED){.hEvent = event};
  ResetEvent(event);
}
static int listen_next(bool first) {
  listener = CreateNamedPipeW(
      pipe_name, PIPE_ACCESS_DUPLEX | FILE_FLAG_OVERLAPPED | (first ? FILE_FLAG_FIRST_PIPE_INSTANCE : 0),
      PIPE_TYPE_BYTE | PIPE_REJECT_REMOTE_CLIENTS, PIPE_UNLIMITED_INSTANCES, CHUNK, CHUNK, 0, &owner);
  if (listener == INVALID_HANDLE_VALUE)
    return -1;
  prepare_io(&accept_op);
  connected = ConnectNamedPipe(listener, &accept_op) != 0;
  if (!connected) {
    DWORD e = GetLastError();
    if (e == ERROR_PIPE_CONNECTED)
      connected = true;
    else if (e != ERROR_IO_PENDING)
      return -1;
  }
  if (connected)
    SetEvent(accept_op.hEvent);
  return 0;
}
static HANDLE create(const char *s) {
  wchar_t *p = wide(s);
  if (!p)
    return INVALID_HANDLE_VALUE;
  HANDLE f = CreateFileW(p, GENERIC_READ | GENERIC_WRITE, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, NULL,
                         CREATE_ALWAYS, FILE_ATTRIBUTE_NORMAL, NULL);
  free(p);
  return f;
}
int rr_bind(const char *sock, const char *out, const char *err, int shortened) {
  (void)shortened;
  pipe_name = wide(sock);
  accept_op.hEvent = CreateEventW(NULL, TRUE, FALSE, NULL);
  io.hEvent = CreateEventW(NULL, TRUE, FALSE, NULL);
  if (!pipe_name || !io.hEvent || !accept_op.hEvent || protect() || listen_next(true))
    return -1;
  files[0] = create(out);
  files[1] = create(err);
  return files[0] == INVALID_HANDLE_VALUE || files[1] == INVALID_HANDLE_VALUE ? -1 : 0;
}
static int writeall(HANDLE h, const void *data, DWORD len) {
  const uint8_t *p = data;
  while (len) {
    DWORD n;
    if (!WriteFile(h, p, len, &n, NULL) || !n)
      return -1;
    len -= n;
    p += n;
  }
  return 0;
}
int rr_ready(const char *path, const char *meta, const char *line) {
  size_t n = strlen(path) + 5;
  char *tmp = malloc(n);
  if (!tmp)
    return -1;
  snprintf(tmp, n, "%s.tmp", path);
  HANDLE f = create(tmp);
  wchar_t *a = wide(tmp), *b = wide(path);
  free(tmp);
  // Flushed, unlike in runner_unix.c: a station here has no other way to tell whether a runner whose file a power cut cut
  // short runs, and refuses its chat. Late, the runner is ended whole with the process the station started (win_apart).
  int bad = f == INVALID_HANDLE_VALUE || writeall(f, meta, strlen(meta)) || !FlushFileBuffers(f);
  drop(&f);
  if (bad || !a || !b || sf_replace_file(a, b))
    bad = 1;
  if (bad && a)
    DeleteFileW(a);
  free(a);
  free(b);
  if (bad)
    return -1;
  // Let go of before a station hears that it is ready: from then on it outlives whatever started it.
  if (!SetEvent(up) || (!starter_stays && WaitForSingleObject(starter, INFINITE) != WAIT_OBJECT_0))
    return -1;
  drop(&up);
  drop(&starter);
  writeall(GetStdHandle(STD_OUTPUT_HANDLE), line, strlen(line));
  let_go_stdio();
  return 0;
}
static void remove_file(const char *s) {
  wchar_t *p = wide(s);
  if (p)
    DeleteFileW(p);
  free(p);
}
void rr_clean(const char *meta, const char *out, const char *err) {
  // Ending as it should, it leaves what its agent left running, as on Unix. All of it told to end, it leaves nothing.
  if (job && !all_ended)
    let_live(job);
  if (files[0] && files[0] != INVALID_HANDLE_VALUE) {
    drop(&files[0]);
    drop(&files[1]);
    remove_file(out);
    remove_file(err);
    remove_file(meta);
  }
  vt_drop();
}
static COORD size_of(int c, int r) { return (COORD){c > 32767 ? 32767 : c, r > 32767 ? 32767 : r}; }
int rr_resize(int c, int r) {
  return vt_resize(c, r) || !console || FAILED(ResizePseudoConsole(console, size_of(c, r)));
}
int rr_punch(int i, uint64_t at, uint64_t len) {
  (void)i;
  (void)at;
  (void)len;
  return 0;
}
static int seek(int i, uint64_t at) {
  return i < 0 || i > 1 || !SetFilePointerEx(files[i], (LARGE_INTEGER){.QuadPart = at}, NULL, FILE_BEGIN);
}
int rr_read(int i, uint64_t at, uint8_t *p, int n) {
  DWORD k;
  return !p || n < 0 || n > CHUNK || seek(i, at) || !ReadFile(files[i], p, n, &k, NULL) || k != (DWORD)n;
}
int rr_signal(int which, int group) {
  if (which < 1 || which > 3 || (!group && exited))
    return -1;
  if (!exited && !ended)
    ended = which;
  all_ended |= group != 0;
  BOOL ok = group ? TerminateJobObject(job, 1) : TerminateProcess(proc, 1);
  return ok || exited ? 0 : -1;
}
int rr_code(void) { return (int)code; }
int rr_signaled(void) { return ended != 0; }
// (no signal is sent as Windows shuts down)
int rr_mark_stop(const char *path, const char *run) {
  (void)path;
  (void)run;
  return -1;
}
const char *rr_sig(void) { return ended == 1 ? "TERM" : ended == 2 ? "KILL" : "INT"; }
// Worker threads own only a pipe and a single slot. The event loop owns
// the terminal, offsets, job, and all client generations.
typedef struct {
  HANDLE ready, empty, pipe;
  DWORD n;
  uint8_t bytes[CHUNK];
} Slot;
static Slot slots[2];
static bool active[2];
// When a chunk its file had no room for is written again, and how long it waited (0: none waits). It stays in its slot,
// whose reader reads no more until it is written.
static uint64_t full_at[2], full_wait[2];
static DWORD WINAPI reader(void *arg) {
  Slot *s = arg;
  do {
    if (WaitForSingleObject(s->empty, INFINITE) != WAIT_OBJECT_0)
      break;
    if (!ReadFile(s->pipe, s->bytes, CHUNK, &s->n, NULL))
      s->n = 0;
    SetEvent(s->ready);
  } while (s->n);
  return 0;
}
static int worker(LPTHREAD_START_ROUTINE fn, void *p) {
  HANDLE h = CreateThread(NULL, 0, fn, p, 0, NULL);
  if (!h)
    return -1;
  drop(&h);
  return 0;
}
static int start_read(int i, HANDLE h) {
  Slot *s = &slots[i];
  s->pipe = h;
  s->ready = CreateEventW(NULL, FALSE, FALSE, NULL);
  s->empty = CreateEventW(NULL, FALSE, TRUE, NULL);
  active[i] = true;
  return !s->ready || !s->empty || worker(reader, s);
}
typedef struct Chunk {
  struct Chunk *next;
  int n;
  uint8_t b[];
} Chunk;
static SRWLOCK lock = SRWLOCK_INIT;
static HANDLE wake;
static Chunk *head, *tail;
static bool closed;
static DWORD WINAPI writer(void *unused) {
  (void)unused;
  for (;;) {
    AcquireSRWLockExclusive(&lock);
    Chunk *q = head;
    if (q) {
      head = q->next;
      if (!head)
        tail = NULL;
    }
    ReleaseSRWLockExclusive(&lock);
    if (!q) {
      WaitForSingleObject(wake, INFINITE);
      continue;
    }
    bool quit = q->n < 0 || writeall(input, q->b, q->n);
    free(q);
    if (quit)
      break;
  }
  AcquireSRWLockExclusive(&lock);
  closed = true;
  while (head) {
    Chunk *q = head;
    head = q->next;
    free(q);
  }
  ReleaseSRWLockExclusive(&lock);
  drop(&input);
  return 0;
}
int rr_feed(const uint8_t *p, int n) {
  if (n > 0 && !p)
    return -1;
  Chunk *q = malloc(sizeof(*q) + (n > 0 ? n : 0));
  if (!q)
    return -1;
  q->next = NULL;
  q->n = n;
  if (n > 0)
    memcpy(q->b, p, n);
  AcquireSRWLockExclusive(&lock);
  if (closed)
    free(q);
  else {
    if (n < 0)
      closed = true;
    if (tail)
      tail->next = q;
    else
      head = q;
    tail = q;
    SetEvent(wake);
  }
  ReleaseSRWLockExclusive(&lock);
  return 0;
}
static DWORD WINAPI close_console(void *h) {
  ClosePseudoConsole(h);
  return 0;
}
static void finish(void) {
  exited = true;
  if (!GetExitCodeProcess(proc, &code))
    code = 1;
  if (console) {
    HPCON h = console;
    console = NULL;
    worker(close_console, h);
  }
}

int win_launch(const char *line, const char *cwd, int c, int r, int kind, const char *limit) {
  bool wrapper = kind == 1;
  int fail = wrapper ? 127 : -1;
  job = CreateJobObjectW(NULL, NULL);
  // What it starts ends with it, however it ends: an agent nobody can reach any more works on beside the next one. (On a
  // terminal's relay the console ends it.)
  if (!job || !sf_job_memory_fence(job, kind == 2 ? 0 : JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE, limit))
    return fail;
  HANDLE port = NULL, rd = NULL, wr = NULL, err = NULL;
  STARTUPINFOEXW si = {0};
  si.StartupInfo.cb = sizeof(STARTUPINFOW);
  DWORD flags = CREATE_SUSPENDED | CREATE_NEW_PROCESS_GROUP;
  if (wrapper) {
    port = CreateIoCompletionPort(INVALID_HANDLE_VALUE, NULL, 0, 1);
    JOBOBJECT_ASSOCIATE_COMPLETION_PORT bind = {NULL, port};
    if (!port || !SetInformationJobObject(job, JobObjectAssociateCompletionPortInformation, &bind, sizeof bind))
      return fail;
    si.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
    si.StartupInfo.hStdInput = GetStdHandle(STD_INPUT_HANDLE);
    si.StartupInfo.hStdOutput = GetStdHandle(STD_OUTPUT_HANDLE);
    si.StartupInfo.hStdError = GetStdHandle(STD_ERROR_HANDLE);
    SetHandleInformation(si.StartupInfo.hStdInput, HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT);
    SetHandleInformation(si.StartupInfo.hStdOutput, HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT);
    SetHandleInformation(si.StartupInfo.hStdError, HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT);
  } else {
    SECURITY_ATTRIBUTES sa = {sizeof sa, NULL, !c};
    if (!CreatePipe(&rd, &input, &sa, CHUNK) || !CreatePipe(&output[0], &wr, &sa, CHUNK))
      return fail;
    si.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
    if (c) {
      if (FAILED(CreatePseudoConsole(size_of(c, r), rd, wr, 0, &console)))
        return fail;
      drop(&rd);
      drop(&wr);
      SIZE_T size = 0;
      InitializeProcThreadAttributeList(NULL, 1, 0, &size);
      si.lpAttributeList = malloc(size);
      if (!si.lpAttributeList || !InitializeProcThreadAttributeList(si.lpAttributeList, 1, 0, &size) ||
          !UpdateProcThreadAttribute(si.lpAttributeList, 0, PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE, console,
                                     sizeof(console), NULL, NULL))
        return fail;
      si.StartupInfo.cb = sizeof(si);
      flags |= EXTENDED_STARTUPINFO_PRESENT | CREATE_UNICODE_ENVIRONMENT;
      si.StartupInfo.hStdInput = si.StartupInfo.hStdOutput = si.StartupInfo.hStdError = INVALID_HANDLE_VALUE;
      if (!SetEnvironmentVariableW(L"TERM", L"xterm-256color") || !SetEnvironmentVariableW(L"COLORTERM", L"truecolor"))
        return fail;
    } else {
      // The starter waits for EOF on our stdout after the ready line.
      const DWORD stdio[] = {STD_INPUT_HANDLE, STD_OUTPUT_HANDLE, STD_ERROR_HANDLE};
      for (size_t i = 0; i < 3; i++) {
        HANDLE h = GetStdHandle(stdio[i]);
        if (h && h != INVALID_HANDLE_VALUE)
          (void)SetHandleInformation(h, HANDLE_FLAG_INHERIT, 0);
      }
      if (!CreatePipe(&output[1], &err, &sa, CHUNK) || !SetHandleInformation(input, HANDLE_FLAG_INHERIT, 0) ||
          !SetHandleInformation(output[0], HANDLE_FLAG_INHERIT, 0) ||
          !SetHandleInformation(output[1], HANDLE_FLAG_INHERIT, 0))
        return fail;
      si.StartupInfo.hStdInput = rd;
      si.StartupInfo.hStdOutput = wr;
      si.StartupInfo.hStdError = err;
    }
  }
  if (!c)
    flags |= CREATE_NO_WINDOW;
  wchar_t *dir = wide(cwd);
  if (cwd && !dir)
    return fail;
  PROCESS_INFORMATION pi = {0};
  for (int attempt = 0; attempt < 2; attempt++) {
    wchar_t *cmd = wide(line);
    if (!cmd)
      return fail;
    BOOL ok = CreateProcessW(NULL, cmd, NULL, NULL, !c, flags | (attempt ? 0 : CREATE_BREAKAWAY_FROM_JOB), NULL, dir,
                             &si.StartupInfo, &pi);
    DWORD e = GetLastError();
    free(cmd);
    if (ok || e != ERROR_ACCESS_DENIED)
      break;
  }
  free(dir);
  drop(&rd);
  drop(&wr);
  drop(&err);
  if (si.lpAttributeList) {
    DeleteProcThreadAttributeList(si.lpAttributeList);
    free(si.lpAttributeList);
  }
  proc = pi.hProcess;
  if (!proc) {
    fprintf(stderr, "stillfail-runner: cannot start command\n");
    return fail;
  }
  if (!AssignProcessToJobObject(job, proc) || ResumeThread(pi.hThread) == (DWORD)-1) {
    TerminateProcess(proc, 1);
    WaitForSingleObject(proc, INFINITE);
    return fail;
  }
  drop(&pi.hThread);
  if (wrapper) {
    WaitForSingleObject(proc, INFINITE);
    finish();
    DWORD msg;
    ULONG_PTR key;
    OVERLAPPED *op;
    while (GetQueuedCompletionStatus(port, &msg, &key, &op, INFINITE) && msg != JOB_OBJECT_MSG_ACTIVE_PROCESS_ZERO) {
    }
    return (int)code;
  }
  wake = CreateEventW(NULL, FALSE, FALSE, NULL);
  if (!wake || worker(writer, NULL) || start_read(0, output[0]) || (!c && start_read(1, output[1]))) {
    TerminateJobObject(job, 1);
    return fail;
  }
  return pi.dwProcessId;
}
int rr_relay(void) {
  if (start_read(1, GetStdHandle(STD_INPUT_HANDLE))) {
    rr_signal(2, 1);
    return 1;
  }
  uint64_t until = 0;
  for (;;) {
    HANDLE h[3];
    int ids[3], count = 0;
    if (!exited) {
      ids[count] = 2;
      h[count++] = proc;
    }
    for (int i = 0; i < 2; i++)
      if (active[i]) {
        ids[count] = i;
        h[count++] = slots[i].ready;
      }
    uint64_t now = rr_now(0);
    if (exited && (now >= until || !active[0]))
      break;
    DWORD at = WaitForMultipleObjects(count, h, FALSE, exited ? (DWORD)(until - now) : INFINITE);
    if (at >= (DWORD)count)
      break;
    int i = ids[at];
    if (i == 2) {
      finish();
      until = rr_now(0) + 1000;
      continue;
    }
    Slot *s = &slots[i];
    if (!s->n) {
      active[i] = false;
      if (i && !exited)
        rr_signal(2, 1);
      continue;
    }
    if (i)
      rr_feed(s->bytes, s->n);
    else if (writeall(GetStdHandle(STD_OUTPUT_HANDLE), s->bytes, s->n) && !exited)
      rr_signal(2, 1);
    SetEvent(s->empty);
  }
  return ended ? 1 : (int)code;
}
// Each pending operation retains its buffer until completion or cancellation.
static OVERLAPPED tx;
static uint8_t block[CHUNK], *rx, *message, *out, *late, *given;
static size_t used, late_at, late_end;
static DWORD remaining, offset;
static void cancel(OVERLAPPED *op) {
  DWORD n;
  CancelIoEx(client, op);
  GetOverlappedResult(client, op, &n, TRUE);
}
static int take(DWORD n) {
  void *p = n > INT_MAX - used ? NULL : realloc(rx, used + n);
  if (!p)
    return -1;
  rx = p;
  memcpy(rx + used, block, n);
  used += n;
  return 0;
}
// Lets the connection go, keeping what had arrived of it for LATE: up to its last whole line. Only what is there now is
// read, so a station that still writes holds up nothing.
void rr_leave(void) {
  if (client) {
    DWORD n = 0, there = 0;
    bool whole = true;
    if (reading) {
      CancelIoEx(client, &io);
      if (GetOverlappedResult(client, &io, &n, TRUE) && n)
        whole = !take(n);
    }
    if (writing)
      cancel(&tx);
    if (!whole || !PeekNamedPipe(client, NULL, 0, NULL, &there, NULL))
      there = 0;
    while (there) {
      prepare_io(&io);
      if (!ReadFile(client, block, there < CHUNK ? there : CHUNK, NULL, &io) && GetLastError() != ERROR_IO_PENDING)
        break;
      if (!GetOverlappedResult(client, &io, &n, TRUE) || !n || take(n))
        break;
      there -= n;
    }
    while (used && rx[used - 1] != '\n')
      used--;
    free(late);
    late = rx;
    late_at = 0;
    late_end = used;
    rx = NULL;
    DisconnectNamedPipe(client);
    drop(&client);
  }
  reading = writing = lost = false;
  free(rx);
  rx = NULL;
  used = 0;
  free(out);
  out = NULL;
  remaining = offset = 0;
}
static int write_next(void) {
  while (remaining) {
    DWORD n = 0;
    prepare_io(&tx);
    if (!WriteFile(client, out + offset, remaining, &n, &tx)) {
      if (GetLastError() == ERROR_IO_PENDING) {
        writing = true;
        return 1;
      }
      lost = true;
      return -1;
    }
    if (!n) {
      lost = true;
      return -1;
    }
    offset += n;
    remaining -= n;
  }
  free(out);
  out = NULL;
  return 0;
}
int rr_send(const uint8_t *p, int n) {
  if (!client || writing || !p || n <= 0)
    return -1;
  out = malloc(n);
  if (!out) {
    lost = true;
    return -1;
  }
  memcpy(out, p, n);
  offset = 0;
  remaining = n;
  return write_next();
}
int rr_len(void) { return length; }
uint8_t *rr_data(void) { return given; }
static int next_line(void) {
  uint8_t *end = used ? memchr(rx, '\n', used) : NULL;
  if (!end)
    return 0;
  length = end - rx + 1;
  free(message);
  message = malloc(length);
  if (!message) {
    lost = true;
    return TICK;
  }
  memcpy(message, rx, length);
  given = message;
  used -= length;
  memmove(rx, rx + length, used);
  return MESSAGE;
}
static int keep(int i, uint8_t *b, uint64_t at) {
  Slot *s = &slots[i];
  length = s->n;
  memcpy(b, s->bytes, length);
  if (seek(i, at) || writeall(files[i], b, length)) {
    DWORD e = GetLastError();
    if (e == ERROR_DISK_FULL || e == ERROR_HANDLE_DISK_FULL || e == ERROR_DISK_QUOTA_EXCEEDED) {
      bool first = !full_wait[i];
      full_wait[i] = first ? FULL_FIRST_MS : full_wait[i] * 2;
      if (full_wait[i] > FULL_LAST_MS)
        full_wait[i] = FULL_LAST_MS;
      full_at[i] = rr_now(0) + full_wait[i];
      return first ? FULL : TICK;
    }
    full_wait[i] = 0;
    active[i] = false;
    return FAULT;
  }
  full_wait[i] = 0;
  if (!i)
    vt_write(b, length);
  SetEvent(s->empty);
  return RR_OUT + i;
}
int rr_poll(uint8_t *b, uint64_t stdout_at, uint64_t stderr_at, int ms) {
  if (late_at < late_end) {
    given = late + late_at;
    length = (uint8_t *)memchr(given, '\n', late_end - late_at) - given + 1;
    late_at += length;
    return LATE;
  }
  if (lost) {
    rr_leave();
    return DISCONNECT;
  }
  for (int i = 0; i < 2; i++) {
    if (!full_wait[i])
      continue;
    uint64_t now = rr_now(0);
    if (now >= full_at[i]) {
      int ev = keep(i, b, i ? stderr_at : stdout_at);
      if (ev != TICK)
        return ev;
    }
    int left = full_at[i] > now ? (int)(full_at[i] - now) : 0;
    if (ms < 0 || left < ms)
      ms = left;
  }
  if (client && !writing && !reading && WaitForSingleObject(accept_op.hEvent, 0) != WAIT_OBJECT_0) {
    int ev = next_line();
    if (ev)
      return ev;
    prepare_io(&io);
    BOOL ok = ReadFile(client, block, CHUNK, NULL, &io);
    if (!ok && GetLastError() != ERROR_IO_PENDING) {
      rr_leave();
      return DISCONNECT;
    }
    reading = true;
    if (ok)
      SetEvent(io.hEvent);
  }
  HANDLE h[6];
  int ids[6], count = 0;
  ids[count] = 2;
  h[count++] = accept_op.hEvent;
  if (!exited) {
    ids[count] = 3;
    h[count++] = proc;
  }
  if (writing) {
    ids[count] = 4;
    h[count++] = tx.hEvent;
  }
  if (reading && !writing) {
    ids[count] = 5;
    h[count++] = io.hEvent;
  }
  static int turn;
  for (int j = 0; j < 2; j++) {
    int i = (turn + j) % 2;
    if (active[i] && !full_wait[i]) {
      ids[count] = i;
      h[count++] = slots[i].ready;
    }
  }
  DWORD at = WaitForMultipleObjects(count, h, FALSE, ms < 0 ? INFINITE : (DWORD)ms);
  if (at >= (DWORD)count)
    return TICK;
  DWORD n = 0;
  int i = ids[at];
  if (i == 2) {
    BOOL ok = connected || GetOverlappedResult(listener, &accept_op, &n, FALSE);
    HANDLE accepted = listener;
    if (listen_next(false)) {
      ResetEvent(accept_op.hEvent);
      drop(&accepted);
      return FAULT;
    }
    if (!ok) {
      drop(&accepted);
      return TICK;
    }
    rr_leave();
    client = accepted;
    if (!tx.hEvent)
      tx.hEvent = CreateEventW(NULL, TRUE, FALSE, NULL);
    if (!tx.hEvent) {
      rr_leave();
      return DISCONNECT;
    }
    return CONNECT;
  }
  if (i == 3) {
    finish();
    return EXITED;
  }
  if (i == 4) {
    writing = false;
    if (!GetOverlappedResult(client, &tx, &n, FALSE) || !n || n > remaining) {
      rr_leave();
      return DISCONNECT;
    }
    offset += n;
    remaining -= n;
    return write_next() ? TICK : FLUSH;
  }
  if (i == 5) {
    reading = false;
    if (!GetOverlappedResult(client, &io, &n, FALSE) || !n || take(n)) {
      rr_leave();
      return DISCONNECT;
    }
    int ev = next_line();
    return ev ? ev : TICK;
  }
  turn = 1 - i;
  if (!slots[i].n) {
    active[i] = false;
    return EOF_OUT + i;
  }
  return keep(i, b, i ? stderr_at : stdout_at);
}
