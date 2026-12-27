#pragma once
#include <cstdlib>
#include <cstring>
#include <stdexcept>
#include <string>

namespace pw::direct {

struct FaultInjected : std::runtime_error {
    std::string fault;
    FaultInjected(std::string name, const std::string &msg)
        : std::runtime_error("FAULT_INJECTED[" + name + "]: " + msg), fault(std::move(name)) {}
};

inline bool fault_enabled(const char *env_name) {
    const char *v = std::getenv(env_name);
    return v && v[0] != '\0' && std::strcmp(v, "0") != 0;
}

inline void check_fault(const char *env_name, const char *detail) {
    if (fault_enabled(env_name))
        throw FaultInjected(env_name, detail);
}

// Scoped guard indicating we are inside the independent audit / verification path
// rather than the production direct-edit writer path.
struct IndependentAuditScope {
    inline static thread_local int depth = 0;
    IndependentAuditScope() { ++depth; }
    ~IndependentAuditScope() { --depth; }
    static bool active() { return depth > 0; }
};

} // namespace pw::direct
