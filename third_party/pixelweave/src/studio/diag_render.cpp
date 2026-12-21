#include "diagnostics.hpp"
#include "parallel.hpp"
#include <algorithm>
#include <cmath>
#include <vector>

namespace pw::studio::diag_detail {
namespace {
using namespace std;

void blend_pixel(Raster &img, int x, int y, Pixel color, float alpha) {
    if (x < 0 || y < 0 || x >= img.w || y >= img.h)
        return;
    Pixel old = img.pixel(x, y);
    Pixel blended = mix(old, color, alpha);
    blended.a = 1.f;
    img.data[size_t(y) * img.w + x] = encode(blended, false);
}

void draw_rect_box(Raster &img, int x0, int y0, int x1, int y1, Pixel color, int thickness,
                   bool dashed) {
    x0 = clamp(x0, 0, img.w - 1);
    y0 = clamp(y0, 0, img.h - 1);
    x1 = clamp(x1, 0, img.w - 1);
    y1 = clamp(y1, 0, img.h - 1);
    for (int t = 0; t < thickness; ++t) {
        int lx0 = max(0, x0 + t), ly0 = max(0, y0 + t);
        int lx1 = max(lx0, x1 - t), ly1 = max(ly0, y1 - t);
        for (int x = lx0; x <= lx1; ++x) {
            if (!dashed || ((x / 5) & 1) == 0) {
                blend_pixel(img, x, ly0, color, 0.92f);
                blend_pixel(img, x, ly1, color, 0.92f);
            }
        }
        for (int y = ly0; y <= ly1; ++y) {
            if (!dashed || ((y / 5) & 1) == 0) {
                blend_pixel(img, lx0, y, color, 0.92f);
                blend_pixel(img, lx1, y, color, 0.92f);
            }
        }
    }
}

void draw_line(Raster &img, int x0, int y0, int x1, int y1, Pixel color) {
    int dx = abs(x1 - x0), sx = x0 < x1 ? 1 : -1;
    int dy = -abs(y1 - y0), sy = y0 < y1 ? 1 : -1;
    int err = dx + dy;
    for (;;) {
        blend_pixel(img, x0, y0, color, 0.88f);
        blend_pixel(img, x0 + 1, y0, color, 0.55f);
        blend_pixel(img, x0, y0 + 1, color, 0.55f);
        if (x0 == x1 && y0 == y1)
            break;
        int e2 = 2 * err;
        if (e2 >= dy) {
            err += dy;
            x0 += sx;
        }
        if (e2 <= dx) {
            err += dx;
            y0 += sy;
        }
    }
}

void draw_cross(Raster &img, int cx, int cy, int arm, Pixel color) {
    for (int d = -arm; d <= arm; ++d) {
        blend_pixel(img, cx + d, cy, color, 0.95f);
        blend_pixel(img, cx, cy + d, color, 0.95f);
    }
}

Pixel severity_color(Severity s) {
    switch (s) {
    case Severity::high:
        return {1.0f, 0.04f, 0.14f, 1.f};
    case Severity::warn:
        return {1.0f, 0.42f, 0.02f, 1.f};
    case Severity::info:
        return {0.06f, 0.55f, 1.0f, 1.f};
    }
    return {1.0f, 0.42f, 0.02f, 1.f};
}

Raster build_overview_image(const Context &ctx, const DiagnosticResult &result, int max_side) {
    const int src_w = ctx.cand.w;
    const int src_h = ctx.cand.h;
    double scale = min(1.0, double(max_side) / double(max(src_w, src_h)));
    int out_w = max(1, int(lround(src_w * scale)));
    int out_h = max(1, int(lround(src_h * scale)));
    Raster img{out_w, out_h, 8, false, vector<Sample>(size_t(out_w) * size_t(out_h))};
    double sx = double(src_w) / double(out_w);
    double sy = double(src_h) / double(out_h);
    int grid_step = max(src_w, src_h) <= 512 ? 64 : 128;

    parallel_for(out_h, ctx.cfg.jobs, [&](int y) {
        for (int x = 0; x < out_w; ++x) {
            double left = x * sx, top = y * sy, right = (x + 1) * sx, bottom = (y + 1) * sy;
            Pixel acc{};
            for (int j = int(top); j < min(src_h, int(ceil(bottom))); ++j) {
                for (int i = int(left); i < min(src_w, int(ceil(right))); ++i) {
                    double wgt = (min(right, i + 1.0) - max(left, double(i))) *
                                 (min(bottom, j + 1.0) - max(top, double(j)));
                    acc = acc + ctx.cand.pixel(i, j) * float(wgt / (sx * sy));
                }
            }
            // Dim candidate background to 55% so diagnostic overlays remain readable.
            Pixel value = {acc.r * 0.55f, acc.g * 0.55f, acc.b * 0.55f, 1.f};
            int u = int(left), v = int(top);
            if ((u % grid_step == 0 && (x == 0 || int((x - 1) * sx) != u)) ||
                (v % grid_step == 0 && (y == 0 || int((y - 1) * sy) != v)))
                value = mix(value, {0.02f, 0.72f, 0.85f, 1.f}, 0.30f);
            img.data[size_t(y) * out_w + x] = encode(value, false);
        }
    });

    auto mx = [&](int x) { return clamp(int(lround(double(x) / sx)), 0, out_w - 1); };
    auto my = [&](int y) { return clamp(int(lround(double(y) / sy)), 0, out_h - 1); };

    // Dashed cyan bounding box for overall visible footprint.
    if (result.footprint.bbox.w > 0 && result.footprint.bbox.h > 0) {
        const auto &b = result.footprint.bbox;
        draw_rect_box(img, mx(b.x), my(b.y), mx(b.x + b.w - 1), my(b.y + b.h - 1),
                      {0.02f, 0.78f, 0.92f, 1.f}, 1, true);
    }

    // Draw findings in reverse priority order so highest severity stays on top.
    for (auto it = result.findings.rbegin(); it != result.findings.rend(); ++it) {
        const auto &f = *it;
        Pixel col = severity_color(f.severity);
        int tx0 = mx(f.target_rect.x);
        int ty0 = my(f.target_rect.y);
        int tx1 = mx(f.target_rect.x + f.target_rect.w - 1);
        int ty1 = my(f.target_rect.y + f.target_rect.h - 1);
        if (f.source_rect) {
            Pixel scol = {0.04f, 0.82f, 0.38f, 1.f};
            int sx0 = mx(f.source_rect->x);
            int sy0 = my(f.source_rect->y);
            int sx1 = mx(f.source_rect->x + f.source_rect->w - 1);
            int sy1 = my(f.source_rect->y + f.source_rect->h - 1);
            draw_rect_box(img, sx0, sy0, sx1, sy1, scol, 2, false);
            draw_line(img, (sx0 + sx1) / 2, (sy0 + sy1) / 2, (tx0 + tx1) / 2, (ty0 + ty1) / 2,
                      {0.95f, 0.92f, 0.12f, 1.f});
            draw_cross(img, (tx0 + tx1) / 2, (ty0 + ty1) / 2, 4, col);
        }
        draw_rect_box(img, tx0, ty0, tx1, ty1, col, 2, false);
        for (const auto &pt : f.evidence.profile)
            draw_cross(img, mx(pt.x), my(pt.y), 4, {1.0f, 0.92f, 0.08f, 1.f});
    }
    return img;
}

} // namespace

void render_diagnostic_previews(const Context &ctx, const DiagnosticResult &result,
                                const Staging &out, const string &stem,
                                vector<DiagnosticPreview> &previews) {
    if (ctx.cfg.preview_bytes == 0 || result.findings.empty())
        return;

    const size_t limit = min(ctx.cfg.preview_bytes, size_t(1048576));
    int max_side = min(1024, max(ctx.cand.w, ctx.cand.h));

    for (;;) {
        Raster img = build_overview_image(ctx, result, max_side);
        string png = encode_png(img);
        if (png.size() <= limit || max_side <= 32) {
            if (png.size() > limit)
                return;
            string filename = stem + "-diag-overview.png";
            save(out.path() / filename, png, false);
            DiagnosticPreview pv;
            pv.file = filename;
            pv.width = img.w;
            pv.height = img.h;
            pv.bytes = png.size();
            pv.sha256 = pw::studio::hash(png);
            pv.source_rect = ctx.cand.bounds();
            pv.kind = "overview";
            for (const auto &f : result.findings)
                pv.finding_ids.push_back(f.id);
            previews.push_back(std::move(pv));
            return;
        }
        double factor = double(limit) / double(png.size());
        max_side = max(32, int(0.92 * sqrt(factor) * double(max(img.w, img.h))));
    }
}

} // namespace pw::studio::diag_detail
