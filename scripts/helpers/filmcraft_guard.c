// Only the daemon publishes work. A native window can save to a disposable
// checkout. CLI jobs also get read-only access to the declared inputs.
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <linux/landlock.h>
#include <signal.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <sys/prctl.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <unistd.h>

#define READ (LANDLOCK_ACCESS_FS_READ_FILE | LANDLOCK_ACCESS_FS_READ_DIR)
#define WRITE (LANDLOCK_ACCESS_FS_WRITE_FILE | LANDLOCK_ACCESS_FS_REMOVE_DIR | \
               LANDLOCK_ACCESS_FS_REMOVE_FILE | LANDLOCK_ACCESS_FS_MAKE_DIR | \
               LANDLOCK_ACCESS_FS_MAKE_REG | LANDLOCK_ACCESS_FS_TRUNCATE | \
               LANDLOCK_ACCESS_FS_REFER | LANDLOCK_ACCESS_FS_MAKE_SYM)
#define SYSTEM (READ | LANDLOCK_ACCESS_FS_EXECUTE)

static int allow(int rules, const char *path, uint64_t flags) {
    if (!path || !*path) return 0;
    int fd = open(path, O_PATH | O_CLOEXEC);
    if (fd == -1) return errno == ENOENT ? 0 : -1;
    struct stat info;
    if (fstat(fd, &info)) { close(fd); return -1; }
    if (!S_ISDIR(info.st_mode)) flags &= ~LANDLOCK_ACCESS_FS_READ_DIR;
    struct landlock_path_beneath_attr attr = { .allowed_access = flags, .parent_fd = fd };
    int error = (int)syscall(SYS_landlock_add_rule, rules, LANDLOCK_RULE_PATH_BENEATH, &attr, 0);
    close(fd);
    return error;
}

int main(int argc, char **argv) {
    const int cli = argc > 1 && strcmp(argv[1], "--cli") == 0;
    if (cli) { argc--; argv++; }
    if (argc < 4 || argv[1][0] != '/' || argv[2][0] != '/') return 64;
    int program = 3;
    if (cli) {
        while (program < argc && strcmp(argv[program], "--")) {
            if (argv[program][0] != '/') return 64;
            program++;
        }
        program++;
    }
    if (program >= argc || argv[program][0] != '/') return 64;
    if (prctl(PR_SET_PDEATHSIG, SIGTERM) || getppid() == 1) return 65;
    int abi = (int)syscall(SYS_landlock_create_ruleset, NULL, 0, LANDLOCK_CREATE_RULESET_VERSION);
    if (abi < 3 || prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0)) return 66;
    struct landlock_ruleset_attr attrs = { .handled_access_fs = SYSTEM | WRITE };
#ifdef LANDLOCK_ACCESS_NET_CONNECT_TCP
    if (abi >= 4) attrs.handled_access_net = LANDLOCK_ACCESS_NET_CONNECT_TCP;
#endif
    int rules = (int)syscall(SYS_landlock_create_ruleset, &attrs, sizeof(attrs), 0);
    if (rules < 0) return 67;
    const char *desktop[] = {"/usr", "/lib", "/lib64", "/etc", "/dev", "/proc", "/sys", "/run/udev", NULL};
    const char *batch[] = {"/usr/lib", "/usr/lib64", "/usr/share", "/etc/fonts", "/etc/ld.so.cache",
                           "/etc/localtime", "/etc/vulkan", "/etc/OpenCL", "/proc/cpuinfo", "/proc/meminfo",
                           "/proc/self/status", "/sys/devices", "/sys/class/drm", "/dev/urandom", NULL};
    const char **ro = cli ? batch : desktop;
    const char *devices[] = {"/dev/null", "/dev/dri", "/dev/snd", "/dev/nvidiactl", "/dev/nvidia0",
                             "/dev/nvidia-uvm", "/dev/nvidia-modeset", NULL};
    for (int i = 0; ro[i]; i++) if (allow(rules, ro[i], READ)) return 68;
    for (int i = 0; devices[i]; i++) if (allow(rules, devices[i], READ | LANDLOCK_ACCESS_FS_WRITE_FILE)) return 69;
    if (cli) for (int i = 3; i < program - 1; i++) if (allow(rules, argv[i], READ)) return 68;
    if (allow(rules, "/lib", SYSTEM) || allow(rules, "/lib64", SYSTEM) ||
        allow(rules, argv[1], READ | WRITE) || allow(rules, argv[2], SYSTEM) ||
        (!cli && allow(rules, getenv("XAUTHORITY"), LANDLOCK_ACCESS_FS_READ_FILE)) ||
        syscall(SYS_landlock_restrict_self, rules, 0)) return 70;
    close(rules);
    execv(argv[program], &argv[program]);
    return 71;
}
