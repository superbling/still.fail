#ifdef _WIN32
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#ifndef _WIN32_WINNT
#define _WIN32_WINNT 0x0A00
#endif
#include <winsock2.h>
#include <ws2tcpip.h>
#include <windows.h>
#include <errno.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <wchar.h>
#include "../../host_native/native/net.h"

#define UPKEEP_MANIFEST_MAX_BYTES (8 * 1024 * 1024)
#define WIN_EPOCH_DIFF_100NS 116444736000000000ULL

static wchar_t *wf_utf8_to_wide(const char *s) {
    if (!s) return NULL;
    int n = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, s, -1, NULL, 0);
    if (n <= 0) return NULL;
    wchar_t *w = (wchar_t *)malloc((size_t)n * sizeof(wchar_t));
    if (!w) return NULL;
    if (MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, s, -1, w, n) <= 0) {
        free(w);
        return NULL;
    }
    return w;
}

static char *wf_wide_to_utf8(const wchar_t *w, int *out_len) {
    if (!w) return NULL;
    int n = WideCharToMultiByte(CP_UTF8, 0, w, -1, NULL, 0, NULL, NULL);
    if (n <= 0) return NULL;
    char *s = (char *)malloc((size_t)n);
    if (!s) return NULL;
    if (WideCharToMultiByte(CP_UTF8, 0, w, -1, s, n, NULL, NULL) <= 0) {
        free(s);
        return NULL;
    }
    if (out_len) *out_len = n - 1;
    return s;
}

static int wf_is_not_found(DWORD err) {
    return err == ERROR_FILE_NOT_FOUND || err == ERROR_PATH_NOT_FOUND || err == ERROR_INVALID_NAME;
}

static uint64_t wf_ft64(FILETIME ft) {
    return ((uint64_t)ft.dwHighDateTime << 32) | (uint64_t)ft.dwLowDateTime;
}

static void wf_ft_to_unix(FILETIME ft, long long *sec_out, long *nsec_out) {
    uint64_t v = wf_ft64(ft);
    if (v < WIN_EPOCH_DIFF_100NS) {
        *sec_out = 0;
        *nsec_out = 0;
        return;
    }
    uint64_t rel = v - WIN_EPOCH_DIFF_100NS;
    *sec_out = (long long)(rel / 10000000ULL);
    *nsec_out = (long)((rel % 10000000ULL) * 100ULL);
}

static int64_t wf_ft_to_ms(FILETIME ft) {
    uint64_t v = wf_ft64(ft);
    if (v < WIN_EPOCH_DIFF_100NS) return 0;
    return (int64_t)((v - WIN_EPOCH_DIFF_100NS) / 10000ULL);
}

