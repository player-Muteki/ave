#include "direct_internal.hpp"
#include "diffusion_curves.hpp"
#include "mesh_warp.hpp"
#include "pixel_patch.hpp"
#include "sculpt.hpp"
#include "synthesize.hpp"
#include "vector_paint.hpp"

namespace pw::direct {
using namespace std;
using studio::J;
using studio::Raster;
using studio::Sample;

namespace detail {

void validate_preview_block(const J &preview) {
    check_allowed_fields(preview,
                         {"includeStepPreviews", "includeContext", "roi", "zoom",
                          "returnInlineImages", "maxImageBytes"},
                         "preview");
    for (auto k : {"includeStepPreviews", "includeContext", "returnInlineImages"})
        if (preview.contains(k) && !preview.at(k).is_boolean())
            throw DirectError(2, "INVALID_INPUT", string("preview.") + k + " must be boolean");
    if (preview.contains("roi")) {
        const auto &r = preview.at("roi");
        if (!r.is_array() || r.size() != 4)
            throw DirectError(2, "INVALID_INPUT", "preview.roi must be [x,y,w,h]");
        for (int k = 0; k < 4; ++k)
            if (!r[k].is_number_integer())
                throw DirectError(2, "INVALID_INPUT", "preview.roi entries must be integers");
        if (r[0].get<int64_t>() < 0 || r[1].get<int64_t>() < 0 || r[2].get<int64_t>() < 1 ||
            r[3].get<int64_t>() < 1)
            throw DirectError(2, "INVALID_INPUT", "preview.roi out of range");
    }
    if (preview.contains("zoom")) {
        const auto &z = preview.at("zoom");
        if (!z.is_number_integer() || z.get<int64_t>() < 1 || z.get<int64_t>() > 16)
            throw DirectError(2, "INVALID_INPUT", "preview.zoom must be an integer in 1..16");
    }
    if (preview.contains("maxImageBytes")) {
        const auto &m = preview.at("maxImageBytes");
        if (!m.is_number_integer() || m.get<int64_t>() < 16384 || m.get<int64_t>() > 4194304)
            throw DirectError(2, "INVALID_INPUT",
                              "preview.maxImageBytes must be an integer in 16384..4194304");
    }
}

void validate_mesh_handles_guide(const J &g) {
    if (!g.contains("handles") || !g.at("handles").is_array() || g.at("handles").empty())
        throw DirectError(2, "INVALID_INPUT", "mesh_warp handles requires non-empty handles array");
    if (g.contains("rect")) {
        const auto &rc = g.at("rect");
        if (!rc.is_array() || rc.size() != 4)
            throw DirectError(2, "INVALID_INPUT", "mesh_warp rect must be [x, y, w, h]");
        for (size_t i = 0; i < 4; ++i)
            if (!rc.at(i).is_number_integer())
                throw DirectError(2, "INVALID_INPUT", "mesh_warp rect entries must be integers");
        if (rc.at(2).get<int64_t>() < 2 || rc.at(3).get<int64_t>() < 2)
            throw DirectError(2, "INVALID_INPUT", "mesh_warp rect width/height must be >= 2");
    }
    if (g.contains("pins")) {
        if (!g.at("pins").is_array())
            throw DirectError(2, "INVALID_INPUT", "mesh_warp pins must be an array");
        for (const auto &pv : g.at("pins")) {
            if (pv.is_array()) {
                if (pv.size() != 2 || !pv.at(0).is_number() || !pv.at(1).is_number() ||
                    !isfinite(pv.at(0).get<double>()) || !isfinite(pv.at(1).get<double>()))
                    throw DirectError(2, "INVALID_INPUT",
                                      "mesh_warp pin array entry must be [x, y] finite numbers");
            } else if (pv.is_object()) {
                check_allowed_fields(pv, {"at", "x", "y", "radius"}, "mesh_warp pin");
                const bool has_at = pv.contains("at");
                const bool has_xy = pv.contains("x") || pv.contains("y");
                if (has_at && has_xy)
                    throw DirectError(2, "INVALID_INPUT",
                                      "mesh_warp pin must specify either at or x/y, not both");
                if (has_at) {
                    const auto &a = pv.at("at");
                    if (!a.is_array() || a.size() != 2 || !a.at(0).is_number() ||
                        !a.at(1).is_number() || !isfinite(a.at(0).get<double>()) ||
                        !isfinite(a.at(1).get<double>()))
                        throw DirectError(2, "INVALID_INPUT",
                                          "mesh_warp pin.at must be [x, y] finite numbers");
                } else if (pv.contains("x") && pv.contains("y")) {
                    if (!pv.at("x").is_number() || !pv.at("y").is_number() ||
                        !isfinite(pv.at("x").get<double>()) || !isfinite(pv.at("y").get<double>()))
                        throw DirectError(2, "INVALID_INPUT",
                                          "mesh_warp pin x/y must be finite numbers");
                } else {
                    throw DirectError(2, "INVALID_INPUT",
                                      "mesh_warp pin object requires at:[x,y] or x and y");
                }
                if (pv.contains("radius")) {
                    if (!pv.at("radius").is_number() || !isfinite(pv.at("radius").get<double>()) ||
                        pv.at("radius").get<double>() < 0.0)
                        throw DirectError(2, "INVALID_INPUT",
                                          "mesh_warp pin.radius must be a finite number >= 0");
                }
            } else {
                throw DirectError(2, "INVALID_INPUT",
                                  "mesh_warp pins entries must be [x,y], {at:[x,y], radius?}, or {x,y,radius?}");
            }
        }
    }
    for (const auto &hv : g.at("handles")) {
        if (!hv.is_object())
            throw DirectError(2, "INVALID_INPUT", "mesh_warp handle must be an object");
        check_allowed_fields(hv, {"at", "delta", "radius", "mode", "strength"}, "mesh_warp handle");
        if (!hv.contains("at") || !hv.at("at").is_array() || hv.at("at").size() != 2 ||
            !hv.at("at").at(0).is_number() || !hv.at("at").at(1).is_number() ||
            !isfinite(hv.at("at").at(0).get<double>()) ||
            !isfinite(hv.at("at").at(1).get<double>()))
            throw DirectError(2, "INVALID_INPUT",
                              "mesh_warp handle.at must be [x, y] finite numbers");
        string hmode = "push";
        if (hv.contains("mode")) {
            if (!hv.at("mode").is_string())
                throw DirectError(2, "INVALID_INPUT", "mesh_warp handle.mode must be a string");
            hmode = hv.at("mode").get<string>();
            if (hmode != "push" && hmode != "expand")
                throw DirectError(2, "INVALID_INPUT",
                                  "mesh_warp handle.mode must be push or expand");
        }
        if (hv.contains("delta")) {
            const auto &dl = hv.at("delta");
            if (!dl.is_array() || dl.size() != 2 || !dl.at(0).is_number() ||
                !dl.at(1).is_number() || !isfinite(dl.at(0).get<double>()) ||
                !isfinite(dl.at(1).get<double>()))
                throw DirectError(2, "INVALID_INPUT",
                                  "mesh_warp handle.delta must be [dx, dy] finite numbers");
        }
        if (hv.contains("strength") &&
            (!hv.at("strength").is_number() || !isfinite(hv.at("strength").get<double>())))
            throw DirectError(2, "INVALID_INPUT", "mesh_warp handle.strength must be a finite number");
        if (hmode == "push" && !hv.contains("delta"))
            throw DirectError(2, "INVALID_INPUT", "mesh_warp push handle requires delta");
        if (hmode == "expand" && !hv.contains("delta") && !hv.contains("strength"))
            throw DirectError(2, "INVALID_INPUT",
                              "mesh_warp expand handle requires strength or delta");
        if (hv.contains("radius") &&
            (!hv.at("radius").is_number() || !isfinite(hv.at("radius").get<double>()) ||
             hv.at("radius").get<double>() <= 0.0))
            throw DirectError(2, "INVALID_INPUT",
                              "mesh_warp handle.radius must be a positive finite number");
    }
}

void validate_inline_guide(const string &kind, const J &g) {
    if (!g.is_object() || g.empty())
        throw DirectError(2, "INVALID_INPUT", "inline guide must be a non-empty object");
    if (kind == "vector") {
        check_allowed_fields(g,
                             {"svg", "elements", "blendMode", "opacity", "featherPx", "matchCamera",
                              "lockAlpha", "seed", "mode", "rect"},
                             "vector guide");
        if (!g.contains("svg") && !g.contains("elements"))
            throw DirectError(2, "INVALID_INPUT", "vector guide requires svg or elements");
        if (g.contains("svg")) {
            if (!g.at("svg").is_string() || g.at("svg").get_ref<const string &>().empty())
                throw DirectError(2, "INVALID_INPUT", "vector guide svg must be a non-empty string");
            if (g.at("svg").get_ref<const string &>().size() > (512u << 10))
                throw DirectError(3, "SVG_COMPLEXITY_LIMIT", "vector guide svg exceeds 512 KiB");
        }
        if (g.contains("blendMode")) {
            if (!g.at("blendMode").is_string())
                throw DirectError(2, "INVALID_INPUT", "vector guide blendMode must be a string");
            const auto &bm = g.at("blendMode").get_ref<const string &>();
            if (bm != "normal" && bm != "multiply" && bm != "soft-light" && bm != "preserve-luma")
                throw DirectError(2, "INVALID_INPUT", "invalid vector guide blendMode: " + bm);
        }
        if (g.contains("mode") && (!g.at("mode").is_string() ||
                                   (g.at("mode") != "replace" && g.at("mode") != "append")))
            throw DirectError(2, "INVALID_INPUT", "invalid vector guide mode");
        return;
    }
    if (kind == "mesh_warp") {
        check_allowed_fields(g,
                             {"mode", "cols", "rows", "srcPoints", "dstPoints", "srcCenterline",
                              "srcWidths", "dstCenterline", "dstWidths", "nu", "nv", "pins",
                              "handles", "rect", "foreshortenShade", "featherPx", "matchLighting",
                              "sampleSource", "lockAlpha", "seed"},
                             "mesh_warp guide");
        if (!g.contains("mode") || !g.at("mode").is_string())
            throw DirectError(2, "INVALID_INPUT", "mesh_warp guide requires mode");
        const string mode = g.at("mode").get<string>();
        if (mode == "grid") {
            for (auto k : {"cols", "rows", "srcPoints", "dstPoints"})
                if (!g.contains(k))
                    throw DirectError(2, "INVALID_INPUT", string("mesh_warp grid requires ") + k);
        } else if (mode == "ribbon") {
            for (auto k : {"srcCenterline", "dstCenterline"})
                if (!g.contains(k))
                    throw DirectError(2, "INVALID_INPUT", string("mesh_warp ribbon requires ") + k);
        } else if (mode == "handles") {
            validate_mesh_handles_guide(g);
        } else {
            throw DirectError(2, "INVALID_INPUT", "mesh_warp mode must be grid, ribbon, or handles");
        }
        if (g.contains("sampleSource") &&
            (!g.at("sampleSource").is_string() ||
             (g.at("sampleSource") != "original" && g.at("sampleSource") != "current")))
            throw DirectError(2, "INVALID_INPUT", "sampleSource must be original or current");
        if (g.contains("matchLighting") &&
            (!g.at("matchLighting").is_string() ||
             (g.at("matchLighting") != "none" && g.at("matchLighting") != "local")))
            throw DirectError(2, "INVALID_INPUT", "matchLighting must be none or local");
        return;
    }
    if (kind == "diffusion_curves") {
        try { validate_diffusion_curves_guide(g); }
        catch (const invalid_argument &e) { throw DirectError(2, "INVALID_INPUT", e.what()); }
        return;
    }
    if (kind == "sculpt") {
        try { validate_sculpt_guide(g); }
        catch (const invalid_argument &e) { throw DirectError(2, "INVALID_INPUT", e.what()); }
        return;
    }
    if (kind == "texture_transfer") {
        try { validate_texture_transfer_guide(g); }
        catch (const invalid_argument &e) { throw DirectError(2, "INVALID_INPUT", e.what()); }
        return;
    }
    if (kind == "pixel_patch") {
        try { validate_pixel_patch_guide(g); }
        catch (const invalid_argument &e) { throw DirectError(2, "INVALID_INPUT", e.what()); }
        return;
    }
    if (kind == "adjust") {
        check_allowed_fields(g,
                             {"exposureEv", "temperature", "tint", "saturation", "contrast", "gamma",
                              "featherPx", "lockAlpha"},
                             "adjust guide");
        return;
    }
    if (kind == "repair") {
        check_allowed_fields(g,
                             {"mask", "exclude", "excludeRects", "removal", "sensitiveMask",
                              "marginPx", "operations", "lockAlpha", "quality", "illumination",
                              "match", "blend", "seed", "core", "donorMask", "guides"},
                             "repair guide");
        return;
    }
    throw DirectError(2, "INVALID_INPUT",
                      "kind " + kind + " does not accept an inline guide; register it with "
                      "\"pixelweave direct guide\" and pass its id");
}

bool inline_guide_kind(const string &kind) {
    return kind == "pixel_patch" || kind == "diffusion_curves" || kind == "sculpt" ||
           kind == "texture_transfer" || kind == "vector" || kind == "mesh_warp" ||
           kind == "adjust" || kind == "repair";
}

bool validate_edit_request(const J &req, bool draft_phase) {
    const bool v2 = request_is_v2(req);
    if (draft_phase) {
        check_allowed_fields(req,
                             v2 ? initializer_list<string_view>{"schema", "phase", "requestId", "base",
                                                                "intent", "selection", "changes",
                                                                "output", "preview", "variant"}
                                : initializer_list<string_view>{"schema", "phase", "requestId",
                                                                "base", "intent", "selection",
                                                                "changes", "output"},
                             "draft request");
    } else {
        check_allowed_fields(req,
                             v2 ? initializer_list<string_view>{"schema", "phase", "requestId", "base",
                                                                "intent", "selection", "changes",
                                                                "candidates", "output", "preview"}
                                : initializer_list<string_view>{"schema", "phase", "requestId",
                                                                "base", "intent", "selection",
                                                                "changes", "candidates", "output"},
                             "prepare request");
    }
    const string want_phase = draft_phase ? "draft" : "prepare";
    for (auto k : {"schema", "phase", "requestId", "base", "intent", "selection", "changes",
                   "output"}) {
        if (!req.contains(k))
            throw DirectError(2, "INVALID_INPUT", string("missing required field: ") + k);
    }
    if (!req.at("phase").is_string() || req.at("phase").get_ref<const string &>() != want_phase)
        throw DirectError(2, "INVALID_INPUT", "expected phase=" + want_phase);
    require_direct_id(req.at("requestId"), "requestId");
    validate_base(req.at("base"));

    const auto &intent = req.at("intent");
    if (!intent.is_string() || intent.get_ref<const string &>().empty())
        throw DirectError(2, "INVALID_INPUT", "intent must be a non-empty string (<=512 chars)");
    const auto &is = intent.get_ref<const string &>();
    size_t cp = count_if(is.begin(), is.end(), [](unsigned char c) { return (c & 0xc0) != 0x80; });
    if (cp < 1 || cp > 512)
        throw DirectError(2, "INVALID_INPUT", "intent code point length outside 1..512");

    const auto &sel = req.at("selection");
    check_allowed_fields(sel, {"bounds", "mask", "protect"}, "selection");
    if (!sel.contains("bounds") || !sel.contains("mask") || !sel.contains("protect"))
        throw DirectError(2, "INVALID_INPUT", "selection requires bounds, mask, and protect");
    const auto &b = sel.at("bounds");
    if (!b.is_array() || b.size() != 4)
        throw DirectError(2, "INVALID_INPUT", "selection.bounds must be [x,y,w,h]");
    for (int k = 0; k < 4; ++k) {
        if (!b[k].is_number_integer())
            throw DirectError(2, "INVALID_INPUT", "selection.bounds entries must be integers");
        int64_t v = b[k].get<int64_t>();
        int64_t lo = (k < 2) ? 0 : 1;
        if (v < lo || v > 32767)
            throw DirectError(2, "INVALID_INPUT", "selection.bounds out of range");
    }
    require_direct_id(sel.at("mask"), "selection.mask");
    require_direct_id(sel.at("protect"), "selection.protect");

    const auto &changes = req.at("changes");
    if (!changes.is_array() || changes.empty() || changes.size() > (v2 ? 32u : 16u))
        throw DirectError(2, "INVALID_INPUT",
                          v2 ? "changes must contain 1..32 items" : "changes must contain 1..16 items");
    static const set<string> legacy = {"erase",   "repair",     "shape",    "recolor",
                                       "warp",    "synthesize", "integrate"};
    size_t total_inline_guide_bytes = 0;
    for (const auto &ch : changes) {
        check_allowed_fields(ch, v2 ? initializer_list<string_view>{"kind", "guide", "material", "id",
                                                                    "mask"}
                                    : initializer_list<string_view>{"kind", "guide", "material"},
                             "change");
        if (!ch.contains("kind") || !ch.contains("guide") || !ch.at("kind").is_string())
            throw DirectError(2, "INVALID_INPUT", "change requires kind and guide");
        const string kind = ch.at("kind").get<string>();
        if (!legacy.contains(kind) && !(v2 && inline_guide_kind(kind)))
            throw DirectError(2, "INVALID_INPUT", "unsupported change kind: " + kind);
        if (ch.at("guide").is_string())
            require_direct_id(ch.at("guide"), "change.guide");
        else if (!(v2 && inline_guide_kind(kind)))
            throw DirectError(2, "INVALID_INPUT",
                              "change.guide must be a registered guide id unless the kind is "
                              "vector, mesh_warp, adjust or repair in the 0.2.0 contract");
        else {
            validate_inline_guide(kind, ch.at("guide"));
            total_inline_guide_bytes += canonical_json(ch.at("guide")).size();
            if (total_inline_guide_bytes > (2u << 20))
                throw DirectError(3, "SVG_COMPLEXITY_LIMIT",
                                  "total inline guides exceed 2 MiB limit");
        }
        if (ch.contains("material"))
            require_direct_id(ch.at("material"), "change.material");
        if (ch.contains("id"))
            require_direct_id(ch.at("id"), "change.id");
        if (ch.contains("mask"))
            require_direct_id(ch.at("mask"), "change.mask");
    }

    if (!draft_phase) {
        const auto &cand_n = req.at("candidates");
        if (!cand_n.is_number_integer() || cand_n.get<int64_t>() < 1 ||
            cand_n.get<int64_t>() > 4)
            throw DirectError(2, "INVALID_INPUT", "candidates must be integer 1..4");
    } else if (req.contains("variant")) {
        const auto &v = req.at("variant");
        if (!v.is_number_integer() || v.get<int64_t>() < 0 || v.get<int64_t>() > 3)
            throw DirectError(2, "INVALID_INPUT", "variant must be an integer in 0..3");
    }

    const auto &out = req.at("output");
    const bool v4 = request_is_v4(req);
    check_allowed_fields(out,
                         v4 ? initializer_list<string_view>{"format", "precision", "privacy", "order"}
                            : initializer_list<string_view>{"format", "precision", "privacy"},
                         "output");
    if (!out.contains("format") || (!v4 && (!out.contains("precision") || !out.contains("privacy"))))
        throw DirectError(2, "INVALID_INPUT", "output requires format, precision, and privacy");
    const string fmt = out.at("format").is_string() ? out.at("format").get<string>() : "";
    const string prec = out.contains("precision")
                            ? (out.at("precision").is_string() ? out.at("precision").get<string>() : "")
                            : string("srgb8-derived");
    const string priv = out.contains("privacy")
                            ? (out.at("privacy").is_string() ? out.at("privacy").get<string>() : "")
                            : string("clean");
    if (fmt != "svg" && fmt != "svgz" && fmt != "png")
        throw DirectError(2, "INVALID_INPUT", "invalid output.format");
    if (prec != "srgb8-exact" && prec != "srgb8-derived" && prec != "native" &&
        (v4 || prec != "vector"))
        throw DirectError(2, "INVALID_INPUT", "invalid output.precision");
    if (priv != "clean" && priv != "redacted")
        throw DirectError(2, "INVALID_INPUT", "invalid output.privacy");
    if (out.contains("order") &&
        (!out.at("order").is_string() || (out.at("order") != "color" && out.at("order") != "bands")))
        throw DirectError(2, "INVALID_INPUT", "output.order must be color or bands");
    if (req.contains("preview")) {
        if (!v2)
            throw DirectError(2, "INVALID_INPUT", "preview requires pixelweave/direct-edit/0.2");
        validate_preview_block(req.at("preview"));
    }
    return v2;
}

void load_surface_guide(const J &g, SurfaceParams &sp, const string &mat_override) {
    auto read_pts = [](const J &arr) -> vector<studio::Point> {
        vector<studio::Point> pts;
        if (!arr.is_array())
            return pts;
        for (const auto &p : arr)
            if (p.is_array() && p.size() == 2 && p[0].is_number() && p[1].is_number())
                pts.push_back({p[0].get<double>(), p[1].get<double>()});
        return pts;
    };
    if (!mat_override.empty())
        sp.material = mat_override;
    if (g.contains("material") && g.at("material").is_string())
        sp.material = g.at("material").get<string>();
    if (g.contains("curve") && g.at("curve").is_array())
        sp.lip_gap_curve = read_pts(g.at("curve"));
    if (g.contains("lipGapCurve"))
        sp.lip_gap_curve = read_pts(g.at("lipGapCurve"));
    if (g.contains("centerline"))
        sp.centerline = read_pts(g.at("centerline"));
    if (g.contains("contactCurve"))
        sp.contact_curve = read_pts(g.at("contactCurve"));
    if (g.contains("foregroundCurve"))
        sp.foreground_curve = read_pts(g.at("foregroundCurve"));
    if (g.contains("widthProfile") && g.at("widthProfile").is_array()) {
        sp.width_profile.clear();
        for (const auto &v : g.at("widthProfile"))
            if (v.is_number())
                sp.width_profile.push_back(v.get<double>());
    }
    if (g.contains("elevationProfile") && g.at("elevationProfile").is_array()) {
        sp.elevation_profile.clear();
        for (const auto &v : g.at("elevationProfile"))
            if (v.is_number())
                sp.elevation_profile.push_back(v.get<double>());
    }
    if (g.contains("widthPx") && g.at("widthPx").is_number())
        sp.lip_gap_width_px = g.at("widthPx").get<double>();
    if (g.contains("cavityDepth") && g.at("cavityDepth").is_number())
        sp.cavity_darkening = g.at("cavityDepth").get<double>();
    if (g.contains("lowerLipShiftPx") && g.at("lowerLipShiftPx").is_number())
        sp.lower_lip_shift_px = g.at("lowerLipShiftPx").get<double>();
    if (g.contains("thicknessPx") && g.at("thicknessPx").is_number())
        sp.thickness_px = g.at("thicknessPx").get<double>();
    if (g.contains("grooveDepth") && g.at("grooveDepth").is_number())
        sp.groove_depth = g.at("grooveDepth").get<double>();
    if (g.contains("wetness") && g.at("wetness").is_number())
        sp.wetness = g.at("wetness").get<double>();
    if (g.contains("roughness") && g.at("roughness").is_number())
        sp.roughness = g.at("roughness").get<double>();
    if (g.contains("shadowStrength") && g.at("shadowStrength").is_number())
        sp.shadow_strength = g.at("shadowStrength").get<double>();
    if (g.contains("matchCamera") && g.at("matchCamera").is_boolean())
        sp.match_camera = g.at("matchCamera").get<bool>();
    if (g.contains("seed") && g.at("seed").is_number_unsigned())
        sp.seed = g.at("seed").get<uint32_t>();
    if (g.contains("baseColor") && g.at("baseColor").is_array() && g.at("baseColor").size() == 3) {
        sp.has_base_color = true;
        for (int k = 0; k < 3; ++k)
            sp.base_color_srgb[k] = float(g.at("baseColor")[k].get<double>()) / 255.0f;
    }
    if (g.contains("lightDir") && g.at("lightDir").is_array() && g.at("lightDir").size() == 3) {
        sp.has_light_dir = true;
        float lx = float(g.at("lightDir")[0].get<double>());
        float ly = float(g.at("lightDir")[1].get<double>());
        float lz = float(g.at("lightDir")[2].get<double>());
        float n = sqrtf(lx * lx + ly * ly + lz * lz);
        if (n > 1e-6f)
            sp.light_dir = {lx / n, ly / n, lz / n};
    }
}

vector<array<double, 2>> read_points(const J &arr) {
    vector<array<double, 2>> pts;
    if (!arr.is_array())
        return pts;
    for (const auto &p : arr)
        if (p.is_array() && p.size() == 2 && p.at(0).is_number() && p.at(1).is_number() &&
            isfinite(p.at(0).get<double>()) && isfinite(p.at(1).get<double>()))
            pts.push_back({p.at(0).get<double>(), p.at(1).get<double>()});
    return pts;
}

vector<double> read_numbers(const J &arr) {
    vector<double> out;
    if (!arr.is_array())
        return out;
    for (const auto &v : arr)
        if (v.is_number() && isfinite(v.get<double>()))
            out.push_back(v.get<double>());
    return out;
}

bool step_locks_alpha(const string &kind, const J &g) {
    if (kind == "erase" || kind == "recolor" || kind == "pixel_patch")
        return g.value("lockAlpha", false);
    if (kind == "vector" || kind == "adjust" || kind == "mesh_warp" || kind == "repair" ||
        kind == "diffusion_curves" || kind == "sculpt" || kind == "texture_transfer")
        return g.value("lockAlpha", true);
    return true;
}

vpaint::VectorGuide load_vector_guide(const J &g) {
    vpaint::VectorGuide guide;
    if (!g.contains("svg") || !g.at("svg").is_string())
        throw DirectError(2, "INVALID_INPUT",
                          "vector guide requires an inline svg document (elements lists are not "
                          "supported yet)");
    guide.svg = g.at("svg").get<string>();
    const string blend = g.value("blendMode", string("normal"));
    if (blend == "multiply")
        guide.blend = vpaint::BlendMode::Multiply;
    else if (blend == "soft-light")
        guide.blend = vpaint::BlendMode::SoftLight;
    else if (blend == "preserve-luma")
        guide.blend = vpaint::BlendMode::PreserveLuma;
    else
        guide.blend = vpaint::BlendMode::Normal;
    guide.opacity = clamp(g.value("opacity", 1.0), 0.0, 1.0);
    guide.feather_px = clamp(g.value("featherPx", 0.0), 0.0, 32.0);
    guide.match_camera = g.value("matchCamera", false);
    guide.lock_alpha = g.value("lockAlpha", true);
    guide.seed = g.value("seed", 1u);
    return guide;
}

vpaint::AdjustGuide load_adjust_guide(const J &g) {
    vpaint::AdjustGuide guide;
    guide.exposure_ev = clamp(g.value("exposureEv", 0.0), -3.0, 3.0);
    guide.temperature = clamp(g.value("temperature", 0.0), -1.0, 1.0);
    guide.tint = clamp(g.value("tint", 0.0), -1.0, 1.0);
    guide.saturation = clamp(g.value("saturation", 1.0), 0.0, 2.0);
    guide.contrast = clamp(g.value("contrast", 1.0), 0.2, 2.5);
    guide.gamma = clamp(g.value("gamma", 1.0), 0.2, 4.0);
    guide.feather_px = clamp(g.value("featherPx", 0.0), 0.0, 64.0);
    guide.lock_alpha = g.value("lockAlpha", true);
    return guide;
}

warp::Mesh load_mesh_guide(const J &g, studio::Rect default_bounds) {
    const string mode = g.at("mode").get<string>();
    if (mode == "grid") {
        warp::GridGuide guide;
        guide.cols = g.value("cols", 2);
        guide.rows = g.value("rows", 2);
        guide.src = read_points(g.at("srcPoints"));
        guide.dst = read_points(g.at("dstPoints"));
        guide.foreshorten_shade = clamp(g.value("foreshortenShade", 0.0), 0.0, 1.0);
        return warp::build_grid(guide);
    }
    if (mode == "handles") {
        validate_mesh_handles_guide(g);
        warp::HandleGuide guide;
        guide.bounds = default_bounds;
        if (g.contains("rect")) {
            const auto &rc = g.at("rect");
            guide.bounds = {rc.at(0).get<int>(), rc.at(1).get<int>(), rc.at(2).get<int>(),
                            rc.at(3).get<int>()};
        }
        guide.cols = g.value("cols", 24);
        guide.rows = g.value("rows", 24);
        guide.foreshorten_shade = clamp(g.value("foreshortenShade", 0.0), 0.0, 1.0);
        if (g.contains("pins")) {
            for (const auto &pv : g.at("pins")) {
                warp::PinPoint pt;
                if (pv.is_array()) {
                    pt.at = {pv.at(0).get<double>(), pv.at(1).get<double>()};
                } else {
                    if (pv.contains("at"))
                        pt.at = {pv.at("at").at(0).get<double>(), pv.at("at").at(1).get<double>()};
                    else
                        pt.at = {pv.at("x").get<double>(), pv.at("y").get<double>()};
                    if (pv.contains("radius"))
                        pt.radius = pv.at("radius").get<double>();
                }
                guide.pins.push_back(pt);
            }
        }
        for (const auto &hv : g.at("handles")) {
            warp::PushHandle h;
            h.at = {hv.at("at").at(0).get<double>(), hv.at("at").at(1).get<double>()};
            h.mode = hv.value("mode", string("push"));
            if (hv.contains("delta"))
                h.delta = {hv.at("delta").at(0).get<double>(), hv.at("delta").at(1).get<double>()};
            if (hv.contains("strength"))
                h.strength = hv.at("strength").get<double>();
            if (hv.contains("radius"))
                h.radius = hv.at("radius").get<double>();
            guide.handles.push_back(std::move(h));
        }
        return warp::build_handles(guide);
    }
    warp::RibbonGuide guide;
    guide.src_center = read_points(g.at("srcCenterline"));
    guide.dst_center = read_points(g.at("dstCenterline"));
    if (g.contains("srcWidths"))
        guide.src_widths = read_numbers(g.at("srcWidths"));
    if (g.contains("dstWidths"))
        guide.dst_widths = read_numbers(g.at("dstWidths"));
    guide.nu = g.value("nu", 48);
    guide.nv = g.value("nv", 16);
    guide.foreshorten_shade = clamp(g.value("foreshortenShade", 0.0), 0.0, 1.0);
    return warp::build_ribbon(guide);
}

// ROI WorkWindow localization helpers
studio::Rect rect_union(studio::Rect a, studio::Rect b) {
    if (a.w <= 0 || a.h <= 0)
        return b;
    if (b.w <= 0 || b.h <= 0)
        return a;
    int x0 = min(a.x, b.x), y0 = min(a.y, b.y);
    int x1 = max(a.x + a.w, b.x + b.w), y1 = max(a.y + a.h, b.y + b.h);
    return {x0, y0, x1 - x0, y1 - y0};
}

studio::Rect pad_clip(studio::Rect r, int px, int py, int cw, int ch) {
    int x0 = max(0, r.x - px), y0 = max(0, r.y - py);
    int x1 = min(cw, r.x + r.w + px), y1 = min(ch, r.y + r.h + py);
    return {x0, y0, max(0, x1 - x0), max(0, y1 - y0)};
}

WorkWindow compute_work_window(const J &request, const vector<pair<string, J>> &change_guides,
                               studio::Rect bounds, studio::Rect preview_roi, bool want_steps,
                               int cw, int ch) {
    const studio::Rect full{0, 0, cw, ch};
    studio::Rect wr = pad_clip(bounds, 96, 96, cw, ch);
    if (want_steps && preview_roi.w > 0 && preview_roi.h > 0)
        wr = rect_union(wr, preview_roi.intersect(full));

    for (size_t k = 0; k < request.at("changes").size(); ++k) {
        const string kind = request.at("changes")[k].at("kind").get<string>();
        const J &g = change_guides[k].second;
        if (kind == "repair" || kind == "shape" || kind == "synthesize" || kind == "integrate" ||
            kind == "vector")
            return {full, false};
        if (kind == "texture_transfer") {
            if (!g.contains("donorRect") || !g.at("donorRect").is_array() ||
                g.at("donorRect").size() != 4 || !g.at("donorRect").at(0).is_number_integer() ||
                !g.at("donorRect").at(1).is_number_integer() ||
                !g.at("donorRect").at(2).is_number_integer() ||
                !g.at("donorRect").at(3).is_number_integer())
                return {full, false};
            studio::Rect dr{g.at("donorRect").at(0).get<int>(), g.at("donorRect").at(1).get<int>(),
                            g.at("donorRect").at(2).get<int>(), g.at("donorRect").at(3).get<int>()};
            wr = rect_union(wr, dr.intersect(full));
        } else if (kind == "warp") {
            int pdx = int(ceil(fabs(g.value("dx", 0.0)) * 1.4)) + 4;
            int pdy = int(ceil(fabs(g.value("dy", 0.0)) * 1.4)) + 4;
            wr = rect_union(wr, pad_clip(bounds, pdx, pdy, cw, ch));
        } else if (kind == "mesh_warp") {
            try {
                auto mesh = load_mesh_guide(g, bounds);
                double sx0 = 1e9, sy0 = 1e9, sx1 = -1e9, sy1 = -1e9;
                for (const auto &p : mesh.src) {
                    sx0 = min(sx0, p[0]);
                    sy0 = min(sy0, p[1]);
                    sx1 = max(sx1, p[0]);
                    sy1 = max(sy1, p[1]);
                }
                double dx0 = 1e9, dy0 = 1e9, dx1 = -1e9, dy1 = -1e9;
                for (const auto &p : mesh.dst) {
                    dx0 = min(dx0, p[0]);
                    dy0 = min(dy0, p[1]);
                    dx1 = max(dx1, p[0]);
                    dy1 = max(dy1, p[1]);
                }
                if (sx1 >= sx0 && sy1 >= sy0) {
                    studio::Rect sr{int(floor(sx0)) - 4, int(floor(sy0)) - 4,
                                    int(ceil(sx1 - floor(sx0))) + 8,
                                    int(ceil(sy1 - floor(sy0))) + 8};
                    wr = rect_union(wr, sr.intersect(full));
                }
                if (dx1 >= dx0 && dy1 >= dy0) {
                    studio::Rect dr{int(floor(dx0)) - 16, int(floor(dy0)) - 16,
                                    int(ceil(dx1 - floor(dx0))) + 32,
                                    int(ceil(dy1 - floor(dy0))) + 32};
                    wr = rect_union(wr, dr.intersect(full));
                }
            } catch (...) {
                return {full, false};
            }
        }
    }
    wr = wr.intersect(full);
    if (wr.w <= 0 || wr.h <= 0 || (wr.x == 0 && wr.y == 0 && wr.w == cw && wr.h == ch))
        return {full, false};
    if (uint64_t(wr.w) * uint64_t(wr.h) * 10u > uint64_t(cw) * uint64_t(ch) * 6u)
        return {full, false};
    return {wr, true};
}

vector<uint8_t> slice_mask(const vector<uint8_t> &full, int full_w, studio::Rect r) {
    if (full.empty())
        return {};
    vector<uint8_t> out(size_t(r.w) * size_t(r.h), 0);
    for (int y = 0; y < r.h; ++y)
        copy_n(full.data() + size_t(r.y + y) * size_t(full_w) + size_t(r.x), size_t(r.w),
               out.data() + size_t(y) * size_t(r.w));
    return out;
}

J translate_guide_coords(const string &kind, const J &g, int ox, int oy) {
    if (ox == 0 && oy == 0)
        return g;
    J out = g;
    if (kind == "pixel_patch") {
        if (out.contains("rect") && out.at("rect").is_array() && out.at("rect").size() == 4) {
            out["rect"][0] = out["rect"][0].get<int>() - ox;
            out["rect"][1] = out["rect"][1].get<int>() - oy;
        }
        if (out.contains("pixels") && out.at("pixels").is_array()) {
            for (auto &e : out["pixels"]) {
                e["x"] = e["x"].get<int>() - ox;
                e["y"] = e["y"].get<int>() - oy;
            }
        }
    } else if (kind == "diffusion_curves") {
        if (out.contains("curves") && out.at("curves").is_array()) {
            for (auto &c : out["curves"])
                if (c.contains("points") && c.at("points").is_array())
                    for (auto &pt : c["points"]) {
                        pt[0] = pt[0].get<double>() - double(ox);
                        pt[1] = pt[1].get<double>() - double(oy);
                    }
        }
    } else if (kind == "sculpt") {
        if (out.contains("shapes") && out.at("shapes").is_array()) {
            for (auto &sh : out["shapes"])
                if (sh.contains("points") && sh.at("points").is_array())
                    for (auto &pt : sh["points"]) {
                        pt[0] = pt[0].get<double>() - double(ox);
                        pt[1] = pt[1].get<double>() - double(oy);
                    }
        }
    } else if (kind == "texture_transfer") {
        if (out.contains("donorRect") && out.at("donorRect").is_array() &&
            out.at("donorRect").size() == 4) {
            out["donorRect"][0] = out["donorRect"][0].get<int>() - ox;
            out["donorRect"][1] = out["donorRect"][1].get<int>() - oy;
        }
    }
    return out;
}

Raster build_context_thumbnail(const Raster &src, studio::Rect roi) {
    const int max_side = 640;
    const int long_edge = max(src.w, src.h);
    const double scale = (long_edge > max_side) ? (double(max_side) / double(long_edge)) : 1.0;
    const int tw = max(1, int(lround(src.w * scale)));
    const int th = max(1, int(lround(src.h * scale)));
    Raster out{tw, th, 8, false, vector<Sample>(size_t(tw) * size_t(th))};
    for (int y = 0; y < th; ++y) {
        int sy = clamp(int(floor((double(y) + 0.5) / scale)), 0, src.h - 1);
        for (int x = 0; x < tw; ++x) {
            int sx = clamp(int(floor((double(x) + 0.5) / scale)), 0, src.w - 1);
            out.data[size_t(y) * size_t(tw) + size_t(x)] =
                src.data[size_t(sy) * size_t(src.w) + size_t(sx)];
        }
    }
    // Draw crisp 1px bright red ROI highlight box.
    const int rx0 = clamp(int(floor(roi.x * scale)), 0, tw - 1);
    const int ry0 = clamp(int(floor(roi.y * scale)), 0, th - 1);
    const int rx1 = clamp(int(ceil((roi.x + roi.w) * scale)) - 1, rx0, tw - 1);
    const int ry1 = clamp(int(ceil((roi.y + roi.h) * scale)) - 1, ry0, th - 1);
    const Sample red{255 * 257, 32 * 257, 32 * 257, 65535};
    for (int x = rx0; x <= rx1; ++x) {
        out.data[size_t(ry0) * size_t(tw) + size_t(x)] = red;
        out.data[size_t(ry1) * size_t(tw) + size_t(x)] = red;
    }
    for (int y = ry0; y <= ry1; ++y) {
        out.data[size_t(y) * size_t(tw) + size_t(rx0)] = red;
        out.data[size_t(y) * size_t(tw) + size_t(rx1)] = red;
    }
    return out;
}

Raster build_compare_roi_image(const Raster &base_crop, const Raster &cand_crop, int min_zoom,
                               int &zoom_out) {
    int c_zoom = max(min_zoom, 4);
    while (c_zoom > 1 && (base_crop.w * 2 * c_zoom > 1600 || base_crop.h * c_zoom > 1600))
        --c_zoom;
    zoom_out = c_zoom;
    Raster zl = zoom_raster(base_crop, c_zoom);
    Raster zr = zoom_raster(cand_crop, c_zoom);
    const int sep = 2;
    Raster cmp{zl.w + sep + zr.w, max(zl.h, zr.h), 8, false,
               vector<Sample>(size_t(zl.w + sep + zr.w) * size_t(max(zl.h, zr.h)),
                              Sample{56540, 56540, 56540, 65535})};
    for (int y = 0; y < zl.h; ++y)
        for (int x = 0; x < zl.w; ++x)
            cmp.data[size_t(y) * size_t(cmp.w) + size_t(x)] =
                zl.data[size_t(y) * size_t(zl.w) + size_t(x)];
    for (int y = 0; y < zr.h; ++y)
        for (int x = 0; x < zr.w; ++x)
            cmp.data[size_t(y) * size_t(cmp.w) + size_t(zl.w + sep + x)] =
                zr.data[size_t(y) * size_t(zr.w) + size_t(x)];
    return cmp;
}

Raster make_counterfactual_base(const Raster &base_master, const vector<uint8_t> &sensitive_mask,
                                int pat) {
    Raster cf_base = base_master;
    uint32_t st_rng = 7729u + uint32_t(pat * 1009);
    const size_t w = size_t(base_master.w);
    for (size_t i = 0; i < base_master.data.size(); ++i) {
        if (!sensitive_mask[i])
            continue;
        st_rng = 1664525u * st_rng + 1013904223u;
        bool chk = (((i % w) / 4) + ((i / w) / 4)) % 2;
        for (int c = 0; c < 3; ++c) {
            bool hi = pat == 0 ? false : pat == 1 ? true : (chk != ((st_rng >> (c + 12)) & 1u));
            cf_base.data[i][c] = hi ? 65535 : 0;
        }
        cf_base.data[i][3] = 65535;
    }
    return cf_base;
}

J encode_preview_artifact(const string &name, const Raster &img, const fs::path &preview_dir,
                          Staging *preview_stage, bool inline_img, size_t max_bytes,
                          int zoom_meta) {
    string png = studio::encode_png(strip_hidden_rgb(img));
    if (!preview_dir.empty() && preview_stage)
        save(preview_stage->path() / (name + ".png"), png, false);
    J entry = {{"name", name}, {"mimeType", "image/png"}, {"width", img.w},
               {"height", img.h}, {"bytes", png.size()}};
    if (zoom_meta > 0)
        entry["zoom"] = zoom_meta;
    if (inline_img) {
        if (png.size() <= max_bytes)
            entry["data"] = base64_png(png);
        else
            entry["omitted"] = "png exceeds preview.maxImageBytes";
    }
    return entry;
}

void dilate_sensitive_mask(const Raster &sens_raster, int margin_px, int w, int h,
                           const vector<uint8_t> &write_mask, vector<uint8_t> &sensitive_mask,
                           vector<uint8_t> &blocked_read) {
    sensitive_mask.assign(size_t(w) * size_t(h), 0);
    size_t sens_count = 0;
    for (int y = 0; y < h; ++y) {
        for (int x = 0; x < w; ++x) {
            if (studio::coverage(sens_raster.at(x, y)) <= 0)
                continue;
            int y0 = max(0, y - margin_px), y1 = min(h - 1, y + margin_px);
            int x0 = max(0, x - margin_px), x1 = min(w - 1, x + margin_px);
            for (int dy = y0; dy <= y1; ++dy)
                for (int dx = x0; dx <= x1; ++dx) {
                    size_t idx = size_t(dy) * size_t(w) + size_t(dx);
                    if (!sensitive_mask[idx]) {
                        sensitive_mask[idx] = 1;
                        blocked_read[idx] = 1;
                        ++sens_count;
                    }
                    if (!write_mask[idx])
                        throw DirectError(3, "PRIVACY_UNPROVEN",
                                          "sensitive region + margin extends outside write mask W",
                                          {{"x", dx}, {"y", dy}});
                }
        }
    }
    if (sens_count == 0)
        throw DirectError(3, "PRIVACY_UNPROVEN", "empty sensitiveMask");
}

} // namespace detail

} // namespace pw::direct
