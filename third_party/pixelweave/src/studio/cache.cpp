#include "cache.hpp"

namespace pw::studio {
Asset FrameCache::find(const Key &key) {
    auto found = index.find(key);
    if (found == index.end()) {
        ++counters.misses;
        return {};
    }
    ++counters.hits;
    order.splice(order.begin(), order, found->second);
    return found->second->frame;
}

void FrameCache::put(const Key &key, const Asset &image) {
    const size_t cost = image->data.capacity() * sizeof(Sample);
    if (cost > limit_) {
        ++counters.bypassed;
        return;
    }
    if (auto found = index.find(key); found != index.end()) {
        order.splice(order.begin(), order, found->second);
        return;
    }
    while (used > limit_ - cost || order.size() >= max_entries) {
        const auto &victim = order.back();
        used -= victim.cost;
        index.erase(victim.key);
        order.pop_back();
        ++counters.evictions;
    }
    order.push_front({key, image, cost});
    try {
        index.emplace(key, order.begin());
    } catch (...) {
        order.pop_front();
        throw;
    }
    used += cost;
}

void FrameCache::clear() {
    index.clear();
    order.clear();
    counters = {};
    used = 0;
}
} // namespace pw::studio
