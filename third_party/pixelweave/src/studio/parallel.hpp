#pragma once
#include <algorithm>
#include <atomic>
#include <exception>
#include <mutex>
#include <thread>
#include <vector>
namespace pw::studio {
template <class F> void parallel_for(int count, unsigned jobs, F fn) {
    using namespace std;
    if (jobs < 2 || count < 4) {
        for (int i = 0; i < count; ++i)
            fn(i);
        return;
    }
    atomic<int> next{};
    mutex m;
    exception_ptr error;
    vector<jthread> workers;
    for (unsigned i = 0; i < min(jobs, unsigned(count)); ++i)
        workers.emplace_back([&] {
            try {
                for (;;) {
                    int n = next++;
                    if (n >= count)
                        return;
                    fn(n);
                }
            } catch (...) {
                lock_guard guard(m);
                error = current_exception();
                next = count;
            }
        });
    workers.clear();
    if (error)
        rethrow_exception(error);
}
} // namespace pw::studio
