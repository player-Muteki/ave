#include "direct/faults.hpp"
#include "outline.hpp"
#include <algorithm>
#include <deque>
#include <functional>
#include <future>
#include <iostream>
#include <stdexcept>
#include <thread>

namespace pw {
using namespace std;
Result convert(const Image &im, const Options &opt) {
    if (!pw::direct::IndependentAuditScope::active())
        pw::direct::check_fault("PW_FAULT_DISABLE_PNG_REENCODER",
                                "PNG-to-SVG convert blocked during direct edit");
    if (im.w <= 0 || im.h <= 0 || im.w > 32767 || im.h > 32767 ||
        size_t(im.w) * im.h != im.pixels.size() || im.pixels.size() > 16777216)
        throw invalid_argument("invalid image size");
    const int bound = opt.mode == Mode::trace      ? 255
                      : opt.mode == Mode::gradient ? opt.tolerance
                                                   : 0;
    struct Candidate {
        string name;
        function<string()> build;
    };
    vector<Candidate> candidates;
    const bool single = opt.mode == Mode::single_cover;
    if (opt.mode == Mode::trace) {
        candidates.push_back({"trace", [&] { return layered(im, opt); }});
    } else {
        if (opt.mode == Mode::gradient ||
            (!single && !opt.fast && opt.order == Order::color &&
             all_of(im.pixels.begin(), im.pixels.end(), [](Color c) { return (c >> 24) == 255; })))
            candidates.push_back({"gradient", [&] { return layered(im, opt); }});
        auto add = [&](const char *name, Layout layout) {
            candidates.push_back({name, [&im, layout, order = opt.order] { return paths(im, layout, order); }});
        };
        add("rows", Layout::rows);
        if (!opt.fast) {
            if (!single && opt.order == Order::color)
                candidates.push_back({"contours", [&] { return flat(im, 256); }});
            add("columns", Layout::columns);
            add("mixed", Layout::mixed);
            add("spatial", Layout::spatial);
            add("adaptive", Layout::adaptive);
        }
        add("rectangles", Layout::rectangles);
        add("hybrid", Layout::hybrid);
    }
    unsigned workers = opt.jobs ? opt.jobs : clamp(thread::hardware_concurrency(), 1u, 4u);
    if (!opt.compressed || opt.fast)
        workers = 1;
    // Only retain the smallest document. In the exceptional case that it
    // fails raster verification, rebuild the remaining choices without it.
    string reason = "no candidate met the render error bound";
    while (!candidates.empty()) {
        Result best;
        struct Pending {
            size_t bytes;
            string name;
            future<string> data;
        };
        deque<Pending> pending;
        size_t queued = 0;
        auto collect = [&] {
            auto job = std::move(pending.front());
            pending.pop_front();
            queued -= job.bytes;
            auto data = job.data.get();
            if (opt.verbose)
                cerr << job.name << " bytes=" << data.size() << '\n';
            if (best.data.empty() || data.size() < best.data.size())
                best = {std::move(data), job.name, {}, job.bytes};
        };
        for (auto &candidate : candidates) {
            string body;
            try {
                body = candidate.build();
            } catch (const runtime_error &e) {
                reason = e.what();
                if (opt.verbose)
                    cerr << candidate.name << " rejected: " << reason << '\n';
                continue;
            }
            if ((candidate.name == "gradient" || candidate.name == "contours") && body.empty())
                continue;
            string svg = header(im);
            svg.reserve(svg.size() + body.size() + 6);
            svg += body;
            svg += "</svg>";
            size_t bytes = svg.size();
            if (single && bytes > (256u << 20)) {
                reason = "OUTPUT_LIMIT";
                continue;
            }
            // Bound in-flight SVG source bytes independently of CPU count.
            while (!pending.empty() &&
                   (pending.size() >= workers || queued + bytes > 128u * 1024 * 1024))
                collect();
            auto policy =
                workers > 1 && bytes >= 65536 ? launch::async | launch::deferred : launch::deferred;
            queued += bytes;
            pending.push_back(
                {bytes, candidate.name,
                 async(policy, [doc = std::move(svg), compress = opt.compressed]() mutable {
                     if (!compress)
                         return std::move(doc);
                     auto result = gzip(doc);
                     result.shrink_to_fit();
                     return result;
                 })});
            if (workers == 1)
                collect();
            if (opt.fast)
                break;
        }
        while (!pending.empty())
            collect();
        if (best.data.empty())
            break;
        try {
            auto pixels = render(best.data, im.w, im.h);
            if (!equal(pixels.begin(), pixels.end(), im.pixels.begin(),
                       [](Color a, Color b) { return (a >> 24) == (b >> 24); }))
                throw runtime_error("opacity changed during rendering");
            best.error = compare(im, pixels);
            if (opt.verbose)
                cerr << "verify " << best.method << " max_error=" << best.error.maximum
                     << " changed=" << best.error.changed << '\n';
            if (best.error.maximum <= bound)
                return best;
            reason = "render error exceeded tolerance";
        } catch (const runtime_error &e) {
            reason = e.what();
        }
        if (opt.verbose)
            cerr << best.method << " rejected: " << reason << '\n';
        erase_if(candidates, [&](const Candidate &c) { return c.name == best.method; });
    }
    throw runtime_error(reason + "; output withheld");
}
} // namespace pw