static int wf_reparse_tag(HANDLE h, DWORD *tag_out) {
    FILE_ATTRIBUTE_TAG_INFO info;
    if (!GetFileInformationByHandleEx(h, FileAttributeTagInfo, &info, (DWORD)sizeof(info))) {
        return 0;
    }
    if ((info.FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0) {
        *tag_out = info.ReparseTag;
        return 1;
    }
    *tag_out = 0;
    return 0;
}

static int wf_is_name_surrogate(DWORD tag) {
    return (tag & 0x20000000U) != 0;
}

static int64_t upkeep_now_ms(void) {
    return (int64_t)GetTickCount64();
}

static int64_t upkeep_deadline_ms(int timeout_ms) {
    if (timeout_ms <= 0) return 0;
    return upkeep_now_ms() + (int64_t)timeout_ms;
}

static int upkeep_cancelled_or_expired(int wake_fd, int64_t deadline_ms) {
    if (deadline_ms > 0 && upkeep_now_ms() >= deadline_ms) {
        errno = ETIMEDOUT;
        return 1;
    }
    if (wake_fd >= 0) {
        WSAPOLLFD pfd;
        pfd.fd = (SOCKET)(uintptr_t)wake_fd;
        pfd.events = POLLRDNORM;
        pfd.revents = 0;
        if (WSAPoll(&pfd, 1, 0) > 0) {
            errno = ECANCELED;
            return 1;
        }
    }
    return 0;
}

int upkeep_stat(const char *p, int64_t *dev, int64_t *mtime) {
    if (!p || !p[0] || !dev || !mtime) return -1;
    wchar_t *wp = wf_utf8_to_wide(p);
    if (!wp) return -1;
    HANDLE h = CreateFileW(
        wp,
        FILE_READ_ATTRIBUTES,
        FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
        NULL,
        OPEN_EXISTING,
        FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT,
        NULL);
    DWORD err = h == INVALID_HANDLE_VALUE ? GetLastError() : 0;
    free(wp);
    if (h == INVALID_HANDLE_VALUE) {
        return wf_is_not_found(err) ? 0 : -1;
    }
    BY_HANDLE_FILE_INFORMATION bhfi;
    if (!GetFileInformationByHandle(h, &bhfi)) {
        CloseHandle(h);
        return -1;
    }
    *dev = (int64_t)bhfi.dwVolumeSerialNumber;
    *mtime = wf_ft_to_ms(bhfi.ftLastWriteTime);
    DWORD rtag = 0;
    int is_rp = wf_reparse_tag(h, &rtag);
    DWORD ftype = GetFileType(h);
    CloseHandle(h);
    if (is_rp && wf_is_name_surrogate(rtag)) return 3;
    if ((bhfi.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0) return 1;
    if (ftype == FILE_TYPE_DISK) return 2;
    return 3;
}

int64_t upkeep_file_size(const char *p) {
    if (!p || !p[0]) return -1;
    wchar_t *wp = wf_utf8_to_wide(p);
    if (!wp) return -1;
    HANDLE h = CreateFileW(
        wp,
        FILE_READ_ATTRIBUTES,
        FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
        NULL,
        OPEN_EXISTING,
        FILE_FLAG_OPEN_REPARSE_POINT,
        NULL);
    free(wp);
    if (h == INVALID_HANDLE_VALUE) return -1;
    BY_HANDLE_FILE_INFORMATION bhfi;
    DWORD rtag = 0;
    int ok = GetFileType(h) == FILE_TYPE_DISK &&
             GetFileInformationByHandle(h, &bhfi) &&
             (bhfi.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) == 0 &&
             !(wf_reparse_tag(h, &rtag) && wf_is_name_surrogate(rtag));
    LARGE_INTEGER sz;
    sz.QuadPart = -1;
    if (ok && !GetFileSizeEx(h, &sz)) sz.QuadPart = -1;
    CloseHandle(h);
    return (int64_t)sz.QuadPart;
}

char *upkeep_real(const char *path, int *length) {
    if (!path || !path[0] || !length) return NULL;
    wchar_t *wp = wf_utf8_to_wide(path);
    if (!wp) return NULL;
    HANDLE h = CreateFileW(
        wp,
        FILE_READ_ATTRIBUTES,
        FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
        NULL,
        OPEN_EXISTING,
        FILE_FLAG_BACKUP_SEMANTICS,
        NULL);
    free(wp);
    if (h == INVALID_HANDLE_VALUE) return NULL;
    DWORD need = GetFinalPathNameByHandleW(h, NULL, 0, FILE_NAME_NORMALIZED);
    if (need == 0) {
        CloseHandle(h);
        return NULL;
    }
    wchar_t *buf = (wchar_t *)malloc(((size_t)need + 1) * sizeof(wchar_t));
    if (!buf) {
        CloseHandle(h);
        return NULL;
    }
    DWORD got = GetFinalPathNameByHandleW(h, buf, need, FILE_NAME_NORMALIZED);
    CloseHandle(h);
    if (got == 0 || got >= need) {
        free(buf);
        return NULL;
    }
    buf[got] = L'\0';
    wchar_t *trimmed = buf;
    if (wcsncmp(buf, L"\\\\?\\UNC\\", 8) == 0) {
        buf[6] = L'\\';
        trimmed = buf + 6;
    } else if (wcsncmp(buf, L"\\\\?\\", 4) == 0 && got >= 6 && buf[5] == L':') {
        trimmed = buf + 4;
    }
    /* With `/` between its names, as the package joins every path it makes from one (`real(dir) == Some(dir)`):
       Windows takes either. */
    for (wchar_t *c = trimmed; *c; ++c) if (*c == L'\\') *c = L'/';
    char *out = wf_wide_to_utf8(trimmed, length);
    free(buf);
    return out;
}

int upkeep_sync_fs(const char *dir) {
    (void)dir;
    return 0;
}

int upkeep_sync(const char *path) {
    if (!path || !path[0]) return -1;
    wchar_t *wp = wf_utf8_to_wide(path);
    if (!wp) return -1;
    HANDLE h = CreateFileW(
        wp,
        FILE_READ_ATTRIBUTES,
        FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
        NULL,
        OPEN_EXISTING,
        FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT,
        NULL);
    if (h == INVALID_HANDLE_VALUE) {
        free(wp);
        return -1;
    }
    BY_HANDLE_FILE_INFORMATION bhfi;
    DWORD rtag = 0;
    int ok = GetFileInformationByHandle(h, &bhfi) &&
             !(wf_reparse_tag(h, &rtag) && wf_is_name_surrogate(rtag));
    int is_dir = ok && ((bhfi.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0);
    CloseHandle(h);
    if (!ok) {
        free(wp);
        return -1;
    }
    if (is_dir) {
        /* Windows does not require or permit FlushFileBuffers on directories without admin privileges. */
        free(wp);
        return 0;
    }
    HANDLE hw = CreateFileW(
        wp,
        GENERIC_WRITE,
        FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
        NULL,
        OPEN_EXISTING,
        FILE_FLAG_OPEN_REPARSE_POINT,
        NULL);
    free(wp);
    if (hw == INVALID_HANDLE_VALUE) return -1;
    int res = FlushFileBuffers(hw) ? 0 : -1;
    CloseHandle(hw);
    return res;
}

int upkeep_lock_marker(const char *path, const char *marker) {
    if (!path || !marker) return -1;
    wchar_t *wp = wf_utf8_to_wide(path);
    if (!wp) return -1;
    HANDLE h = CreateFileW(wp, GENERIC_WRITE, 0, NULL, CREATE_NEW, FILE_ATTRIBUTE_NORMAL, NULL);
    if (h == INVALID_HANDLE_VALUE) {
        DWORD err = GetLastError();
        free(wp);
        return err == ERROR_FILE_EXISTS ? 0 : -1;
    }
    size_t n = strlen(marker);
    size_t off = 0;
    int ok = 1;
    while (off < n) {
        DWORD chunk = (n - off > 65536U) ? 65536U : (DWORD)(n - off);
        DWORD wrote = 0;
        if (!WriteFile(h, marker + off, chunk, &wrote, NULL) || wrote == 0) { ok = 0; break; }
        off += (size_t)wrote;
    }
    if (ok && !FlushFileBuffers(h)) ok = 0;
    if (!CloseHandle(h)) ok = 0;
    if (!ok) DeleteFileW(wp);
    free(wp);
    return ok ? 1 : -1;
}

int upkeep_pool_lock(const char *path) {
    if (!path || !path[0]) return -1;
    wchar_t *wp = wf_utf8_to_wide(path);
    if (!wp) return -1;
    if (!CreateDirectoryW(wp, NULL)) {
        DWORD err = GetLastError();
        free(wp);
        return err == ERROR_ALREADY_EXISTS ? 0 : -1;
    }
    size_t plen = strlen(path);
    char *pid_path = (char *)malloc(plen + 8);
    if (!pid_path) {
        RemoveDirectoryW(wp);
        free(wp);
        return -1;
    }
    snprintf(pid_path, plen + 8, "%s\\pid", path);
    wchar_t *wpid = wf_utf8_to_wide(pid_path);
    free(pid_path);
    if (!wpid) {
        RemoveDirectoryW(wp);
        free(wp);
        return -1;
    }
    HANDLE hf = CreateFileW(wpid, GENERIC_WRITE, 0, NULL, CREATE_NEW, FILE_ATTRIBUTE_NORMAL, NULL);
    char buf[32];
    int n = snprintf(buf, sizeof(buf), "%lu", (unsigned long)GetCurrentProcessId());
    DWORD wrote = 0;
    int ok = (hf != INVALID_HANDLE_VALUE) && n > 0 && WriteFile(hf, buf, (DWORD)n, &wrote, NULL) && wrote == (DWORD)n;
    if (hf != INVALID_HANDLE_VALUE) CloseHandle(hf);
    if (!ok) {
        DeleteFileW(wpid);
        RemoveDirectoryW(wp);
    }
    free(wpid);
    free(wp);
    return ok ? 1 : -1;
}

int upkeep_disk_space(const char *path, int64_t *free_out, int64_t *total_out) {
    if (!path || !path[0] || !free_out || !total_out) return -1;
    wchar_t *wp = wf_utf8_to_wide(path);
    if (!wp) return -1;
    ULARGE_INTEGER avail, total;
    BOOL ok = GetDiskFreeSpaceExW(wp, &avail, &total, NULL);
    free(wp);
    if (!ok) return -1;
    *free_out = (int64_t)avail.QuadPart;
    *total_out = (int64_t)total.QuadPart;
    return 0;
}

int upkeep_is_macos(void) {
    return 0;
}

int upkeep_copy_mode(const char *src, const char *dst) {
    if (!src || !dst) return -1;
    wchar_t *ws = wf_utf8_to_wide(src);
    wchar_t *wd = wf_utf8_to_wide(dst);
    if (!ws || !wd) { free(ws); free(wd); return -1; }
    DWORD sa = GetFileAttributesW(ws);
    DWORD da = GetFileAttributesW(wd);
    free(ws);
    if (sa == INVALID_FILE_ATTRIBUTES || da == INVALID_FILE_ATTRIBUTES) {
        free(wd);
        return -1;
    }
    DWORD next = (da & ~FILE_ATTRIBUTE_READONLY) | (sa & FILE_ATTRIBUTE_READONLY);
    int rc = SetFileAttributesW(wd, next) ? 0 : -1;
    free(wd);
    return rc;
}

int upkeep_has_mount_within(const char *path) {
    if (!path || !path[0]) return -1;
    wchar_t *wp = wf_utf8_to_wide(path);
    if (!wp) return -1;
    HANDLE h = CreateFileW(
        wp,
        FILE_READ_ATTRIBUTES,
        FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
        NULL,
        OPEN_EXISTING,
        FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT,
        NULL);
    free(wp);
    if (h == INVALID_HANDLE_VALUE) return -1;
    DWORD rtag = 0;
    int is_rp = wf_reparse_tag(h, &rtag);
    CloseHandle(h);
    if (is_rp && wf_is_name_surrogate(rtag)) return 1;
    return 0;
}

static int wf_is_sep(char c) { return c == '/' || c == '\\'; }

static int wf_is_abs(const char *p) {
    if (!p || !p[0]) return 0;
    if (wf_is_sep(p[0])) return 1;
    if (((p[0] >= 'A' && p[0] <= 'Z') || (p[0] >= 'a' && p[0] <= 'z')) && p[1] == ':' && wf_is_sep(p[2])) return 1;
    return 0;
}

static int wf_path_prefix_eq(const char *a, const char *b, size_t n) {
    for (size_t i = 0; i < n; ++i) {
        char ca = a[i], cb = b[i];
        if (wf_is_sep(ca) && wf_is_sep(cb)) continue;
        if (ca >= 'A' && ca <= 'Z') ca = (char)(ca - 'A' + 'a');
        if (cb >= 'A' && cb <= 'Z') cb = (char)(cb - 'A' + 'a');
        if (ca != cb) return 0;
    }
    return 1;
}

static char *wf_join_path(const char *dir, const char *name) {
    size_t dlen = strlen(dir);
    while (dlen > 0 && wf_is_sep(dir[dlen - 1])) dlen--;
    size_t nlen = strlen(name);
    char *out = (char *)malloc(dlen + 1 + nlen + 1);
    if (!out) return NULL;
    memcpy(out, dir, dlen);
    out[dlen] = '\\';
    memcpy(out + dlen + 1, name, nlen + 1);
    return out;
}

static int wf_delete_file_force(const wchar_t *wpath) {
    if (DeleteFileW(wpath)) return 0;
    DWORD err = GetLastError();
    if (wf_is_not_found(err)) return 0;
    if (err == ERROR_ACCESS_DENIED) {
        DWORD attrs = GetFileAttributesW(wpath);
        if (attrs != INVALID_FILE_ATTRIBUTES && (attrs & FILE_ATTRIBUTE_READONLY)) {
            (void)SetFileAttributesW(wpath, attrs & ~FILE_ATTRIBUTE_READONLY);
            if (DeleteFileW(wpath) || wf_is_not_found(GetLastError())) return 0;
        }
    }
    return -1;
}

static int wf_remove_dir_force(const wchar_t *wpath) {
    if (RemoveDirectoryW(wpath)) return 0;
    DWORD err = GetLastError();
    if (wf_is_not_found(err)) return 0;
    if (err == ERROR_ACCESS_DENIED) {
        DWORD attrs = GetFileAttributesW(wpath);
        if (attrs != INVALID_FILE_ATTRIBUTES && (attrs & FILE_ATTRIBUTE_READONLY)) {
            (void)SetFileAttributesW(wpath, attrs & ~FILE_ATTRIBUTE_READONLY);
            if (RemoveDirectoryW(wpath) || wf_is_not_found(GetLastError())) return 0;
        }
    }
    return -1;
}

static int wf_rm_dir_rec(const char *dir_utf8, DWORD allowed_vol, int depth, int wake_fd, int64_t deadline_ms) {
    if (depth > 256) {
        errno = ELOOP;
        return -1;
    }
    if (upkeep_cancelled_or_expired(wake_fd, deadline_ms)) return -2;

    char *pattern = wf_join_path(dir_utf8, "*");
    if (!pattern) return -1;
    wchar_t *wpat = wf_utf8_to_wide(pattern);
    free(pattern);
    if (!wpat) return -1;

    WIN32_FIND_DATAW fd;
    HANDLE hfind = FindFirstFileW(wpat, &fd);
    free(wpat);
    if (hfind == INVALID_HANDLE_VALUE) {
        DWORD err = GetLastError();
        return wf_is_not_found(err) ? 0 : -1;
    }

    int err = 0;
    do {
        if (upkeep_cancelled_or_expired(wake_fd, deadline_ms)) { err = -2; break; }
        if (wcscmp(fd.cFileName, L".") == 0 || wcscmp(fd.cFileName, L"..") == 0) continue;
        char *name = wf_wide_to_utf8(fd.cFileName, NULL);
        if (!name) { err = -1; continue; }
        char *child = wf_join_path(dir_utf8, name);
        free(name);
        if (!child) { err = -1; continue; }
        wchar_t *wchild = wf_utf8_to_wide(child);
        if (!wchild) { free(child); err = -1; continue; }

        int is_rp = (fd.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0;
        int is_dir = (fd.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0;
        if (is_rp) {
            /* Never recurse into reparse points (symlinks/junctions); unlink the link itself. */
            int rc = is_dir ? wf_remove_dir_force(wchild) : wf_delete_file_force(wchild);
            if (rc != 0) err = -1;
        } else if (is_dir) {
            /* Hold directory open without FILE_SHARE_DELETE across recursion to block rename/junction swaps. */
            HANDLE hsub = CreateFileW(
                wchild,
                FILE_READ_ATTRIBUTES,
                FILE_SHARE_READ | FILE_SHARE_WRITE,
                NULL,
                OPEN_EXISTING,
                FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT,
                NULL);
            if (hsub == INVALID_HANDLE_VALUE) {
                if (!wf_is_not_found(GetLastError())) err = -1;
            } else {
                BY_HANDLE_FILE_INFORMATION bhfi;
                DWORD rtag = 0;
                int sub_ok = GetFileInformationByHandle(hsub, &bhfi) &&
                             (bhfi.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0 &&
                             !(wf_reparse_tag(hsub, &rtag) && wf_is_name_surrogate(rtag)) &&
                             bhfi.dwVolumeSerialNumber == allowed_vol;
                if (!sub_ok) {
                    CloseHandle(hsub);
                    err = -1;
                } else {
                    int sub_rc = wf_rm_dir_rec(child, allowed_vol, depth + 1, wake_fd, deadline_ms);
                    CloseHandle(hsub);
                    if (sub_rc == -2) {
                        free(wchild);
                        free(child);
                        err = -2;
                        break;
                    }
                    if (sub_rc != 0 || wf_remove_dir_force(wchild) != 0) err = -1;
                }
            }
        } else {
            if (wf_delete_file_force(wchild) != 0) err = -1;
        }
        free(wchild);
        free(child);
    } while (FindNextFileW(hfind, &fd));

    FindClose(hfind);
    return err;
}

int upkeep_rm_rf_one_fs_checked(const char *trusted_root, const char *path, int64_t require_dev, int wake_fd, int timeout_ms) {
    if (!wf_is_abs(trusted_root) || !wf_is_abs(path)) { errno = EINVAL; return -1; }
    int64_t deadline = upkeep_deadline_ms(timeout_ms);
    if (upkeep_cancelled_or_expired(wake_fd, deadline)) return -2;

    size_t rlen = strlen(trusted_root), plen = strlen(path);
    while (rlen > 1 && wf_is_sep(trusted_root[rlen - 1]) && !(rlen == 3 && trusted_root[1] == ':')) rlen--;
    while (plen > 1 && wf_is_sep(path[plen - 1]) && !(plen == 3 && path[1] == ':')) plen--;
    if (plen <= rlen) { errno = EINVAL; return -1; }

    size_t rel_off;
    if (wf_is_sep(trusted_root[rlen - 1])) {
        if (!wf_path_prefix_eq(path, trusted_root, rlen)) { errno = EINVAL; return -1; }
        rel_off = rlen;
    } else {
        if (!wf_path_prefix_eq(path, trusted_root, rlen) || !wf_is_sep(path[rlen])) { errno = EINVAL; return -1; }
        rel_off = rlen + 1;
    }

    char *root_copy = (char *)malloc(rlen + 1);
    if (!root_copy) return -1;
    memcpy(root_copy, trusted_root, rlen);
    root_copy[rlen] = '\0';
    wchar_t *wroot = wf_utf8_to_wide(root_copy);
    if (!wroot) { free(root_copy); return -1; }
    /* Hold trusted_root and every intermediate directory open without FILE_SHARE_DELETE until deletion ends. */
    HANDLE *held = NULL;
    size_t nheld = 0, capheld = 0;
    HANDLE hroot = CreateFileW(
        wroot,
        FILE_READ_ATTRIBUTES,
        FILE_SHARE_READ | FILE_SHARE_WRITE,
        NULL,
        OPEN_EXISTING,
        FILE_FLAG_BACKUP_SEMANTICS,
        NULL);
    DWORD rerr = hroot == INVALID_HANDLE_VALUE ? GetLastError() : 0;
    free(wroot);
    if (hroot == INVALID_HANDLE_VALUE) {
        free(root_copy);
        return wf_is_not_found(rerr) ? 0 : -1;
    }
    BY_HANDLE_FILE_INFORMATION root_info;
    BOOL got_root = GetFileInformationByHandle(hroot, &root_info);
    if (!got_root || (root_info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) == 0) {
        CloseHandle(hroot);
        free(root_copy);
        return -1;
    }
    DWORD allowed_vol = root_info.dwVolumeSerialNumber;
    if (require_dev >= 0 && (int64_t)allowed_vol != require_dev) {
        CloseHandle(hroot);
        free(root_copy);
        errno = EXDEV;
        return -1;
    }
    capheld = 16;
    held = (HANDLE *)malloc(capheld * sizeof(HANDLE));
    if (!held) {
        CloseHandle(hroot);
        free(root_copy);
        return -1;
    }
    held[nheld++] = hroot;

    /* Walk every intermediate segment with FILE_FLAG_OPEN_REPARSE_POINT + volume pin + no FILE_SHARE_DELETE. */
    int rc = 0;
    char *cur = root_copy;
    size_t pos = rel_off;
    while (pos < plen) {
        if (upkeep_cancelled_or_expired(wake_fd, deadline)) { rc = -2; goto cleanup_held; }
        size_t end = pos;
        while (end < plen && !wf_is_sep(path[end])) end++;
        size_t clen = end - pos;
        if (clen == 0 || (clen == 1 && path[pos] == '.') || (clen == 2 && path[pos] == '.' && path[pos + 1] == '.')) {
            errno = EINVAL;
            rc = -1;
            goto cleanup_held;
        }
        char *comp = (char *)malloc(clen + 1);
        if (!comp) { rc = -1; goto cleanup_held; }
        memcpy(comp, path + pos, clen);
        comp[clen] = '\0';
        char *next = wf_join_path(cur, comp);
        free(comp);
        free(cur);
        cur = next;
        if (!cur) { rc = -1; goto cleanup_held; }
        int is_leaf = (end == plen);
        if (!is_leaf) {
            wchar_t *wcur = wf_utf8_to_wide(cur);
            if (!wcur) { rc = -1; goto cleanup_held; }
            HANDLE h = CreateFileW(
                wcur,
                FILE_READ_ATTRIBUTES,
                FILE_SHARE_READ | FILE_SHARE_WRITE,
                NULL,
                OPEN_EXISTING,
                FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT,
                NULL);
            DWORD cerr = h == INVALID_HANDLE_VALUE ? GetLastError() : 0;
            free(wcur);
            if (h == INVALID_HANDLE_VALUE) {
                rc = wf_is_not_found(cerr) ? 0 : -1;
                goto cleanup_held;
            }
            BY_HANDLE_FILE_INFORMATION cinfo;
            DWORD rtag = 0;
            int ok = GetFileInformationByHandle(h, &cinfo) &&
                     (cinfo.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0 &&
                     !(wf_reparse_tag(h, &rtag) && wf_is_name_surrogate(rtag)) &&
                     cinfo.dwVolumeSerialNumber == allowed_vol;
            if (!ok) {
                CloseHandle(h);
                errno = EXDEV;
                rc = -1;
                goto cleanup_held;
            }
            if (nheld == capheld) {
                size_t ncap = capheld * 2;
                HANDLE *nh = (HANDLE *)realloc(held, ncap * sizeof(HANDLE));
                if (!nh) { CloseHandle(h); rc = -1; goto cleanup_held; }
                held = nh;
                capheld = ncap;
            }
            held[nheld++] = h;
            pos = end + 1;
        } else {
            break;
        }
    }

    wchar_t *wleaf = wf_utf8_to_wide(cur);
    if (!wleaf) { rc = -1; goto cleanup_held; }
    HANDLE hleaf = CreateFileW(
        wleaf,
        FILE_READ_ATTRIBUTES,
        FILE_SHARE_READ | FILE_SHARE_WRITE,
        NULL,
        OPEN_EXISTING,
        FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT,
        NULL);
    if (hleaf == INVALID_HANDLE_VALUE) {
        DWORD err = GetLastError();
        free(wleaf);
        rc = wf_is_not_found(err) ? 0 : -1;
        goto cleanup_held;
    }
    BY_HANDLE_FILE_INFORMATION linfo;
    DWORD rtag = 0;
    int got_leaf = GetFileInformationByHandle(hleaf, &linfo);
    int is_rp = got_leaf && wf_reparse_tag(hleaf, &rtag) && wf_is_name_surrogate(rtag);
    if (!got_leaf) {
        CloseHandle(hleaf);
        free(wleaf);
        rc = -1;
        goto cleanup_held;
    }
    int is_dir = (linfo.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0;
    if (is_rp) {
        CloseHandle(hleaf);
        rc = is_dir ? wf_remove_dir_force(wleaf) : wf_delete_file_force(wleaf);
    } else if (!is_dir) {
        CloseHandle(hleaf);
        rc = wf_delete_file_force(wleaf);
    } else if (linfo.dwVolumeSerialNumber != allowed_vol) {
        CloseHandle(hleaf);
        errno = EXDEV;
        rc = -1;
    } else {
        /* Keep hleaf open without FILE_SHARE_DELETE during recursion, then close and remove. */
        rc = wf_rm_dir_rec(cur, allowed_vol, 0, wake_fd, deadline);
        CloseHandle(hleaf);
        if (rc == 0) rc = wf_remove_dir_force(wleaf);
    }
    free(wleaf);

cleanup_held:
    while (nheld > 0) CloseHandle(held[--nheld]);
    free(held);
    free(cur);
    return rc;
}

int upkeep_rm_rf_one_fs(const char *trusted_root, const char *path, int wake_fd, int timeout_ms) {
    return upkeep_rm_rf_one_fs_checked(trusted_root, path, -1, wake_fd, timeout_ms);
}

typedef struct {
    char *data;
    size_t len;
    size_t cap;
} upkeep_buf;

static int upkeep_buf_append(upkeep_buf *b, const char *s, size_t n) {
    if (n > UPKEEP_MANIFEST_MAX_BYTES || b->len > UPKEEP_MANIFEST_MAX_BYTES - n) {
        return -3;
    }
    if (b->len + n > b->cap) {
        size_t next = b->cap ? b->cap * 2 : 4096;
        while (next < b->len + n) next *= 2;
        if (next > UPKEEP_MANIFEST_MAX_BYTES) next = UPKEEP_MANIFEST_MAX_BYTES;
        char *p = (char *)realloc(b->data, next);
        if (!p) return -2;
        b->data = p;
        b->cap = next;
    }
    memcpy(b->data + b->len, s, n);
    b->len += n;
    return 0;
}

static int upkeep_cmp_str(const void *a, const void *b) {
    const char *sa = *(const char *const *)a;
    const char *sb = *(const char *const *)b;
    return strcmp(sa, sb);
}

static int wf_manifest_record(upkeep_buf *out, const BY_HANDLE_FILE_INFORMATION *info, char kind, const char *path) {
    long long sec = 0;
    long nsec = 0;
    wf_ft_to_unix(info->ftLastWriteTime, &sec, &nsec);
    unsigned long long ino = ((unsigned long long)info->nFileIndexHigh << 32) | (unsigned long long)info->nFileIndexLow;
    long long sz = (long long)(((uint64_t)info->nFileSizeHigh << 32) | (uint64_t)info->nFileSizeLow);
    unsigned mode = (kind == 'd') ? 0755u : (kind == 'l' ? 0777u : 0644u);
    char head[160];
    int hn = snprintf(
        head,
        sizeof(head),
        "%lld:%llu:%lld:%lld.%09ld:%o:%c:",
        (long long)info->dwVolumeSerialNumber,
        ino,
        sz,
        sec,
        nsec,
        mode,
        kind);
    if (hn < 0 || (size_t)hn >= sizeof(head)) return -2;
    int rc = upkeep_buf_append(out, head, (size_t)hn);
    if (rc != 0) return rc;
    return upkeep_buf_append(out, path, strlen(path) + 1);
}

static int wf_read_sorted_names(const char *dir_utf8, char ***names_out, size_t *count_out, int wake_fd, int64_t deadline_ms) {
    char *pattern = wf_join_path(dir_utf8, "*");
    if (!pattern) return -2;
    wchar_t *wpat = wf_utf8_to_wide(pattern);
    free(pattern);
    if (!wpat) return -2;
    WIN32_FIND_DATAW fd;
    HANDLE hfind = FindFirstFileW(wpat, &fd);
    free(wpat);
    if (hfind == INVALID_HANDLE_VALUE) return -2;

    char **names = NULL;
    size_t count = 0, cap = 0, total_bytes = 0;
    int rc = 0;
    do {
        if (upkeep_cancelled_or_expired(wake_fd, deadline_ms)) { rc = -4; break; }
        if (wcscmp(fd.cFileName, L".") == 0 || wcscmp(fd.cFileName, L"..") == 0) continue;
        char *name = wf_wide_to_utf8(fd.cFileName, NULL);
        if (!name) { rc = -2; break; }
        size_t nlen = strlen(name) + 1;
        if (nlen > UPKEEP_MANIFEST_MAX_BYTES || total_bytes > UPKEEP_MANIFEST_MAX_BYTES - nlen) {
            free(name);
            rc = -3;
            break;
        }
        total_bytes += nlen;
        if (count == cap) {
            size_t next = cap ? cap * 2 : 32;
            char **p = (char **)realloc(names, next * sizeof(char *));
            if (!p) { free(name); rc = -2; break; }
            names = p;
            cap = next;
        }
        names[count++] = name;
    } while (FindNextFileW(hfind, &fd));
    FindClose(hfind);

    if (rc != 0) {
        for (size_t i = 0; i < count; ++i) free(names[i]);
        free(names);
        return rc;
    }
    if (count > 1) qsort(names, count, sizeof(char *), upkeep_cmp_str);
    *names_out = names;
    *count_out = count;
    return 0;
}

static int wf_manifest_walk(const char *dir_utf8, DWORD root_vol, const char *prefix, int depth, upkeep_buf *out, int wake_fd, int64_t deadline_ms) {
    if (depth > 256) return -2;
    if (upkeep_cancelled_or_expired(wake_fd, deadline_ms)) return -4;
    char **names = NULL;
    size_t count = 0;
    int rc = wf_read_sorted_names(dir_utf8, &names, &count, wake_fd, deadline_ms);
    size_t plen = strlen(prefix);
    for (size_t i = 0; rc == 0 && i < count; ++i) {
        if (upkeep_cancelled_or_expired(wake_fd, deadline_ms)) { rc = -4; break; }
        const char *name = names[i];
        char *child_os = wf_join_path(dir_utf8, name);
        if (!child_os) { rc = -2; break; }
        wchar_t *wchild = wf_utf8_to_wide(child_os);
        if (!wchild) { free(child_os); rc = -2; break; }
        HANDLE h = CreateFileW(
            wchild,
            FILE_READ_ATTRIBUTES,
            FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
            NULL,
            OPEN_EXISTING,
            FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT,
            NULL);
        free(wchild);
        if (h == INVALID_HANDLE_VALUE) { free(child_os); rc = -2; break; }
        BY_HANDLE_FILE_INFORMATION info;
        DWORD rtag = 0;
        int got = GetFileInformationByHandle(h, &info);
        int is_rp = got && wf_reparse_tag(h, &rtag);
        DWORD ftype = GetFileType(h);
        CloseHandle(h);
        if (!got) { free(child_os); rc = -2; break; }
        if (info.dwVolumeSerialNumber != root_vol) { free(child_os); rc = -1; break; }

        char kind = 0;
        if (is_rp && wf_is_name_surrogate(rtag)) {
            if (rtag == IO_REPARSE_TAG_SYMLINK) kind = 'l';
            else { free(child_os); rc = -1; break; }
        } else if ((info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0) {
            kind = 'd';
        } else if (ftype == FILE_TYPE_DISK) {
            kind = 'f';
        } else {
            free(child_os);
            rc = -1;
            break;
        }

        size_t nlen = strlen(name);
        char *child_rec = (char *)malloc(plen + 1 + nlen + 1);
        if (!child_rec) { free(child_os); rc = -2; break; }
        memcpy(child_rec, prefix, plen);
        child_rec[plen] = '/';
        memcpy(child_rec + plen + 1, name, nlen + 1);

        rc = wf_manifest_record(out, &info, kind, child_rec);
        if (rc == 0 && kind == 'd') {
            rc = wf_manifest_walk(child_os, root_vol, child_rec, depth + 1, out, wake_fd, deadline_ms);
        }
        free(child_rec);
        free(child_os);
    }
    for (size_t i = 0; i < count; ++i) free(names[i]);
    free(names);
    return rc;
}

char *upkeep_workspace_manifest(const char *root, int *length, int wake_fd, int timeout_ms) {
    if (!length) return NULL;
    int64_t deadline = upkeep_deadline_ms(timeout_ms);
    if (upkeep_cancelled_or_expired(wake_fd, deadline)) {
        *length = -4;
        return NULL;
    }
    if (!root || !root[0]) {
        *length = -2;
        return NULL;
    }
    wchar_t *wroot = wf_utf8_to_wide(root);
    if (!wroot) { *length = -2; return NULL; }
    HANDLE h = CreateFileW(
        wroot,
        FILE_READ_ATTRIBUTES,
        FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
        NULL,
        OPEN_EXISTING,
        FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT,
        NULL);
    free(wroot);
    if (h == INVALID_HANDLE_VALUE) { *length = -2; return NULL; }
    BY_HANDLE_FILE_INFORMATION info;
    DWORD rtag = 0;
    int ok = GetFileInformationByHandle(h, &info) &&
             (info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0 &&
             !(wf_reparse_tag(h, &rtag) && wf_is_name_surrogate(rtag));
    CloseHandle(h);
    if (!ok) { *length = -2; return NULL; }

    upkeep_buf out = { NULL, 0, 0 };
    int rc = wf_manifest_record(&out, &info, 'd', root);
    if (rc == 0) {
        rc = wf_manifest_walk(root, info.dwVolumeSerialNumber, root, 0, &out, wake_fd, deadline);
    }
    if (rc != 0) {
        free(out.data);
        *length = rc;
        return NULL;
    }
    *length = (int)out.len;
    return out.data;
}

static int wf_compare_files(HANDLE h1, HANDLE h2, int wake_fd, int64_t deadline_ms) {
    unsigned char b1[65536];
    unsigned char b2[65536];
    for (;;) {
        if (upkeep_cancelled_or_expired(wake_fd, deadline_ms)) return -2;
        DWORD n1 = 0;
        if (!ReadFile(h1, b1, (DWORD)sizeof(b1), &n1, NULL)) return -1;
        DWORD got = 0;
        while (got < n1) {
            DWORD n2 = 0;
            if (!ReadFile(h2, b2 + got, n1 - got, &n2, NULL) || n2 == 0) return -1;
            got += n2;
        }
        if (n1 == 0) {
            unsigned char extra = 0;
            DWORD n2 = 0;
            if (!ReadFile(h2, &extra, 1, &n2, NULL)) return -1;
            return n2 == 0 ? 0 : -1;
        }
        if (memcmp(b1, b2, (size_t)n1) != 0) return -1;
    }
}

static int wf_compare_dir(const char *d1, DWORD vol1, const char *d2, DWORD vol2, int depth, int wake_fd, int64_t deadline_ms) {
    if (depth > 256) return -1;
    if (upkeep_cancelled_or_expired(wake_fd, deadline_ms)) return -2;
    char **n1 = NULL, **n2 = NULL;
    size_t c1 = 0, c2 = 0;
    int rc = wf_read_sorted_names(d1, &n1, &c1, wake_fd, deadline_ms);
    int rc2 = wf_read_sorted_names(d2, &n2, &c2, wake_fd, deadline_ms);
    if (rc == -4 || rc2 == -4) rc = -2;
    else if (rc != 0 || rc2 != 0 || c1 != c2) rc = -1;

    for (size_t i = 0; rc == 0 && i < c1; ++i) {
        if (upkeep_cancelled_or_expired(wake_fd, deadline_ms)) { rc = -2; break; }
        if (strcmp(n1[i], n2[i]) != 0) { rc = -1; break; }
        char *p1 = wf_join_path(d1, n1[i]);
        char *p2 = wf_join_path(d2, n2[i]);
        wchar_t *wp1 = p1 ? wf_utf8_to_wide(p1) : NULL;
        wchar_t *wp2 = p2 ? wf_utf8_to_wide(p2) : NULL;
        if (!wp1 || !wp2) { free(p1); free(p2); free(wp1); free(wp2); rc = -1; break; }

        HANDLE h1 = CreateFileW(wp1, FILE_READ_ATTRIBUTES, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                                NULL, OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT, NULL);
        HANDLE h2 = CreateFileW(wp2, FILE_READ_ATTRIBUTES, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                                NULL, OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT, NULL);
        if (h1 == INVALID_HANDLE_VALUE || h2 == INVALID_HANDLE_VALUE) {
            if (h1 != INVALID_HANDLE_VALUE) CloseHandle(h1);
            if (h2 != INVALID_HANDLE_VALUE) CloseHandle(h2);
            free(p1); free(p2); free(wp1); free(wp2);
            rc = -1;
            break;
        }
        BY_HANDLE_FILE_INFORMATION i1, i2;
        DWORD t1 = 0, t2 = 0;
        int ok1 = GetFileInformationByHandle(h1, &i1);
        int ok2 = GetFileInformationByHandle(h2, &i2);
        int rp1 = ok1 && wf_reparse_tag(h1, &t1) && wf_is_name_surrogate(t1);
        int rp2 = ok2 && wf_reparse_tag(h2, &t2) && wf_is_name_surrogate(t2);
        DWORD ft1 = GetFileType(h1), ft2 = GetFileType(h2);
        CloseHandle(h1);
        CloseHandle(h2);

        if (!ok1 || !ok2 || i1.dwVolumeSerialNumber != vol1 || i2.dwVolumeSerialNumber != vol2) {
            rc = -1;
        } else if (rp1 && rp2) {
            if (t1 != t2) {
                rc = -1;
            } else {
                int l1 = 0, l2 = 0;
                char *r1 = upkeep_real(p1, &l1);
                char *r2 = upkeep_real(p2, &l2);
                rc = (r1 && r2 && l1 == l2 && _stricmp(r1, r2) == 0) ? 0 : -1;
                free(r1);
                free(r2);
            }
        } else if (!rp1 && !rp2 &&
                   (i1.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0 &&
                   (i2.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0) {
            rc = wf_compare_dir(p1, vol1, p2, vol2, depth + 1, wake_fd, deadline_ms);
        } else if (!rp1 && !rp2 &&
                   (i1.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) == 0 &&
                   (i2.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) == 0 &&
                   ft1 == FILE_TYPE_DISK && ft2 == FILE_TYPE_DISK) {
            if (i1.nFileSizeHigh != i2.nFileSizeHigh || i1.nFileSizeLow != i2.nFileSizeLow) {
                rc = -1;
            } else {
                HANDLE f1 = CreateFileW(wp1, GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                                        NULL, OPEN_EXISTING, FILE_FLAG_OPEN_REPARSE_POINT, NULL);
                HANDLE f2 = CreateFileW(wp2, GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                                        NULL, OPEN_EXISTING, FILE_FLAG_OPEN_REPARSE_POINT, NULL);
                if (f1 == INVALID_HANDLE_VALUE || f2 == INVALID_HANDLE_VALUE) {
                    rc = -1;
                } else {
                    rc = wf_compare_files(f1, f2, wake_fd, deadline_ms);
                }
                if (f1 != INVALID_HANDLE_VALUE) CloseHandle(f1);
                if (f2 != INVALID_HANDLE_VALUE) CloseHandle(f2);
            }
        } else {
            rc = -1;
        }
        free(p1); free(p2); free(wp1); free(wp2);
    }

    for (size_t i = 0; i < c1; ++i) free(n1[i]);
    for (size_t i = 0; i < c2; ++i) free(n2[i]);
    free(n1);
    free(n2);
    return rc;
}

int upkeep_compare_trees(const char *src_root, const char *dst_root, int wake_fd, int timeout_ms) {
    int64_t deadline = upkeep_deadline_ms(timeout_ms);
    if (upkeep_cancelled_or_expired(wake_fd, deadline)) return -2;
    if (!src_root || !dst_root) return -1;
    wchar_t *w1 = wf_utf8_to_wide(src_root);
    wchar_t *w2 = wf_utf8_to_wide(dst_root);
    if (!w1 || !w2) { free(w1); free(w2); return -1; }
    HANDLE h1 = CreateFileW(w1, FILE_READ_ATTRIBUTES, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                            NULL, OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT, NULL);
    HANDLE h2 = CreateFileW(w2, FILE_READ_ATTRIBUTES, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                            NULL, OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT, NULL);
    free(w1);
    free(w2);
    if (h1 == INVALID_HANDLE_VALUE || h2 == INVALID_HANDLE_VALUE) {
        if (h1 != INVALID_HANDLE_VALUE) CloseHandle(h1);
        if (h2 != INVALID_HANDLE_VALUE) CloseHandle(h2);
        return -1;
    }
    BY_HANDLE_FILE_INFORMATION i1, i2;
    DWORD t1 = 0, t2 = 0;
    int ok = GetFileInformationByHandle(h1, &i1) && GetFileInformationByHandle(h2, &i2) &&
             (i1.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0 &&
             (i2.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0 &&
             !(wf_reparse_tag(h1, &t1) && wf_is_name_surrogate(t1)) &&
             !(wf_reparse_tag(h2, &t2) && wf_is_name_surrogate(t2));
    CloseHandle(h1);
    CloseHandle(h2);
    if (!ok) return -1;
    return wf_compare_dir(src_root, i1.dwVolumeSerialNumber, dst_root, i2.dwVolumeSerialNumber, 0, wake_fd, deadline);
}

// A second name for a file, failing where that name is taken (POSIX link): an archive published only once whole.
int upkeep_link(const char *from, const char *to) {
    wchar_t *wfrom = wf_utf8_to_wide(from), *wto = wf_utf8_to_wide(to);
    int rc = wfrom && wto && CreateHardLinkW(wto, wfrom, NULL) ? 0 : -1;
    free(wfrom);
    free(wto);
    return rc;
}

// Rename a file or directory, distinguishing transient lock errors (1: EPERM/EBUSY/EACCES)
// from permanent errors (-1: ENOENT/EXDEV/etc.) and success (0).
int upkeep_rename_status(const char *from, const char *to) {
    if (!from || !to) return -1;
    wchar_t *wfrom = wf_utf8_to_wide(from);
    wchar_t *wto = wf_utf8_to_wide(to);
    if (!wfrom || !wto) {
        free(wfrom);
        free(wto);
        return -1;
    }
    BOOL ok = MoveFileExW(wfrom, wto, MOVEFILE_REPLACE_EXISTING);
    DWORD err = ok ? 0 : GetLastError();
    free(wfrom);
    free(wto);
    if (ok) return 0;
    if (err == ERROR_ACCESS_DENIED || err == ERROR_SHARING_VIOLATION ||
        err == ERROR_LOCK_VIOLATION || err == ERROR_BUSY) {
        return 1;
    }
    return -1;
}

#else
#if defined(__linux__) && !defined(_GNU_SOURCE)
#define _GNU_SOURCE
#elif defined(__APPLE__) && !defined(_DARWIN_C_SOURCE)
#define _DARWIN_C_SOURCE
#elif !defined(_POSIX_C_SOURCE)
#define _POSIX_C_SOURCE 200809L
#endif
#include <dirent.h>
#include <errno.h>
#include <poll.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>
#ifdef __APPLE__
#include <sys/mount.h>
#endif

int upkeep_stat(const char *p, int64_t *dev, int64_t *mtime) {
    struct stat s;
    if (lstat(p,&s)) return (errno == ENOENT || errno == ENOTDIR) ? 0 : -1;
    *dev = s.st_dev;
#ifdef __APPLE__
    *mtime = (int64_t)s.st_mtimespec.tv_sec * 1000LL + (int64_t)(s.st_mtimespec.tv_nsec / 1000000L);
#else
    *mtime = s.st_mtim.tv_sec * (int64_t)1000 + s.st_mtim.tv_nsec/1000000;
#endif
    if (S_ISDIR(s.st_mode)) return 1;
    if (S_ISREG(s.st_mode)) return 2;
    return 3;
}
int64_t upkeep_file_size(const char *p) {
    struct stat s;
    if (lstat(p, &s) != 0 || !S_ISREG(s.st_mode)) return -1;
    return (int64_t)s.st_size;
}
char *upkeep_real(const char *path, int *length) {
    char *s = realpath(path,NULL);
    if (s) *length = (int)strlen(s);
    return s;
}

// Publish a completed file without overwriting another completed archive.
#include <fcntl.h>
int upkeep_sync(const char *path) {
    int fd = open(path, O_RDONLY | O_CLOEXEC | O_NOFOLLOW);
    if (fd < 0) return -1;
    int result = fsync(fd);
    close(fd);
    return result;
}
int upkeep_sync_fs(const char *dir) {
    if (!dir || !dir[0]) return -1;
#ifdef __linux__
    int fd = open(dir, O_RDONLY | O_CLOEXEC);
    if (fd < 0) return -1;
    int rc = syncfs(fd);
    close(fd);
    return rc == 0 ? 0 : -1;
#elif defined(__APPLE__)
    struct stat st;
    if (stat(dir, &st) != 0) return -1;
    sync();
    return 0;
#else
    (void)dir;
    return 0;
#endif
}
int upkeep_lock_marker(const char *path, const char *marker) {
    int fd = open(path, O_WRONLY | O_CREAT | O_EXCL | O_CLOEXEC, 0600);
    if (fd < 0) return errno == EEXIST ? 0 : -1;
    size_t n = strlen(marker);
    int ok = write(fd, marker, n) == (ssize_t)n && fsync(fd) == 0;
    close(fd);
    if (!ok) unlink(path);
    return ok ? 1 : -1;
}

#include "../../host_native/native/net.h"
#include <stdio.h>

// The Node task runner uses this same mkdir lock. Its reaper recognizes a
// dead holder from pid. Only release a lock that this call acquired.
int upkeep_pool_lock(const char *path) {
    if (mkdir(path,0700) != 0) return errno == EEXIST ? 0 : -1;
    int dir = open(path,O_DIRECTORY|O_NOFOLLOW|O_CLOEXEC);
    int fd = dir < 0 ? -1 : openat(dir,"pid",O_WRONLY|O_CREAT|O_EXCL|O_CLOEXEC,0600);
    char buf[32];
    int n = snprintf(buf,sizeof buf,"%ld",(long)getpid());
    int ok = fd >= 0 && write(fd,buf,n) == n;
    if (fd >= 0) close(fd);
    if (!ok && dir >= 0) unlinkat(dir,"pid",0);
    if (dir >= 0) close(dir);
    if (!ok) rmdir(path);
    return ok ? 1 : -1;
}

#include <sys/statvfs.h>
int upkeep_disk_space(const char *path, int64_t *free_out, int64_t *total_out) {
    struct statvfs st;
    if (statvfs(path, &st) != 0) return -1;
    uint64_t unit = st.f_frsize ? (uint64_t)st.f_frsize : (uint64_t)st.f_bsize;
    *free_out = (int64_t)((uint64_t)st.f_bavail * unit);
    *total_out = (int64_t)((uint64_t)st.f_blocks * unit);
    return 0;
}

int upkeep_is_macos(void) {
#ifdef __APPLE__
    return 1;
#else
    return 0;
#endif
}

int upkeep_copy_mode(const char *src, const char *dst) {
    struct stat st;
    if (lstat(src, &st) != 0) return -1;
    return chmod(dst, st.st_mode & 07777);
}

static int64_t upkeep_now_ms(void) {
    struct timespec ts;
    if (clock_gettime(CLOCK_MONOTONIC, &ts) != 0) return 0;
    return (int64_t)ts.tv_sec * 1000LL + (int64_t)(ts.tv_nsec / 1000000L);
}

static int64_t upkeep_deadline_ms(int timeout_ms) {
    if (timeout_ms <= 0) return 0;
    int64_t now = upkeep_now_ms();
    return now > 0 ? now + (int64_t)timeout_ms : 0;
}

static int upkeep_cancelled_or_expired(int wake_fd, int64_t deadline_ms) {
    if (deadline_ms > 0 && upkeep_now_ms() >= deadline_ms) {
        errno = ETIMEDOUT;
        return 1;
    }
    if (wake_fd >= 0) {
        struct pollfd pfd;
        pfd.fd = wake_fd;
        pfd.events = POLLIN;
        pfd.revents = 0;
        if (poll(&pfd, 1, 0) > 0) {
            errno = ECANCELED;
            return 1;
        }
    }
    return 0;
}

// macOS: inspect mounted filesystems via getfsstat(MNT_NOWAIT) with truncation retry.
// Returns 1 if any mount point is at or within path, 0 if clean, -1 on error.
// Linux: returns -2 so callers use /proc/self/mountinfo.
int upkeep_has_mount_within(const char *path) {
#ifdef __APPLE__
    if (!path || path[0] != '/') return -1;
    size_t plen = strlen(path);
    while (plen > 1 && path[plen - 1] == '/') plen--;
    int count = getfsstat(NULL, 0, MNT_NOWAIT);
    if (count < 0) return -1;
    if (count == 0) return 0;
    size_t cap = (size_t)count + 16;
    struct statfs *buf = NULL;
    int n = -1;
    for (int attempt = 0; attempt < 4; ++attempt) {
        free(buf);
        buf = (struct statfs *)malloc(cap * sizeof(struct statfs));
        if (!buf) return -1;
        n = getfsstat(buf, (int)(cap * sizeof(struct statfs)), MNT_NOWAIT);
        if (n < 0) {
            free(buf);
            return -1;
        }
        if ((size_t)n < cap) break;
        cap *= 2;
        if (attempt == 3) {
            free(buf);
            return -1;
        }
    }
    int found = 0;
    for (int i = 0; i < n; ++i) {
        const char *mnt = buf[i].f_mntonname;
        if (plen == 1) {
            if (mnt[0] == '/') {
                found = 1;
                break;
            }
        } else if (strncmp(mnt, path, plen) == 0 && (mnt[plen] == '\0' || mnt[plen] == '/')) {
            found = 1;
            break;
        }
    }
    free(buf);
    return found;
#else
    (void)path;
    return -2;
#endif
}

static int upkeep_rm_dir_fd(int dirfd, dev_t allowed_dev, int depth, int wake_fd, int64_t deadline_ms) {
    if (depth > 256) {
        close(dirfd);
        errno = ELOOP;
        return -1;
    }
    struct stat dst;
    mode_t orig_mode = 0;
    int did_chmod = 0;
    if (fstat(dirfd, &dst) == 0 && (dst.st_mode & 0700) != 0700) {
        orig_mode = dst.st_mode & 07777;
        if (fchmod(dirfd, orig_mode | 0700) == 0) did_chmod = 1;
    }
    DIR *d = fdopendir(dirfd);
    if (!d) {
        int saved = errno;
        if (did_chmod) (void)fchmod(dirfd, orig_mode);
        close(dirfd);
        errno = saved;
        return -1;
    }
    int err = 0;
    struct dirent *ent;
    for (;;) {
        errno = 0;
        ent = readdir(d);
        if (!ent) {
            if (err == 0 && errno != 0) err = -1;
            break;
        }
        if (upkeep_cancelled_or_expired(wake_fd, deadline_ms)) { err = -2; break; }
        const char *name = ent->d_name;
        if (name[0] == '.' && (name[1] == '\0' || (name[1] == '.' && name[2] == '\0'))) continue;
        struct stat cst;
        if (fstatat(dirfd, name, &cst, AT_SYMLINK_NOFOLLOW) != 0) {
            if (errno == ENOENT) continue;
            err = -1;
            continue;
        }
        if (S_ISDIR(cst.st_mode)) {
            if (cst.st_dev != allowed_dev) {
                err = -1;
                continue;
            }
            int sub = openat(dirfd, name, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
            if (sub < 0) {
                if (errno == ENOENT) continue;
                err = -1;
                continue;
            }
            struct stat sst;
            if (fstat(sub, &sst) != 0 || sst.st_dev != allowed_dev || sst.st_ino != cst.st_ino) {
                close(sub);
                err = -1;
                continue;
            }
            int sub_rc = upkeep_rm_dir_fd(sub, allowed_dev, depth + 1, wake_fd, deadline_ms);
            if (sub_rc == -2) {
                err = -2;
                break;
            }
            if (sub_rc != 0) {
                err = -1;
                continue;
            }
            struct stat post;
            if (fstatat(dirfd, name, &post, AT_SYMLINK_NOFOLLOW) == 0) {
                if (post.st_dev != allowed_dev || post.st_ino != cst.st_ino) {
                    err = -1;
                    continue;
                }
            } else if (errno == ENOENT) {
                continue;
            } else {
                err = -1;
                continue;
            }
            if (unlinkat(dirfd, name, AT_REMOVEDIR) != 0 && errno != ENOENT) {
                err = -1;
            }
        } else {
            if (unlinkat(dirfd, name, 0) != 0 && errno != ENOENT) {
                err = -1;
            }
        }
    }
    if (err != 0 && did_chmod) {
        int saved = errno;
        (void)fchmod(dirfd, orig_mode);
        errno = saved;
    }
    closedir(d);
    return err;
}

// Trusted-root step-by-step O_NOFOLLOW + (st_dev, st_ino) identity-pinned deletion.
// Returns 0 on success (including ENOENT), -2 on cancel/timeout, -1 on error.
int upkeep_rm_rf_one_fs_checked(const char *trusted_root, const char *path, int64_t require_dev, int wake_fd, int timeout_ms) {
    if (!trusted_root || trusted_root[0] != '/' || !path || path[0] != '/' || path[1] == '\0') { errno = EINVAL; return -1; }
    int64_t deadline = upkeep_deadline_ms(timeout_ms);
    if (upkeep_cancelled_or_expired(wake_fd, deadline)) return -2;

    size_t rlen = strlen(trusted_root), plen = strlen(path);
    while (rlen > 1 && trusted_root[rlen - 1] == '/') rlen--;
    while (plen > 1 && path[plen - 1] == '/') plen--;
    if (plen <= rlen) { errno = EINVAL; return -1; }
    size_t rel_off;
    if (rlen == 1) {
        rel_off = 1;
    } else {
        if (strncmp(path, trusted_root, rlen) != 0 || path[rlen] != '/') { errno = EINVAL; return -1; }
        rel_off = rlen + 1;
    }
    char *root_copy = (char *)malloc(rlen + 1);
    if (!root_copy) return -1;
    memcpy(root_copy, trusted_root, rlen);
    root_copy[rlen] = '\0';
    int cur_fd = open(root_copy, O_RDONLY | O_DIRECTORY | O_CLOEXEC);
    free(root_copy);
    if (cur_fd < 0) return errno == ENOENT ? 0 : -1;
    struct stat pst;
    if (fstat(cur_fd, &pst) != 0) { close(cur_fd); return -1; }
    dev_t allowed_dev = pst.st_dev;
    if (require_dev >= 0 && (int64_t)allowed_dev != require_dev) { close(cur_fd); errno = EXDEV; return -1; }

    // Walk every intermediate segment inside trusted_root with O_NOFOLLOW + st_dev/st_ino pin.
    size_t pos = rel_off;
    char *leaf = NULL;
    while (pos < plen) {
        if (upkeep_cancelled_or_expired(wake_fd, deadline)) { close(cur_fd); return -2; }
        size_t end = pos;
        while (end < plen && path[end] != '/') end++;
        size_t clen = end - pos;
        if (clen == 0 || (clen == 1 && path[pos] == '.') || (clen == 2 && path[pos] == '.' && path[pos + 1] == '.')) {
            close(cur_fd); errno = EINVAL; return -1;
        }
        char *comp = (char *)malloc(clen + 1);
        if (!comp) { close(cur_fd); return -1; }
        memcpy(comp, path + pos, clen);
        comp[clen] = '\0';
        if (end == plen) { leaf = comp; break; }
        struct stat cst;
        if (fstatat(cur_fd, comp, &cst, AT_SYMLINK_NOFOLLOW) != 0) {
            int e = errno; free(comp); close(cur_fd); return e == ENOENT ? 0 : -1;
        }
        if (!S_ISDIR(cst.st_mode) || cst.st_dev != allowed_dev) {
            free(comp); close(cur_fd); errno = EXDEV; return -1;
        }
        int next_fd = openat(cur_fd, comp, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
        free(comp);
        if (next_fd < 0) { int e = errno; close(cur_fd); return e == ENOENT ? 0 : -1; }
        struct stat nst;
        if (fstat(next_fd, &nst) != 0 || nst.st_dev != allowed_dev || nst.st_ino != cst.st_ino) {
            close(next_fd); close(cur_fd); errno = EXDEV; return -1;
        }
        close(cur_fd);
        cur_fd = next_fd;
        pos = end + 1;
    }
    if (!leaf) { close(cur_fd); errno = EINVAL; return -1; }

    struct stat tst;
    if (fstatat(cur_fd, leaf, &tst, AT_SYMLINK_NOFOLLOW) != 0) {
        int e = errno; close(cur_fd); free(leaf); return e == ENOENT ? 0 : -1;
    }
    if (!S_ISDIR(tst.st_mode)) {
        int rc = (unlinkat(cur_fd, leaf, 0) == 0 || errno == ENOENT) ? 0 : -1;
        close(cur_fd); free(leaf); return rc;
    }
    if (tst.st_dev != allowed_dev) { close(cur_fd); free(leaf); errno = EXDEV; return -1; }
    int fd = openat(cur_fd, leaf, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
    if (fd < 0) { int e = errno; close(cur_fd); free(leaf); return e == ENOENT ? 0 : -1; }
    struct stat fst;
    if (fstat(fd, &fst) != 0 || fst.st_dev != allowed_dev || fst.st_ino != tst.st_ino) {
        close(fd); close(cur_fd); free(leaf); errno = EXDEV; return -1;
    }
    int rm_rc = upkeep_rm_dir_fd(fd, allowed_dev, 0, wake_fd, deadline);
    if (rm_rc != 0) { close(cur_fd); free(leaf); return rm_rc; }
    struct stat post;
    if (fstatat(cur_fd, leaf, &post, AT_SYMLINK_NOFOLLOW) == 0) {
        if (post.st_dev != allowed_dev || post.st_ino != tst.st_ino) {
            close(cur_fd); free(leaf); errno = EXDEV; return -1;
        }
    } else if (errno == ENOENT) {
        close(cur_fd); free(leaf); return 0;
    } else {
        close(cur_fd); free(leaf); return -1;
    }
    int rc = (unlinkat(cur_fd, leaf, AT_REMOVEDIR) == 0 || errno == ENOENT) ? 0 : -1;
    close(cur_fd);
    free(leaf);
    return rc;
}

int upkeep_rm_rf_one_fs(const char *trusted_root, const char *path, int wake_fd, int timeout_ms) {
    return upkeep_rm_rf_one_fs_checked(trusted_root, path, -1, wake_fd, timeout_ms);
}

#define UPKEEP_MANIFEST_MAX_BYTES (8 * 1024 * 1024)

typedef struct {
    char *data;
    size_t len;
    size_t cap;
} upkeep_buf;

static int upkeep_buf_append(upkeep_buf *b, const char *s, size_t n) {
    if (n > UPKEEP_MANIFEST_MAX_BYTES || b->len > UPKEEP_MANIFEST_MAX_BYTES - n) {
        return -3;
    }
    if (b->len + n > b->cap) {
        size_t next = b->cap ? b->cap * 2 : 4096;
        while (next < b->len + n) next *= 2;
        if (next > UPKEEP_MANIFEST_MAX_BYTES) next = UPKEEP_MANIFEST_MAX_BYTES;
        char *p = (char *)realloc(b->data, next);
        if (!p) return -2;
        b->data = p;
        b->cap = next;
    }
    memcpy(b->data + b->len, s, n);
    b->len += n;
    return 0;
}

static int upkeep_cmp_str(const void *a, const void *b) {
    const char *sa = *(const char *const *)a;
    const char *sb = *(const char *const *)b;
    return strcmp(sa, sb);
}

static int upkeep_manifest_record(upkeep_buf *out, const struct stat *st, char kind, const char *path) {
#ifdef __APPLE__
    long long sec = (long long)st->st_mtimespec.tv_sec;
    long nsec = (long)st->st_mtimespec.tv_nsec;
#else
    long long sec = (long long)st->st_mtim.tv_sec;
    long nsec = (long)st->st_mtim.tv_nsec;
#endif
    char head[160];
    int hn = snprintf(
        head,
        sizeof head,
        "%lld:%llu:%lld:%lld.%09ld:%o:%c:",
        (long long)st->st_dev,
        (unsigned long long)st->st_ino,
        (long long)st->st_size,
        sec,
        nsec,
        (unsigned)(st->st_mode & 07777),
        kind);
    if (hn < 0 || (size_t)hn >= sizeof head) return -2;
    int rc = upkeep_buf_append(out, head, (size_t)hn);
    if (rc != 0) return rc;
    return upkeep_buf_append(out, path, strlen(path) + 1);
}

static int upkeep_read_sorted_names(int dirfd, char ***names_out, size_t *count_out, int wake_fd, int64_t deadline_ms) {
    DIR *d = fdopendir(dirfd);
    if (!d) { close(dirfd); return -2; }
    char **names = NULL;
    size_t count = 0, cap = 0, total_bytes = 0;
    int rc = 0;
    for (;;) {
        if (upkeep_cancelled_or_expired(wake_fd, deadline_ms)) { rc = -4; break; }
        errno = 0;
        struct dirent *ent = readdir(d);
        if (!ent) {
            if (errno != 0) rc = -2;
            break;
        }
        const char *name = ent->d_name;
        if (name[0] == '.' && (name[1] == '\0' || (name[1] == '.' && name[2] == '\0'))) continue;
        size_t nlen = strlen(name) + 1;
        if (nlen > UPKEEP_MANIFEST_MAX_BYTES || total_bytes > UPKEEP_MANIFEST_MAX_BYTES - nlen) { rc = -3; break; }
        total_bytes += nlen;
        if (count == cap) {
            size_t next = cap ? cap * 2 : 32;
            char **p = (char **)realloc(names, next * sizeof(char *));
            if (!p) { rc = -2; break; }
            names = p;
            cap = next;
        }
        names[count] = strdup(name);
        if (!names[count]) { rc = -2; break; }
        count++;
    }
    closedir(d);
    if (rc != 0) {
        for (size_t i = 0; i < count; ++i) free(names[i]);
        free(names);
        return rc;
    }
    if (count > 1) qsort(names, count, sizeof(char *), upkeep_cmp_str);
    *names_out = names;
    *count_out = count;
    return 0;
}

static int upkeep_manifest_walk(int dirfd, dev_t root_dev, const char *prefix, int depth, upkeep_buf *out, int wake_fd, int64_t deadline_ms) {
    if (depth > 256) {
        close(dirfd);
        return -2;
    }
    if (upkeep_cancelled_or_expired(wake_fd, deadline_ms)) {
        close(dirfd);
        return -4;
    }
    int list_fd = dup(dirfd);
    if (list_fd < 0) {
        close(dirfd);
        return -2;
    }
    char **names = NULL;
    size_t count = 0;
    int rc = upkeep_read_sorted_names(list_fd, &names, &count, wake_fd, deadline_ms);
    size_t plen = strlen(prefix);
    for (size_t i = 0; rc == 0 && i < count; ++i) {
        if (upkeep_cancelled_or_expired(wake_fd, deadline_ms)) {
            rc = -4;
            break;
        }
        const char *name = names[i];
        struct stat st;
        if (fstatat(dirfd, name, &st, AT_SYMLINK_NOFOLLOW) != 0) {
            rc = -2;
            break;
        }
        if (st.st_dev != root_dev) {
            rc = -1;
            break;
        }
        char kind = 0;
        if (S_ISDIR(st.st_mode)) kind = 'd';
        else if (S_ISREG(st.st_mode)) kind = 'f';
        else if (S_ISLNK(st.st_mode)) kind = 'l';
        else {
            rc = -1;
            break;
        }
        size_t nlen = strlen(name);
        char *child = (char *)malloc(plen + 1 + nlen + 1);
        if (!child) {
            rc = -2;
            break;
        }
        memcpy(child, prefix, plen);
        child[plen] = '/';
        memcpy(child + plen + 1, name, nlen + 1);
        rc = upkeep_manifest_record(out, &st, kind, child);
        if (rc == 0 && kind == 'd') {
            int sub = openat(dirfd, name, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
            if (sub < 0) {
                rc = -2;
            } else {
                struct stat sst;
                if (fstat(sub, &sst) != 0 || sst.st_dev != root_dev || sst.st_ino != st.st_ino) {
                    close(sub);
                    rc = -1;
                } else {
                    rc = upkeep_manifest_walk(sub, root_dev, child, depth + 1, out, wake_fd, deadline_ms);
                }
            }
        }
        free(child);
    }
    for (size_t i = 0; i < count; ++i) free(names[i]);
    free(names);
    close(dirfd);
    return rc;
}

char *upkeep_workspace_manifest(const char *root, int *length, int wake_fd, int timeout_ms) {
    int64_t deadline = upkeep_deadline_ms(timeout_ms);
    if (upkeep_cancelled_or_expired(wake_fd, deadline)) {
        *length = -4;
        return NULL;
    }
    struct stat st;
    if (!root || lstat(root, &st) != 0 || !S_ISDIR(st.st_mode)) {
        *length = -2;
        return NULL;
    }
    int fd = open(root, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
    if (fd < 0) {
        *length = -2;
        return NULL;
    }
    struct stat fst;
    if (fstat(fd, &fst) != 0 || fst.st_dev != st.st_dev || fst.st_ino != st.st_ino) {
        close(fd);
        *length = -1;
        return NULL;
    }
    upkeep_buf out = { NULL, 0, 0 };
    int rc = upkeep_manifest_record(&out, &fst, 'd', root);
    if (rc == 0) {
        rc = upkeep_manifest_walk(fd, fst.st_dev, root, 0, &out, wake_fd, deadline);
    } else {
        close(fd);
    }
    if (rc != 0) {
        free(out.data);
        *length = rc;
        return NULL;
    }
    *length = (int)out.len;
    return out.data;
}

static int upkeep_compare_files(int fd1, int fd2, int wake_fd, int64_t deadline_ms) {
    unsigned char b1[65536];
    unsigned char b2[65536];
    for (;;) {
        if (upkeep_cancelled_or_expired(wake_fd, deadline_ms)) return -2;
        ssize_t n1 = read(fd1, b1, sizeof b1);
        if (n1 < 0) {
            if (errno == EINTR) continue;
            return -1;
        }
        size_t want = (size_t)n1;
        size_t got = 0;
        while (got < want) {
            ssize_t n2 = read(fd2, b2 + got, want - got);
            if (n2 < 0) {
                if (errno == EINTR) continue;
                return -1;
            }
            if (n2 == 0) return -1;
            got += (size_t)n2;
        }
        if (want == 0) {
            unsigned char extra;
            ssize_t n2 = read(fd2, &extra, 1);
            return n2 == 0 ? 0 : -1;
        }
        if (memcmp(b1, b2, want) != 0) return -1;
    }
}

static int upkeep_compare_links(int dir1, int dir2, const char *name) {
    char t1[4096];
    char t2[4096];
    ssize_t n1 = readlinkat(dir1, name, t1, sizeof t1);
    ssize_t n2 = readlinkat(dir2, name, t2, sizeof t2);
    if (n1 < 0 || n2 < 0 || (size_t)n1 >= sizeof t1 || (size_t)n2 >= sizeof t2) return -1;
    if (n1 != n2) return -1;
    return memcmp(t1, t2, (size_t)n1) == 0 ? 0 : -1;
}

static int upkeep_compare_dir_fd(int fd1, dev_t dev1, int fd2, dev_t dev2, int depth, int wake_fd, int64_t deadline_ms) {
    if (depth > 256) {
        close(fd1);
        close(fd2);
        return -1;
    }
    if (upkeep_cancelled_or_expired(wake_fd, deadline_ms)) {
        close(fd1);
        close(fd2);
        return -2;
    }
    int l1 = dup(fd1);
    int l2 = dup(fd2);
    if (l1 < 0 || l2 < 0) {
        if (l1 >= 0) close(l1);
        if (l2 >= 0) close(l2);
        close(fd1);
        close(fd2);
        return -1;
    }
    char **n1 = NULL;
    char **n2 = NULL;
    size_t c1 = 0;
    size_t c2 = 0;
    int rc = upkeep_read_sorted_names(l1, &n1, &c1, wake_fd, deadline_ms);
    int rc2 = upkeep_read_sorted_names(l2, &n2, &c2, wake_fd, deadline_ms);
    if (rc == -4 || rc2 == -4) rc = -2;
    else if (rc == 0 && rc2 != 0) rc = -1;
    else if (rc != 0) rc = -1;
    if (rc == 0 && c1 != c2) rc = -1;
    for (size_t i = 0; rc == 0 && i < c1; ++i) {
        if (upkeep_cancelled_or_expired(wake_fd, deadline_ms)) {
            rc = -2;
            break;
        }
        if (strcmp(n1[i], n2[i]) != 0) {
            rc = -1;
            break;
        }
        const char *name = n1[i];
        struct stat s1;
        struct stat s2;
        if (fstatat(fd1, name, &s1, AT_SYMLINK_NOFOLLOW) != 0 ||
            fstatat(fd2, name, &s2, AT_SYMLINK_NOFOLLOW) != 0) {
            rc = -1;
            break;
        }
        if (s1.st_dev != dev1 || s2.st_dev != dev2) {
            rc = -1;
            break;
        }
        if (S_ISDIR(s1.st_mode) && S_ISDIR(s2.st_mode)) {
            int sub1 = openat(fd1, name, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
            int sub2 = openat(fd2, name, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
            if (sub1 < 0 || sub2 < 0) {
                if (sub1 >= 0) close(sub1);
                if (sub2 >= 0) close(sub2);
                rc = -1;
                break;
            }
            struct stat fs1;
            struct stat fs2;
            if (fstat(sub1, &fs1) != 0 || fs1.st_dev != dev1 || fs1.st_ino != s1.st_ino ||
                fstat(sub2, &fs2) != 0 || fs2.st_dev != dev2 || fs2.st_ino != s2.st_ino) {
                close(sub1);
                close(sub2);
                rc = -1;
                break;
            }
            rc = upkeep_compare_dir_fd(sub1, dev1, sub2, dev2, depth + 1, wake_fd, deadline_ms);
        } else if (S_ISREG(s1.st_mode) && S_ISREG(s2.st_mode)) {
            if (s1.st_size != s2.st_size) {
                rc = -1;
                break;
            }
            int f1 = openat(fd1, name, O_RDONLY | O_NOFOLLOW | O_CLOEXEC | O_NONBLOCK);
            int f2 = openat(fd2, name, O_RDONLY | O_NOFOLLOW | O_CLOEXEC | O_NONBLOCK);
            if (f1 < 0 || f2 < 0) {
                if (f1 >= 0) close(f1);
                if (f2 >= 0) close(f2);
                rc = -1;
                break;
            }
            struct stat ff1, ff2;
            if (fstat(f1, &ff1) != 0 || !S_ISREG(ff1.st_mode) || ff1.st_dev != dev1 || ff1.st_ino != s1.st_ino || ff1.st_size != s1.st_size ||
                fstat(f2, &ff2) != 0 || !S_ISREG(ff2.st_mode) || ff2.st_dev != dev2 || ff2.st_ino != s2.st_ino || ff2.st_size != s2.st_size) {
                close(f1);
                close(f2);
                rc = -1;
                break;
            }
            rc = upkeep_compare_files(f1, f2, wake_fd, deadline_ms);
            close(f1);
            close(f2);
        } else if (S_ISLNK(s1.st_mode) && S_ISLNK(s2.st_mode)) {
            rc = upkeep_compare_links(fd1, fd2, name);
        } else {
            rc = -1;
        }
    }
    for (size_t i = 0; i < c1; ++i) free(n1[i]);
    for (size_t i = 0; i < c2; ++i) free(n2[i]);
    free(n1);
    free(n2);
    close(fd1);
    close(fd2);
    return rc;
}

int upkeep_compare_trees(const char *src_root, const char *dst_root, int wake_fd, int timeout_ms) {
    int64_t deadline = upkeep_deadline_ms(timeout_ms);
    if (upkeep_cancelled_or_expired(wake_fd, deadline)) return -2;
    struct stat s1;
    struct stat s2;
    if (!src_root || !dst_root || lstat(src_root, &s1) != 0 || lstat(dst_root, &s2) != 0) return -1;
    if (!S_ISDIR(s1.st_mode) || !S_ISDIR(s2.st_mode)) return -1;
    int fd1 = open(src_root, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
    int fd2 = open(dst_root, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
    if (fd1 < 0 || fd2 < 0) {
        if (fd1 >= 0) close(fd1);
        if (fd2 >= 0) close(fd2);
        return -1;
    }
    struct stat fs1;
    struct stat fs2;
    if (fstat(fd1, &fs1) != 0 || fs1.st_dev != s1.st_dev || fs1.st_ino != s1.st_ino ||
        fstat(fd2, &fs2) != 0 || fs2.st_dev != s2.st_dev || fs2.st_ino != s2.st_ino) {
        close(fd1);
        close(fd2);
        return -1;
    }
    return upkeep_compare_dir_fd(fd1, fs1.st_dev, fd2, fs2.st_dev, 0, wake_fd, deadline);
}

int upkeep_link(const char *from, const char *to) { return link(from, to); }

int upkeep_rename_status(const char *from, const char *to) {
    if (!from || !to) return -1;
    if (rename(from, to) == 0) return 0;
    if (errno == EPERM || errno == EBUSY || errno == EACCES) return 1;
    return -1;
}

#endif

int upkeep_ascii_folded_contains(
    const unsigned char *hay,
    int64_t hay_len,
    const unsigned char *needle,
    int64_t needle_len
) {
    if (needle_len <= 0) return 1;
    if (!hay || !needle || hay_len < needle_len) return 0;
    for (int64_t i = 0; i < needle_len; i++) {
        if (needle[i] >= 'A' && needle[i] <= 'Z') return 0;
    }
    unsigned char a = needle[0];
    unsigned char A = (a >= 'a' && a <= 'z') ? (unsigned char)(a - 32) : a;
    const unsigned char *e = hay + hay_len;
    const unsigned char *x = (const unsigned char *)memchr(hay, a, (size_t)hay_len);
    const unsigned char *y = (A != a) ? (const unsigned char *)memchr(hay, A, (size_t)hay_len) : NULL;
    while (x || y) {
        const unsigned char *q;
        if (x && (!y || x < y)) {
            q = x;
            x = (q + 1 < e) ? (const unsigned char *)memchr(q + 1, a, (size_t)(e - q - 1)) : NULL;
        } else {
            q = y;
            y = (q + 1 < e) ? (const unsigned char *)memchr(q + 1, A, (size_t)(e - q - 1)) : NULL;
        }
        if (e - q < needle_len) return 0;
        int64_t i = 1;
        while (i < needle_len) {
            unsigned char c = q[i];
            if (c >= 'A' && c <= 'Z') c = (unsigned char)(c + 32);
            if (c != needle[i]) break;
            i++;
        }
        if (i == needle_len) return 1;
    }
    return 0;
}
