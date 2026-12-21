#include "vector_paint.hpp"
#include "edit.hpp"
#include <algorithm>
#include <cmath>
#include <functional>
#include <libxml/parser.h>
#include <memory>

namespace pw::direct::vpaint {
using namespace std;
using studio::Pixel;
using studio::Raster;
using studio::Sample;

namespace {

constexpr double kEps = 1e-6;

[[noreturn]] void refuse(int code, const string &tag, const string &message) {
    throw PaintError(code, tag, message);
}

bool is_path_command(char c) {
    switch (c) {
    case 'M': case 'm': case 'L': case 'l': case 'H': case 'h': case 'V': case 'v':
    case 'C': case 'c': case 'S': case 's': case 'Q': case 'q': case 'T': case 't':
    case 'A': case 'a': case 'Z': case 'z':
        return true;
    default:
        return false;
    }
}

// Count element nodes, path-drawing commands and nesting depth using the real libxml2 DOM
// (XML_PARSE_NONET) so attribute ordering (e.g. `id="..."` before `d="..."`) or single-quoted
// attributes can never bypass limits.
void complexity(const string &svg, const Limits &limits, size_t &nodes, size_t &commands,
                int &depth) {
    nodes = 0;
    commands = 0;
    depth = 0;
    if (svg.find('\0') != string::npos || svg.find("<!") != string::npos ||
        svg.find("<?") != string::npos)
        refuse(3, "SVG_UNSAFE_NODE",
               "expected plain SVG without declarations, DTD or comments");
    unique_ptr<xmlDoc, decltype(&xmlFreeDoc)> doc(
        xmlReadMemory(svg.data(), int(svg.size()), nullptr, "UTF-8",
                      XML_PARSE_NONET | XML_PARSE_NOERROR | XML_PARSE_NOWARNING |
                          XML_PARSE_COMPACT),
        xmlFreeDoc);
    xmlNode *root = doc ? xmlDocGetRootElement(doc.get()) : nullptr;
    if (!root)
        refuse(3, "SVG_UNSAFE_NODE", "invalid or malformed SVG XML");

    function<void(xmlNode *, int)> walk = [&](xmlNode *node, int cur_depth) {
        for (xmlNode *n = node; n; n = n->next) {
            if (n->type != XML_ELEMENT_NODE)
                continue;
            ++nodes;
            depth = max(depth, cur_depth);
            if (nodes > limits.max_nodes)
                refuse(3, "SVG_COMPLEXITY_LIMIT",
                       "vector guide exceeds " + to_string(limits.max_nodes) + " nodes");
            if (depth > limits.max_depth)
                refuse(3, "SVG_COMPLEXITY_LIMIT",
                       "vector guide nesting exceeds " + to_string(limits.max_depth) + " levels");
            if (xmlChar *d = xmlGetProp(n, BAD_CAST "d")) {
                for (const char *p = reinterpret_cast<const char *>(d); *p; ++p)
                    if (is_path_command(*p))
                        ++commands;
                xmlFree(d);
                if (commands > limits.max_path_commands)
                    refuse(3, "SVG_COMPLEXITY_LIMIT",
                           "vector guide exceeds " + to_string(limits.max_path_commands) +
                               " path commands");
            }
            if (n->children)
                walk(n->children, cur_depth + 1);
        }
    };
    walk(root, 1);
}

// Separable Gaussian blur of a single ROI-local float channel (`rw x rh`).
void blur_roi_channel(vector<float> &a, int rw, int rh, double sigma) {
    if (sigma <= 0.05 || rw <= 0 || rh <= 0)
        return;
    int rad = min(32, int(ceil(sigma * 3.0)));
    vector<float> kern(size_t(2 * rad + 1));
    double sum = 0.0;
    for (int k = -rad; k <= rad; ++k) {
        kern[size_t(k + rad)] = float(exp(-double(k * k) / (2.0 * sigma * sigma)));
        sum += kern[size_t(k + rad)];
    }
    for (float &v : kern)
        v /= float(sum);
    vector<float> tmp(a.size(), 0.0f);
    for (int y = 0; y < rh; ++y) {
        for (int x = 0; x < rw; ++x) {
            double acc = 0.0;
            for (int k = -rad; k <= rad; ++k) {
                int sx = clamp(x + k, 0, rw - 1);
                acc += double(a[size_t(y) * size_t(rw) + size_t(sx)]) * kern[size_t(k + rad)];
            }
            tmp[size_t(y) * size_t(rw) + size_t(x)] = float(acc);
        }
    }
    for (int y = 0; y < rh; ++y) {
        for (int x = 0; x < rw; ++x) {
            double acc = 0.0;
            for (int k = -rad; k <= rad; ++k) {
                int sy = clamp(y + k, 0, rh - 1);
                acc += double(tmp[size_t(sy) * size_t(rw) + size_t(x)]) * kern[size_t(k + rad)];
            }
            a[size_t(y) * size_t(rw) + size_t(x)] = float(acc);
        }
    }
}

inline float soft_light(float cb, float cs) {
    // W3C Compositing and Blending Level 1, soft-light.
    if (cs <= 0.5f)
        return cb - (1.0f - 2.0f * cs) * cb * (1.0f - cb);
    float d = cb <= 0.25f ? ((16.0f * cb - 12.0f) * cb + 4.0f) * cb : sqrtf(cb);
    return cb + (2.0f * cs - 1.0f) * (d - cb);
}

inline Sample quantize(Pixel p, const Raster &ref, uint16_t alpha, bool keep_alpha) {
    Sample s = studio::encode(p, ref.linear);
    if (ref.depth == 8) {
        for (int k = 0; k < 4; ++k)
            s[k] = uint16_t(((unsigned(s[k]) + 128u) / 257u) * 257u);
    }
    if (keep_alpha)
        s[3] = alpha;
    return s;
}

} // namespace

void validate_svg(const string &svg, int canvas_w, int canvas_h, const Limits &limits) {
    if (svg.empty())
        refuse(2, "INVALID_INPUT", "vector guide requires a non-empty svg document");
    if (svg.size() > limits.max_svg_bytes)
        refuse(3, "SVG_COMPLEXITY_LIMIT",
               "vector guide exceeds " + to_string(limits.max_svg_bytes) + " bytes");
    size_t nodes = 0, commands = 0;
    int depth = 0;
    complexity(svg, limits, nodes, commands, depth);
    pw::Canvas canvas;
    try {
        canvas = pw::parse_svg(svg);
    } catch (const exception &e) {
        refuse(3, "SVG_UNSAFE_NODE", e.what());
    }
    if (canvas.w != canvas_w || canvas.h != canvas_h)
        refuse(2, "INVALID_INPUT",
               "vector guide canvas " + to_string(canvas.w) + "x" + to_string(canvas.h) +
                   " must match the project canvas " + to_string(canvas_w) + "x" +
                   to_string(canvas_h));
}

void apply_vector(const VectorGuide &guide, const Raster &base, Raster &cur,
                  const vector<uint8_t> &write_mask, const vector<uint8_t> &protect_mask,
                  const vector<uint8_t> &blocked_read, studio::Rect region,
                  const camera::SceneStats &stats, vector<float> *written, const Limits &limits) {
    const int w = cur.w, h = cur.h;
    studio::Rect clip = region.intersect(cur.bounds());
    if (clip.w <= 0 || clip.h <= 0)
        refuse(2, "INVALID_INPUT", "vector guide region is empty");

    validate_svg(guide.svg, w, h, limits);

    Raster layer;
    try {
        layer = studio::render_svg_region(guide.svg, clip);
    } catch (const exception &e) {
        refuse(3, "SVG_UNSAFE_NODE", e.what());
    }
    if (layer.w != clip.w || layer.h != clip.h)
        refuse(3, "RENDER_MISMATCH", "vector rasterization returned unexpected dimensions");

    // Work strictly in ROI-local premultiplied linear RGBA so feathering blurs both premultiplied
    // colour and alpha identically (eliminating dark halos when featherPx > 0).
    const size_t clip_n = size_t(clip.w) * size_t(clip.h);
    vector<float> pr(clip_n, 0.0f), pg(clip_n, 0.0f), pb(clip_n, 0.0f), pa(clip_n, 0.0f);
    const double opacity = clamp(guide.opacity, 0.0, 1.0);
    for (int y = 0; y < clip.h; ++y) {
        for (int x = 0; x < clip.w; ++x) {
            size_t li = size_t(y) * size_t(clip.w) + size_t(x);
            const Sample &s = layer.data[li];
            float a = float(double(s[3]) / 65535.0 * opacity);
            pa[li] = a;
            if (a > 0.0f) {
                pr[li] = camera::srgb_to_linear(float(double(s[0]) / 65535.0)) * a;
                pg[li] = camera::srgb_to_linear(float(double(s[1]) / 65535.0)) * a;
                pb[li] = camera::srgb_to_linear(float(double(s[2]) / 65535.0)) * a;
            }
        }
    }
    if (guide.feather_px > 0.05) {
        blur_roi_channel(pr, clip.w, clip.h, guide.feather_px);
        blur_roi_channel(pg, clip.w, clip.h, guide.feather_px);
        blur_roi_channel(pb, clip.w, clip.h, guide.feather_px);
        blur_roi_channel(pa, clip.w, clip.h, guide.feather_px);
    }

    vector<float> local_cov(clip_n, 0.0f);
    for (int y = 0; y < clip.h; ++y) {
        const int cy = clip.y + y;
        for (int x = 0; x < clip.w; ++x) {
            const int cx = clip.x + x;
            const size_t idx = size_t(cy) * size_t(w) + size_t(cx);
            if (!write_mask.empty() && !write_mask[idx])
                continue;
            if (!protect_mask.empty() && protect_mask[idx])
                continue;
            const size_t li = size_t(y) * size_t(clip.w) + size_t(x);
            float sa = clamp(pa[li], 0.0f, 1.0f);
            local_cov[li] = sa;
            if (sa <= 0.0005f)
                continue;
            // Recover straight linear source colour from blurred premultiplied channels.
            array<float, 3> src{clamp(pr[li] / sa, 0.0f, 1.0f), clamp(pg[li] / sa, 0.0f, 1.0f),
                                clamp(pb[li] / sa, 0.0f, 1.0f)};
            Pixel bp = cur.pixel(cx, cy); // premultiplied linear
            float ba = bp.a;
            array<float, 3> bch{bp.r, bp.g, bp.b};
            if (ba > float(kEps))
                for (int c = 0; c < 3; ++c)
                    bch[size_t(c)] /= ba;
            array<float, 3> blend{};
            for (int c = 0; c < 3; ++c) {
                float cb = bch[size_t(c)], cs = src[size_t(c)];
                switch (guide.blend) {
                case BlendMode::Normal:
                    blend[size_t(c)] = cs;
                    break;
                case BlendMode::Multiply:
                    blend[size_t(c)] = cb * cs;
                    break;
                case BlendMode::SoftLight:
                    blend[size_t(c)] = soft_light(cb, cs);
                    break;
                case BlendMode::PreserveLuma: {
                    float cb_l = 0.2126f * bch[0] + 0.7152f * bch[1] + 0.0722f * bch[2];
                    float cs_l = 0.2126f * src[0] + 0.7152f * src[1] + 0.0722f * src[2];
                    float scale = cs_l > 1e-4f ? cb_l / cs_l : 0.0f;
                    blend[size_t(c)] = clamp(cs * scale, 0.0f, 1.0f);
                    break;
                }
                }
            }
            // W3C Porter-Duff over blending:
            //   locked alpha: Co = (1-As)*Cb_premul + As*Ab*B(Cb,Cs), Ao = Ab
            //   unlocked:     Co = (1-As)*Cb_premul + As*(1-Ab)*Cs + As*Ab*B(Cb,Cs), Ao = As+Ab*(1-As)
            Pixel out{};
            if (guide.lock_alpha) {
                out.r = (1.0f - sa) * bp.r + sa * ba * blend[0];
                out.g = (1.0f - sa) * bp.g + sa * ba * blend[1];
                out.b = (1.0f - sa) * bp.b + sa * ba * blend[2];
                out.a = ba;
            } else {
                const float inv_ba = 1.0f - ba;
                out.r = (1.0f - sa) * bp.r + sa * (inv_ba * src[0] + ba * blend[0]);
                out.g = (1.0f - sa) * bp.g + sa * (inv_ba * src[1] + ba * blend[1]);
                out.b = (1.0f - sa) * bp.b + sa * (inv_ba * src[2] + ba * blend[2]);
                out.a = sa + ba * (1.0f - sa);
            }
            uint16_t keep = cur.data[idx][3];
            cur.data[idx] = quantize(out, cur, keep, guide.lock_alpha);
        }
    }

    if (written) {
        written->assign(size_t(w) * size_t(h), 0.0f);
        for (int y = 0; y < clip.h; ++y)
            for (int x = 0; x < clip.w; ++x)
                (*written)[size_t(clip.y + y) * size_t(w) + size_t(clip.x + x)] =
                    local_cov[size_t(y) * size_t(clip.w) + size_t(x)];
    }
    if (guide.match_camera)
        camera::apply_psf_grain(cur, base, write_mask, protect_mask, blocked_read, local_cov, clip,
                                stats.psf_sigma, stats.noise_sigma, guide.seed, guide.lock_alpha);
}

void apply_adjust(const AdjustGuide &guide, Raster &cur, const vector<uint8_t> &write_mask,
                  const vector<uint8_t> &protect_mask, studio::Rect region) {
    const int w = cur.w;
    studio::Rect clip = region.intersect(cur.bounds());
    if (clip.w <= 0 || clip.h <= 0)
        return;
    const size_t clip_n = size_t(clip.w) * size_t(clip.h);
    vector<float> weight(clip_n, 0.0f);
    for (int y = 0; y < clip.h; ++y)
        for (int x = 0; x < clip.w; ++x) {
            size_t idx = size_t(clip.y + y) * size_t(w) + size_t(clip.x + x);
            if ((!write_mask.empty() && !write_mask[idx]) ||
                (!protect_mask.empty() && protect_mask[idx]))
                continue;
            weight[size_t(y) * size_t(clip.w) + size_t(x)] = 1.0f;
        }
    blur_roi_channel(weight, clip.w, clip.h, guide.feather_px);
    for (int y = 0; y < clip.h; ++y)
        for (int x = 0; x < clip.w; ++x) {
            size_t idx = size_t(clip.y + y) * size_t(w) + size_t(clip.x + x);
            if ((!write_mask.empty() && !write_mask[idx]) ||
                (!protect_mask.empty() && protect_mask[idx]))
                weight[size_t(y) * size_t(clip.w) + size_t(x)] = 0.0f;
        }

    const double ev_gain = pow(2.0, clamp(guide.exposure_ev, -3.0, 3.0));
    const double temperature = clamp(guide.temperature, -1.0, 1.0);
    const double tint = clamp(guide.tint, -1.0, 1.0);
    const double saturation = clamp(guide.saturation, 0.0, 2.0);
    const double contrast = clamp(guide.contrast, 0.2, 2.5);
    const double gamma = clamp(guide.gamma, 0.2, 4.0);
    const double gain_r = ev_gain * (1.0 + 0.18 * temperature) * (1.0 + 0.05 * tint);
    const double gain_g = ev_gain * (1.0 - 0.10 * tint);
    const double gain_b = ev_gain * (1.0 - 0.18 * temperature) * (1.0 + 0.05 * tint);

    for (int y = 0; y < clip.h; ++y) {
        const int cy = clip.y + y;
        for (int x = 0; x < clip.w; ++x) {
            const int cx = clip.x + x;
            const size_t li = size_t(y) * size_t(clip.w) + size_t(x);
            float wt = weight[li];
            if (wt <= 0.0005f)
                continue;
            const size_t idx = size_t(cy) * size_t(w) + size_t(cx);
            Pixel p = cur.pixel(cx, cy);
            float a = p.a;
            if (a <= float(kEps))
                continue;
            array<double, 3> ch{double(p.r / a), double(p.g / a), double(p.b / a)};
            ch[0] *= gain_r;
            ch[1] *= gain_g;
            ch[2] *= gain_b;
            for (double &v : ch)
                v = pow(clamp(v, 0.0, 1.0), 1.0 / gamma);
            const double pivot = 0.18;
            for (double &v : ch)
                v = pivot + (v - pivot) * contrast;
            double luma = 0.2126 * ch[0] + 0.7152 * ch[1] + 0.0722 * ch[2];
            for (double &v : ch)
                v = luma + (v - luma) * saturation;
            Pixel shaped{float(clamp(ch[0], 0.0, 1.0) * a), float(clamp(ch[1], 0.0, 1.0) * a),
                         float(clamp(ch[2], 0.0, 1.0) * a), a};
            Pixel out = studio::mix(p, shaped, wt);
            uint16_t keep = cur.data[idx][3];
            cur.data[idx] = quantize(out, cur, keep, guide.lock_alpha);
        }
    }
}

} // namespace pw::direct::vpaint
