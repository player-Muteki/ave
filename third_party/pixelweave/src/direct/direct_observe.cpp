#include "direct_internal.hpp"
#include "camera_match.hpp"
#include "observe_geom.hpp"
#include <glib.h>

namespace pw::direct {
using namespace std;
using namespace detail;
using studio::J;
using studio::Raster;
using studio::Sample;

namespace detail {

Raster to_srgb8_raster(const Raster &src, bool allow_lossy, size_t &quantized_out) {
    quantized_out = 0;
    Raster out{src.w, src.h, 8, false, src.data};
    for (size_t i = 0; i < out.data.size(); ++i) {
        auto &s = out.data[i];
        Sample rt{};
        for (int k = 0; k < 4; ++k) {
            bool transfer = src.linear && k < 3;
            s[k] = transfer ? to_srgb16(s[k]) : byte_sample(s[k]);
            rt[k] = transfer ? to_linear16(s[k]) : s[k];
        }
        if (rt != src.data[i]) {
            ++quantized_out;
            if (!allow_lossy) {
                throw DirectError(3, "LOSSY_TARGET",
                                  "master precision cannot be represented losslessly as srgb8-exact; "
                                  "use native PNG or explicit srgb8-derived",
                                  {{"x", int(i % size_t(out.w))}, {"y", int(i / size_t(out.w))}});
            }
        }
    }
    return out;
}

Image raster_to_image_clean(const Raster &r) {
    Image im{r.w, r.h, Pixels(r.data.size(), 0)};
    for (size_t i = 0; i < r.data.size(); ++i) {
        auto s = r.data[i];
        unsigned a = unsigned(s[3]) / 257u;
        if (!a) {
            im.pixels[i] = 0;
        } else {
            im.pixels[i] = (a << 24) | ((unsigned(s[0]) / 257u) << 16) |
                           ((unsigned(s[1]) / 257u) << 8) | (unsigned(s[2]) / 257u);
        }
    }
    return im;
}

Raster image_to_srgb8_raster(const Image &im) {
    Raster r{im.w, im.h, 8, false, vector<Sample>(im.pixels.size())};
    for (size_t i = 0; i < im.pixels.size(); ++i) {
        Color c = im.pixels[i];
        unsigned a = (c >> 24) & 255u;
        if (!a) {
            r.data[i] = {0, 0, 0, 0};
        } else {
            r.data[i] = {uint16_t(((c >> 16) & 255u) * 257u), uint16_t(((c >> 8) & 255u) * 257u),
                         uint16_t((c & 255u) * 257u), uint16_t(a * 257u)};
        }
    }
    return r;
}

Raster strip_hidden_rgb(const Raster &src) {
    Raster clean = src;
    for (auto &s : clean.data)
        if (s[3] == 0)
            s[0] = s[1] = s[2] = 0;
    return clean;
}

string encode_master_png(const Raster &r) {
    auto bytes = studio::encode_png(r);
    auto back = studio::decode_png(bytes);
    if (back.w != r.w || back.h != r.h || back.depth != r.depth || back.linear != r.linear ||
        back.data != r.data)
        throw DirectError(3, "LOSSY_TARGET", "master PNG roundtrip altered samples");
    return bytes;
}

void checked_write_exclusive(const fs::path &file, const string &bytes) {
    save(file, bytes, false, [&](const fs::path &tmp) {
        if (studio::read_file(tmp, delivery::byte_limit) != bytes)
            throw DirectError(1, "DELIVERY_FAILED", "written blob failed readback verification");
    });
}

void checked_write_replace(const fs::path &file, const string &bytes) {
    save(file, bytes, true, [&](const fs::path &tmp) {
        if (studio::read_file(tmp, delivery::byte_limit) != bytes)
            throw DirectError(1, "DELIVERY_FAILED", "written file failed readback verification");
    });
}

string format_alias(size_t index) {
    string s = to_string(index);
    if (s.size() < 2)
        s = "0" + s;
    return "r" + s;
}

string target_id(const fs::path &p) {
    return p.empty() ? "" : studio::hash(fs::absolute(p).lexically_normal().generic_string());
}

void require_direct_id(const J &val, const string &field_name) {
    if (!val.is_string() || !valid_direct_id(val.get_ref<const string &>()))
        throw DirectError(2, "INVALID_INPUT", "invalid identifier in " + field_name);
}

void check_allowed_fields(const J &obj, initializer_list<string_view> allowed,
                          const string &context) {
    if (!obj.is_object())
        throw DirectError(2, "INVALID_INPUT", context + " must be an object");
    for (const auto &it : obj.items()) {
        bool ok = false;
        for (auto k : allowed)
            if (k == it.key()) {
                ok = true;
                break;
            }
        if (!ok) {
            if (it.key() == "approved")
                throw DirectError(3, "APPROVAL_MISMATCH",
                                  "client cannot supply approved=true; host decisionRef required");
            if (it.key() == "overlay" || it.key() == "mode" || it.key() == "direct" ||
                it.key() == "markup")
                throw DirectError(2, "INVALID_INPUT",
                                  "legacy or forbidden field rejected in 0.1.9 direct-edit: " +
                                      it.key());
            J af = J::array();
            for (auto k : allowed)
                af.push_back(string(k));
            throw DirectError(2, "INVALID_INPUT", "unknown field in " + context + ": " + it.key(),
                              {{"allowedFields", std::move(af)}});
        }
    }
}

void validate_base(const J &base) {
    check_allowed_fields(base, {"project", "revision", "epoch"}, "base");
    if (!base.contains("project") || !base.contains("revision") || !base.contains("epoch"))
        throw DirectError(2, "INVALID_INPUT", "base requires project, revision, and epoch");
    require_direct_id(base.at("project"), "base.project");
    require_direct_id(base.at("revision"), "base.revision");
    const auto &ep = base.at("epoch");
    if (!ep.is_number_integer() || ep.get<int64_t>() < 0 ||
        ep.get<int64_t>() > 9007199254740991LL)
        throw DirectError(2, "INVALID_INPUT", "base.epoch must be a non-negative integer");
}

bool request_is_v4(const J &req) {
    return req.is_object() && req.contains("schema") && req.at("schema").is_string() &&
           req.at("schema").get_ref<const string &>() == kDirectSchema4;
}

bool request_is_v2(const J &req) {
    if (!req.contains("schema") || !req.at("schema").is_string())
        throw DirectError(2, "INVALID_INPUT", "request requires a schema string");
    const auto &s = req.at("schema").get_ref<const string &>();
    if (s == kDirectSchema4 || s == kDirectSchema3 || s == kDirectSchema2)
        return true;
    if (s == kDirectSchema)
        return false;
    throw DirectError(
        2, "INVALID_INPUT",
        "unsupported schema (expected pixelweave/direct-edit/0.4, 0.3, 0.2, or 0.1-draft.1)");
}

string report_schema_for_req(const J &req) {
    if (req.is_object() && req.contains("schema") && req.at("schema").is_string()) {
        const auto &s = req.at("schema").get_ref<const string &>();
        if (s == kDirectSchema4)
            return kDirectReportSchema4;
        if (s == kDirectSchema3)
            return kDirectReportSchema3;
        if (s == kDirectSchema2)
            return kDirectReportSchema2;
    }
    return kDirectReportSchema;
}

bool draft_marker_exists(const fs::path &root, const string &request_id) {
    error_code ec;
    return fs::is_regular_file(root / "drafts" / (request_id + ".json"), ec);
}

Raster crop_raster(const Raster &src, studio::Rect r) {
    studio::Rect clip = r.intersect(src.bounds());
    if (clip.w <= 0 || clip.h <= 0)
        return Raster{0, 0, src.depth, src.linear, {}};
    Raster out{clip.w, clip.h, src.depth, src.linear, {}};
    out.data.reserve(size_t(clip.w) * size_t(clip.h));
    for (int y = clip.y; y < clip.y + clip.h; ++y)
        for (int x = clip.x; x < clip.x + clip.w; ++x)
            out.data.push_back(src.data[size_t(y) * size_t(src.w) + size_t(x)]);
    return out;
}

Raster zoom_raster(const Raster &src, int zoom) {
    if (zoom <= 1 || src.w <= 0 || src.h <= 0)
        return src;
    Raster out{src.w * zoom, src.h * zoom, src.depth, src.linear, {}};
    out.data.reserve(size_t(out.w) * size_t(out.h));
    for (int y = 0; y < out.h; ++y)
        for (int x = 0; x < out.w; ++x)
            out.data.push_back(src.data[size_t(y / zoom) * size_t(src.w) + size_t(x / zoom)]);
    return out;
}

string base64_png(const string &bytes) {
    gchar *encoded =
        g_base64_encode(reinterpret_cast<const guchar *>(bytes.data()), bytes.size());
    string out = encoded ? encoded : "";
    g_free(encoded);
    return out;
}

} // namespace detail

J DirectProject::describe(bool include_history) const {
    auto info = load_revision_doc(current_sha());
    J heads = J::object();
    for (const auto &[bname, b] : branches_) {
        heads[bname] = {{"revision", sha_to_alias_.at(b.current)},
                        {"revisionHash", b.current},
                        {"redoDepth", b.redo.size()}};
    }
    J out = {{"schema", kDirectReportSchema},
             {"status", "ok"},
             {"publicReady", false},
             {"project", project_name_},
             {"projectId", project_id_},
             {"docClass", doc_class_},
             {"branch", active_branch_},
             {"branches", heads},
             {"revision", current_alias()},
             {"revisionHash", current_sha()},
             {"epoch", epoch()},
             {"width", width_},
             {"height", height_},
             {"sourceFormat", source_format_},
             {"sourceSha256", original_blob_},
             {"migrated", migrated_},
             {"derivedLossy", derived_lossy_},
             {"masks", masks_},
             {"guides", guides_},
             {"revisionCount", revisions_.size()},
             {"canUndo", !parents_.at(current_sha()).empty()},
             {"canRedo", !branches_.at(active_branch_).redo.empty()},
             {"pixels", info.at("pixels")},
             {"vectorRootSha256", info.at("vectorRoot")}};
    if (include_history) {
        J vers = J::array();
        for (const auto &rsha : revisions_) {
            auto rdoc = load_revision_doc(rsha);
            rdoc["revisionHash"] = rsha;
            vers.push_back(std::move(rdoc));
        }
        out["versions"] = std::move(vers);
    }
    return out;
}

J DirectProject::observe(const J &options, const fs::path &preview_dir) const {
    const string cur_sha = current_sha();
    auto rev_doc = load_revision_doc(cur_sha);
    auto master = reconstruct_master(cur_sha);
    J report = {{"schema", kDirectReportSchema},
                {"status", "observed"},
                {"publicReady", false},
                {"project", project_name_},
                {"projectId", project_id_},
                {"docClass", doc_class_},
                {"revision", current_alias()},
                {"revisionHash", cur_sha},
                {"epoch", epoch()},
                {"width", width_},
                {"height", height_},
                {"pixels", workspace::pixel_id(master)},
                {"masks", masks_},
                {"guides", guides_}};

    // Fast-path: read cached spanCount/tileSize from revision manifest to avoid parsing a 35 MiB
    // vectorRoot on every observe call; fall back to parse_standalone for legacy revisions.
    if (rev_doc.contains("spanCount") && rev_doc.at("spanCount").is_number_unsigned()) {
        report["spanCount"] = rev_doc.at("spanCount");
        report["tileSize"] = rev_doc.value("tileSize", 64);
    } else {
        delivery::SpanIndex idx;
        if (delivery::SpanIndex::parse_standalone(load_vector_root(cur_sha), idx, 64)) {
            report["spanCount"] = idx.span_count();
            report["tileSize"] = idx.tile_size();
        }
    }

    // 2.0+ read-out: ROI colour/lighting/camera metrics, geometry, pixelValues, and inline crop.
    if (options.contains("view") && options.at("view").is_object()) {
        const J &view = options.at("view");
        studio::Rect crop = master.bounds();
        if (view.contains("crop") && view.at("crop").is_array() && view.at("crop").size() == 4) {
            crop = {view.at("crop")[0].get<int>(), view.at("crop")[1].get<int>(),
                    view.at("crop")[2].get<int>(), view.at("crop")[3].get<int>()};
            crop = crop.intersect(master.bounds());
        }
        if (view.value("sampleMetrics", false) && crop.w > 0 && crop.h > 0) {
            auto stats = camera::roi_stats(master, crop, {}, 8);
            camera::SceneStats scene;
            camera::estimate_region_stats(master, crop, {}, scene);
            auto tri = [](const std::array<double, 3> &c) {
                return J::array({c[0], c[1], c[2]});
            };
            J palette = J::array();
            for (const auto &entry : stats.palette)
                palette.push_back(J::array({entry[0], entry[1], entry[2]}));
            report["metrics"] = {
                {"roi", J::array({crop.x, crop.y, crop.w, crop.h})},
                {"colorStats",
                 {{"pixels", stats.pixel_count},
                  {"meanRgb", tri(stats.mean)},
                  {"medianRgb", tri(stats.median)},
                  {"p10Rgb", tri(stats.p10)},
                  {"p90Rgb", tri(stats.p90)},
                  {"palette", palette}}},
                {"lighting",
                 {{"estimatedLightDir", J::array({scene.light_dir[0], scene.light_dir[1],
                                                  scene.light_dir[2]})}}},
                {"camera",
                 {{"estimatedPsfSigma", scene.psf_sigma},
                  {"estimatedNoiseSigma", scene.noise_sigma}}}};
        }
        if (view.value("returnInlineImage", false) && crop.w > 0 && crop.h > 0) {
            int zoom = 4;
            if (view.contains("zoom")) {
                const auto &zv = view.at("zoom");
                if (!zv.is_number_integer() || zv.get<int64_t>() < 1 || zv.get<int64_t>() > 16)
                    throw DirectError(2, "INVALID_INPUT", "view.zoom must be an integer in 1..16");
                zoom = zv.get<int>();
            }
            size_t max_img_bytes = 524288;
            if (view.contains("maxImageBytes")) {
                const auto &mv = view.at("maxImageBytes");
                if (!mv.is_number_integer() || mv.get<int64_t>() < 16384 ||
                    mv.get<int64_t>() > 4194304)
                    throw DirectError(2, "INVALID_INPUT",
                                      "view.maxImageBytes must be an integer in 16384..4194304");
                max_img_bytes = size_t(mv.get<int64_t>());
            }
            int grid = 0;
            if (view.contains("grid")) {
                const auto &gv = view.at("grid");
                if (!gv.is_number_integer() || gv.get<int64_t>() < 0 || gv.get<int64_t>() > 4096)
                    throw DirectError(2, "INVALID_INPUT", "view.grid must be an integer in 0..4096");
                grid = gv.get<int>();
            }
            size_t quantized = 0;
            Raster srgb = to_srgb8_raster(master, true, quantized);
            Raster img = zoom_raster(crop_raster(srgb, crop), zoom);
            if (grid > 0) {
                for (int y = 0; y < img.h; ++y) {
                    const bool gy = ((y / zoom + crop.y) % grid == 0) && (y % zoom == 0);
                    for (int x = 0; x < img.w; ++x) {
                        const bool gx = ((x / zoom + crop.x) % grid == 0) && (x % zoom == 0);
                        if (!gx && !gy)
                            continue;
                        auto &s = img.data[size_t(y) * size_t(img.w) + size_t(x)];
                        s[0] = byte_sample(uint16_t((unsigned(s[0]) + 32768u) / 2u));
                        s[1] = byte_sample(uint16_t((unsigned(s[1]) + 65535u) / 2u));
                        s[2] = byte_sample(uint16_t((unsigned(s[2]) + 65535u) / 2u));
                    }
                }
            }
            string png = studio::encode_png(strip_hidden_rgb(img));
            J image_obj = {{"mimeType", "image/png"},
                           {"width", img.w},
                           {"height", img.h},
                           {"bytes", png.size()},
                           {"roi", J::array({crop.x, crop.y, crop.w, crop.h})}};
            if (png.size() <= max_img_bytes) {
                image_obj["data"] = base64_png(png);
            } else {
                image_obj["omitted"] = "png exceeds view.maxImageBytes";
            }
            report["image"] = std::move(image_obj);
        }
        if (view.value("includePixels", false)) {
            studio::Rect proi = crop;
            try {
                // Keep report["pixels"] strictly as the revision SHA-256 digest; export pixel
                // matrix under dedicated "pixelValues" field to eliminate type collision.
                report["pixelValues"] = extract_roi_pixels(master, proi);
            } catch (const invalid_argument &e) {
                throw DirectError(2, "INVALID_INPUT", e.what());
            }
        }
        if (view.value("includeGeometry", false)) {
            vector<uint8_t> gmask;
            const vector<uint8_t> *gmask_ptr = nullptr;
            if (view.contains("mask") && view.at("mask").is_string()) {
                string mn = view.at("mask").get<string>();
                if (!masks_.contains(mn))
                    throw DirectError(5, "RESOURCE_CHANGED", "unregistered view.mask: " + mn);
                Raster mr = studio::decode_png(get_blob(masks_.at(mn)), true);
                gmask.resize(mr.data.size());
                for (size_t i = 0; i < mr.data.size(); ++i)
                    gmask[i] = studio::coverage(mr.data[i]) >= 0.5 ? 1 : 0;
                gmask_ptr = &gmask;
            }
            report["geometry"] = extract_contour_and_skeleton(master, crop, gmask_ptr);
        }
    }

    if (!preview_dir.empty() && options.contains("view") && options.at("view").is_object()) {
        Staging stage(preview_dir);
        size_t quantized = 0;
        Raster srgb = to_srgb8_raster(master, true, quantized);
        save(stage.path() / "base.png", studio::encode_png(strip_hidden_rgb(srgb)), false);
        save(stage.path() / "report.json", report.dump(2) + "\n", false);
        stage.publish();
    }
    return report;
}

} // namespace pw::direct
