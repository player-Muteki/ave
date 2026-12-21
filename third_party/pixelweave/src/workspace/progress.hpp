#pragma once
#include <cstddef>
#include <stdexcept>
#include <string_view>

namespace pw::workspace {
struct Cancelled : std::runtime_error {
    Cancelled() : std::runtime_error("cancelled before publication") {}
};
// Only the coordinator commits artifacts. Algorithm workers may yield to it
// between deterministic batches without using timing to choose a candidate.
struct Progress {
    virtual ~Progress() = default;
    virtual void report(std::string_view stage, size_t completed, size_t total) = 0;
    virtual void commit() = 0;
};
inline thread_local Progress *active_job = nullptr;
inline void progress(std::string_view stage, size_t completed = 0, size_t total = 0) {
    if (active_job)
        active_job->report(stage, completed, total);
}
inline void commit_point() {
    if (active_job)
        active_job->commit();
}
} // namespace pw::workspace
