#include <node_api.h>
#include <stddef.h>
#include <string.h>

/*
 * Read-only probe for Codex's thread writer locks.
 *
 * probe(locksDir, threadId) -> 'held' | 'free' | 'absent' | 'unknown'
 *
 * Never creates, writes or deletes a file. The coordination lock must be
 * obtainable non-blocking before the thread lock means anything; a held
 * coordination lock or any I/O/POSIX error is reported as 'unknown'.
 */

static napi_value make_string(napi_env env, const char *text) {
  napi_value value;
  napi_create_string_utf8(env, text, NAPI_AUTO_LENGTH, &value);
  return value;
}

#ifdef _WIN32

static napi_value probe(napi_env env, napi_callback_info info) {
  (void)info;
  return make_string(env, "unknown");
}

#else

#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <sys/file.h>
#include <unistd.h>

#ifndef PATH_MAX
#define PATH_MAX 4096
#endif

static int is_valid_thread_id(const char *text, size_t length) {
  if (length == 0 || length > 96) return 0;
  for (size_t i = 0; i < length; i += 1) {
    char c = text[i];
    int ok = (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') || c == '-';
    if (!ok) return 0;
  }
  return 1;
}

static int is_absolute_path(const char *text, size_t length) {
  if (length == 0 || length >= PATH_MAX) return 0;
  if (text[0] == '/') return 1;
  /* Windows-style absolute paths are never valid on POSIX here. */
  return 0;
}

static napi_value probe(napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value args[2];
  if (napi_get_cb_info(env, info, &argc, args, NULL, NULL) != napi_ok || argc < 2) {
    return make_string(env, "unknown");
  }
  char dir[PATH_MAX];
  char thread_id[128];
  size_t dir_len = 0;
  size_t id_len = 0;
  /* Measure first so an overlong path/id is rejected instead of truncated. */
  if (napi_get_value_string_utf8(env, args[0], NULL, 0, &dir_len) != napi_ok ||
      napi_get_value_string_utf8(env, args[1], NULL, 0, &id_len) != napi_ok) {
    return make_string(env, "unknown");
  }
  if (dir_len == 0 || dir_len >= sizeof(dir) || id_len == 0 || id_len >= sizeof(thread_id)) {
    return make_string(env, "unknown");
  }
  size_t dir_copied = 0;
  size_t id_copied = 0;
  if (napi_get_value_string_utf8(env, args[0], dir, sizeof(dir), &dir_copied) != napi_ok ||
      napi_get_value_string_utf8(env, args[1], thread_id, sizeof(thread_id), &id_copied) != napi_ok ||
      dir_copied != dir_len || id_copied != id_len) {
    return make_string(env, "unknown");
  }
  if (!is_absolute_path(dir, dir_len) || !is_valid_thread_id(thread_id, id_len)) {
    return make_string(env, "unknown");
  }

  char coord_path[PATH_MAX];
  size_t coord_need = dir_len + sizeof("/.coordination.lock");
  if (coord_need > sizeof(coord_path)) return make_string(env, "unknown");
  memcpy(coord_path, dir, dir_len);
  memcpy(coord_path + dir_len, "/.coordination.lock", sizeof("/.coordination.lock"));

  int coord_fd = open(coord_path, O_RDONLY | O_CLOEXEC);
  if (coord_fd < 0) return make_string(env, "unknown");
  if (flock(coord_fd, LOCK_EX | LOCK_NB) != 0) {
    close(coord_fd);
    return make_string(env, "unknown");
  }

  char lock_path[PATH_MAX];
  size_t lock_need = dir_len + 1 + id_len + sizeof(".lock");
  if (lock_need > sizeof(lock_path)) {
    flock(coord_fd, LOCK_UN);
    close(coord_fd);
    return make_string(env, "unknown");
  }
  memcpy(lock_path, dir, dir_len);
  lock_path[dir_len] = '/';
  memcpy(lock_path + dir_len + 1, thread_id, id_len);
  memcpy(lock_path + dir_len + 1 + id_len, ".lock", sizeof(".lock"));

  const char *result = "unknown";
  int lock_fd = open(lock_path, O_RDONLY | O_CLOEXEC);
  if (lock_fd < 0) {
    if (errno == ENOENT) result = "absent";
  } else {
    int locked = flock(lock_fd, LOCK_EX | LOCK_NB);
    if (locked == 0) {
      flock(lock_fd, LOCK_UN);
      result = "free";
    } else if (errno == EWOULDBLOCK || errno == EAGAIN) {
      result = "held";
    }
    close(lock_fd);
  }
  flock(coord_fd, LOCK_UN);
  close(coord_fd);

  napi_value out;
  napi_create_string_utf8(env, result, NAPI_AUTO_LENGTH, &out);
  return out;
}

#endif

static napi_value init(napi_env env, napi_value exports) {
  napi_value fn;
  napi_create_function(env, "probe", NAPI_AUTO_LENGTH, probe, NULL, &fn);
  napi_set_named_property(env, exports, "probe", fn);
  return exports;
}

NAPI_MODULE(NODE_GYP_MODULE_NAME, init)
