#pragma once
#include "job.hpp"
#include <list>
#include <map>
#include <utility>

namespace pw::studio {
// The transport runs one job at a time. Only immutable Raster instances
// escape this LRU to render workers. Eviction never invalidates a live job.
class FrameCache {
  public:
    using Key = std::pair<std::string, std::string>; // SHA-256 and decoder role
    static constexpr size_t default_limit = 192u << 20;
    static constexpr size_t max_entries = 1024;
    struct Counters {
        uint64_t hits = 0, misses = 0, evictions = 0, bypassed = 0;
    };
    explicit FrameCache(size_t budget = default_limit) : limit_(budget) {}
    FrameCache(const FrameCache &) = delete;
    FrameCache &operator=(const FrameCache &) = delete;
    Asset find(const Key &);
    void put(const Key &, const Asset &);
    void clear();
    size_t size() const { return order.size(); }
    size_t bytes() const { return used; }
    size_t limit() const { return limit_; }
    const Counters &counts() const { return counters; }

  private:
    struct Entry {
        Key key;
        Asset frame;
        size_t cost;
    };
    const size_t limit_;
    size_t used = 0;
    Counters counters;
    std::list<Entry> order;
    std::map<Key, std::list<Entry>::iterator> index;
};
} // namespace pw::studio
