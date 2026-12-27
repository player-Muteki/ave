#include "camera_match.hpp"
#include <algorithm>
#include <cmath>
#include <limits>
#include <unordered_map>

namespace pw::direct::camera {
using namespace std;
using studio::Pixel;
using studio::Raster;
using studio::Sample;

namespace {

inline Sample quantize_for_raster(Pixel p, const Raster &ref, uint16_t orig_alpha,
                                  bool keep_alpha) {
    Sample s = studio::encode(p, ref.linear);
    if (ref.depth == 8) {
        for (int k = 0; k < 4; ++k)
            s[k] = uint16_t(((unsigned(s[k]) + 128u) / 257u) * 257u);
    }
    if (keep_alpha)
        s[3] = orig_alpha;
    return s;
}

inline uint32_t hash2d(int x, int y, uint32_t seed) {
    uint32_t h = uint32_t(x) * 374761393u + uint32_t(y) * 668265263u + seed * 1442695041u;
    h = (h ^ (h >> 13)) * 1274126177u;
    return h ^ (h >> 16);
}

} // namespace

namespace {

// Shared estimator over an explicit scan box. `write_mask` may be empty when the caller wants the
// whole box sampled.
void estimate_in(const Raster &base, studio::Rect box, const vector<uint8_t> &write_mask,
                 const vector<uint8_t> &blocked_read, SceneStats &out, bool keep_light) {
    int w = base.w, h = base.h;
    int rx0 = max(1, box.x - 48), ry0 = max(1, box.y - 48);
    int rx1 = min(w - 2, box.x + box.w - 1 + 48), ry1 = min(h - 2, box.y + box.h - 1 + 48);

    double gx_sum = 0.0, gy_sum = 0.0, w_sum = 0.0;
    double lap_sum = 0.0, grad_sum = 0.0;
    size_t count = 0;
    vector<double> residuals;
    residuals.reserve(4096);

    auto allowed = [&](int x, int y) {
        size_t i = size_t(y) * size_t(w) + size_t(x);
        return (write_mask.empty() || !write_mask[i]) &&
               (blocked_read.empty() || !blocked_read[i]) && base.data[i][3] == 65535;
    };

    for (int y = ry0; y <= ry1; y += 2) {
        for (int x = rx0; x <= rx1; x += 2) {
            if (!allowed(x, y) || !allowed(x - 1, y) || !allowed(x + 1, y) || !allowed(x, y - 1) ||
                !allowed(x, y + 1))
                continue;
            double lc = studio::luminance(base.pixel(x, y));
            double ll = studio::luminance(base.pixel(x - 1, y));
            double lr = studio::luminance(base.pixel(x + 1, y));
            double lu = studio::luminance(base.pixel(x, y - 1));
            double ld = studio::luminance(base.pixel(x, y + 1));
            double gx = 0.5 * (lr - ll);
            double gy = 0.5 * (ld - lu);
            double gmag = hypot(gx, gy);
            double lap = fabs(ll + lr + lu + ld - 4.0 * lc);
            // Specular / bright-side weighting helps infer key light vector.
            double weight = lc * lc + 0.05;
            gx_sum += gx * weight;
            gy_sum += gy * weight;
            w_sum += weight;
            grad_sum += gmag;
            lap_sum += lap;
            if (gmag < 0.04)
                residuals.push_back(lap * 0.25);
            ++count;
        }
    }

    if (!keep_light && w_sum > 1e-6) {
        double lx = clamp(gx_sum / w_sum * 8.0, -0.65, 0.65);
        double ly = clamp(gy_sum / w_sum * 8.0 - 0.35, -0.75, 0.35);
        double lz = sqrt(max(0.25, 1.0 - lx * lx - ly * ly));
        double norm = sqrt(lx * lx + ly * ly + lz * lz);
        out.light_dir = {float(lx / norm), float(ly / norm), float(lz / norm)};
    }

    if (count >= 16) {
        double mean_grad = grad_sum / double(count);
        double mean_lap = lap_sum / double(count);
        // Estimate optical blur sigma from sharpness ratio (high ratio => crisp lens, low => soft).
        double sharpness = mean_lap / max(1e-4, mean_grad + 0.01);
        out.psf_sigma = clamp(1.15 - 0.55 * sharpness, 0.25, 1.45);
    } else {
        out.psf_sigma = 0.55;
    }

    if (residuals.size() >= 16) {
        nth_element(residuals.begin(), residuals.begin() + residuals.size() / 2, residuals.end());
        out.noise_sigma = clamp(residuals[residuals.size() / 2] * 1.4826, 0.001, 0.025);
    } else {
        out.noise_sigma = 0.004;
    }
}

} // namespace

// Estimate scene light direction, optical PSF sigma, and sensor noise from permitted surrounding
// pixels (strictly outside write_mask and blocked_read).
void estimate_scene_stats(const Raster &base, const vector<uint8_t> &write_mask,
                          const vector<uint8_t> &blocked_read, SceneStats &out,
                          bool keep_light) {
    const int w = base.w, h = base.h;
    int min_x = w, min_y = h, max_x = -1, max_y = -1;
    for (int y = 0; y < h; ++y)
        for (int x = 0; x < w; ++x)
            if (write_mask[size_t(y) * size_t(w) + size_t(x)]) {
                min_x = min(min_x, x);
                min_y = min(min_y, y);
                max_x = max(max_x, x);
                max_y = max(max_y, y);
            }
    if (max_x < min_x) {
        out.psf_sigma = 0.6;
        out.noise_sigma = 0.008;
        return;
    }
    estimate_in(base, {min_x, min_y, max_x - min_x + 1, max_y - min_y + 1}, write_mask, blocked_read,
                out, keep_light);
}

void estimate_region_stats(const Raster &base, studio::Rect region,
                           const vector<uint8_t> &blocked_read, SceneStats &out) {
    studio::Rect clip = region.intersect(base.bounds());
    if (clip.w <= 0 || clip.h <= 0)
        return;
    estimate_in(base, clip, {}, blocked_read, out, false);
}

void apply_psf_grain(Raster &target, const Raster &base, const vector<uint8_t> &write_mask,
                     const vector<uint8_t> &protect_mask, const vector<uint8_t> &blocked_read,
                     const vector<float> &coverage, studio::Rect region, double psf_sigma,
                     double noise_sigma, uint32_t seed, bool keep_alpha) {
    const int w = target.w, h = target.h;
    const int x0 = max(0, region.x), y0 = max(0, region.y);
    const int x1 = min(w - 1, region.x + region.w - 1);
    const int y1 = min(h - 1, region.y + region.h - 1);
    if (x1 < x0 || y1 < y0)
        return;

    const int rw = x1 - x0 + 1;
    const int rh = y1 - y0 + 1;
    const bool local_cov =
        region.w > 0 && region.h > 0 && coverage.size() == size_t(region.w) * size_t(region.h);
    vector<Sample> roi_out(size_t(rw) * size_t(rh));
    vector<uint8_t> roi_written(size_t(rw) * size_t(rh), 0);

    double sigma = clamp(psf_sigma, 0.25, 1.35);
    int rad = sigma > 0.7 ? 2 : 1;
    vector<float> kern(size_t(2 * rad + 1));
    float ksum = 0.0f;
    for (int k = -rad; k <= rad; ++k) {
        kern[size_t(k + rad)] = expf(-float(k * k) / float(2.0 * sigma * sigma));
        ksum += kern[size_t(k + rad)];
    }
    for (float &v : kern)
        v /= ksum;

    // Apply matched optical blur + subtle matched film grain strictly on surface pixels in W.
    for (int y = y0; y <= y1; ++y) {
        for (int x = x0; x <= x1; ++x) {
            size_t idx = size_t(y) * size_t(w) + size_t(x);
            float cov = local_cov ? coverage[size_t(y - region.y) * size_t(region.w) +
                                             size_t(x - region.x)]
                                  : coverage[idx];
            if (!write_mask[idx] || cov <= 0.01f)
                continue;
            if (!protect_mask.empty() && protect_mask[idx])
                continue;
            Pixel acc{0, 0, 0, 0};
            float wtot = 0.0f;
            for (int dy = -rad; dy <= rad; ++dy) {
                int ny = y + dy;
                if (ny < 0 || ny >= h)
                    continue;
                for (int dx = -rad; dx <= rad; ++dx) {
                    int nx = x + dx;
                    if (nx < 0 || nx >= w)
                        continue;
                    size_t nidx = size_t(ny) * size_t(w) + size_t(nx);
                    if (!blocked_read.empty() && blocked_read[nidx])
                        continue;
                    float wt = kern[size_t(dy + rad)] * kern[size_t(dx + rad)];
                    Pixel np = target.pixel(nx, ny);
                    acc.r += np.r * wt;
                    acc.g += np.g * wt;
                    acc.b += np.b * wt;
                    wtot += wt;
                }
            }
            if (wtot > 1e-6f) {
                acc.r /= wtot;
                acc.g /= wtot;
                acc.b /= wtot;
                acc.a = target.pixel(x, y).a;
                // Matched zero-mean deterministic sensor grain.
                float n0 = (float(hash2d(x, y, seed) & 0xffffu) / 65535.0f - 0.5f) *
                           2.0f * float(noise_sigma);
                const float max_c = acc.a;
                acc.r = clamp(acc.r + n0 * acc.a, 0.0f, max_c);
                acc.g = clamp(acc.g + n0 * 0.9f * acc.a, 0.0f, max_c);
                acc.b = clamp(acc.b + n0 * 1.1f * acc.a, 0.0f, max_c);
                size_t li = size_t(y - y0) * size_t(rw) + size_t(x - x0);
                uint16_t alpha_out = keep_alpha ? base.data[idx][3] : target.data[idx][3];
                roi_out[li] = quantize_for_raster(acc, target, alpha_out, true);
                roi_written[li] = 1;
            }
        }
    }
    for (int y = y0; y <= y1; ++y)
        for (int x = x0; x <= x1; ++x) {
            size_t li = size_t(y - y0) * size_t(rw) + size_t(x - x0);
            if (roi_written[li])
                target.data[size_t(y) * size_t(w) + size_t(x)] = roi_out[li];
        }
}

RoiStats roi_stats(const Raster &base, studio::Rect roi, const vector<uint8_t> &blocked_read,
                   int max_palette) {
    RoiStats out;
    studio::Rect clip = roi.intersect(base.bounds());
    if (clip.w <= 0 || clip.h <= 0)
        return out;
    vector<array<double, 3>> samples;
    samples.reserve(size_t(clip.w) * size_t(clip.h));
    for (int y = clip.y; y < clip.y + clip.h; ++y) {
        for (int x = clip.x; x < clip.x + clip.w; ++x) {
            size_t i = size_t(y) * size_t(base.w) + size_t(x);
            if (!blocked_read.empty() && blocked_read[i])
                continue;
            const Sample &s = base.data[i];
            if (s[3] == 0)
                continue;
            array<double, 3> srgb{};
            for (int c = 0; c < 3; ++c)
                srgb[size_t(c)] = double(s[size_t(c)]) / 65535.0;
            samples.push_back(srgb);
        }
    }
    if (samples.empty())
        return out;
    out.valid = true;
    out.pixel_count = int(samples.size());
    for (int c = 0; c < 3; ++c) {
        double sum = 0.0;
        vector<double> channel;
        channel.reserve(samples.size());
        for (const auto &s : samples) {
            sum += s[size_t(c)];
            channel.push_back(s[size_t(c)]);
        }
        out.mean[size_t(c)] = sum / double(samples.size());
        sort(channel.begin(), channel.end());
        auto quantile = [&](double q) {
            size_t k = size_t(lround(q * double(channel.size() - 1)));
            return channel[min(k, channel.size() - 1)];
        };
        out.median[size_t(c)] = quantile(0.5);
        out.p10[size_t(c)] = quantile(0.1);
        out.p90[size_t(c)] = quantile(0.9);
    }
    // Quantised palette: 5-bit per channel buckets, most frequent first.
    unordered_map<int, int> counts;
    for (const auto &s : samples) {
        int r = min(255, int(s[0] * 255.0 + 0.5));
        int g = min(255, int(s[1] * 255.0 + 0.5));
        int b = min(255, int(s[2] * 255.0 + 0.5));
        int key = ((r >> 3) << 10) | ((g >> 3) << 5) | (b >> 3);
        ++counts[key];
    }
    vector<pair<int, int>> ranked;
    ranked.reserve(counts.size());
    for (const auto &entry : counts)
        ranked.emplace_back(entry.second, entry.first);
    sort(ranked.begin(), ranked.end(), [](const auto &a, const auto &b) {
        return a.first != b.first ? a.first > b.first : a.second < b.second;
    });
    for (size_t k = 0; k < ranked.size() && int(k) < max_palette; ++k) {
        int key = ranked[k].second;
        int r = ((key >> 10) & 31) * 255 / 31;
        int g = ((key >> 5) & 31) * 255 / 31;
        int b = (key & 31) * 255 / 31;
        out.palette.push_back({r, g, b});
    }
    return out;
}

} // namespace pw::direct::camera
