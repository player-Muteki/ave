#include "direct_internal.hpp"
#include "camera_match.hpp"
#include "diffusion_curves.hpp"
#include "mesh_warp.hpp"
#include "pixel_patch.hpp"
#include "repair/repair.hpp"
#include "sculpt.hpp"
#include "synthesize.hpp"
#include "vector_paint.hpp"
#include <random>

namespace pw::direct {
using namespace std;
using namespace detail;
using studio::J;
using studio::Raster;
using studio::Sample;

J DirectProject::prepare(const J &request, const fs::path &preview_dir) {
    return edit_impl(request, preview_dir, false);
}

J DirectProject::draft(const J &request, const fs::path &preview_dir) {
    if (!request_is_v2(request))
        throw DirectError(2, "INVALID_INPUT", "phase=draft requires pixelweave/direct-edit/0.2");
    return edit_impl(request, preview_dir, true);
}

J DirectProject::edit_impl(const J &request, const fs::path &preview_dir, bool draft_mode) {
    const bool v2 = validate_edit_request(request, draft_mode);
    const bool v4 = request_is_v4(request);
    const string report_schema = report_schema_for_req(request);
    const string req_id = request.at("requestId").get<string>();
    const string req_canon_hash = canonical_hash(request);

    J existing;
    if (!draft_mode && read_idempotency_record(req_id, existing)) {
        if (existing.at("requestSha256") != req_canon_hash)
            throw DirectError(5, "ID_CONFLICT",
                              "requestId already bound to different request content");
        return existing.at("response");
    }

    const auto &base_ref = request.at("base");
    if (base_ref.at("project") != project_name_)
        throw DirectError(5, "STALE_PARENT", "base.project does not match project");
    string expected_sha = resolve_revision(base_ref.at("revision").get<string>());
    uint64_t expected_epoch = base_ref.at("epoch").get<uint64_t>();
    if (expected_sha != current_sha() || expected_epoch != epoch())
        throw DirectError(5, "STALE_PARENT",
                          "stale parent revision or epoch; re-observe before preparing",
                          {{"currentRevision", current_alias()},
                           {"currentRevisionHash", current_sha()},
                           {"currentEpoch", epoch()},
                           {"hint", "Update base.revision and base.epoch from currentRevision/currentEpoch and retry"}});

    const auto &sel = request.at("selection");
    studio::Rect bounds{sel.at("bounds")[0].get<int>(), sel.at("bounds")[1].get<int>(),
                        sel.at("bounds")[2].get<int>(), sel.at("bounds")[3].get<int>()};
    if (bounds.x + bounds.w > width_ || bounds.y + bounds.h > height_)
        throw DirectError(2, "INVALID_INPUT", "selection.bounds exceeds canvas dimensions");

    J resource_pins = J::object();
    string mask_name = sel.at("mask").get<string>();
    if (!masks_.contains(mask_name))
        throw DirectError(5, "RESOURCE_CHANGED", "unregistered selection mask: " + mask_name);
    resource_pins["mask:" + mask_name] = masks_.at(mask_name);
    auto mask_raster = make_shared<Raster>(studio::decode_png(get_blob(masks_.at(mask_name)), true));

    string protect_name = sel.at("protect").get<string>();
    studio::Asset protect_raster;
    if (protect_name != "none") {
        if (!masks_.contains(protect_name))
            throw DirectError(5, "RESOURCE_CHANGED",
                              "unregistered protect mask: " + protect_name);
        resource_pins["protect:" + protect_name] = masks_.at(protect_name);
        protect_raster =
            make_shared<Raster>(studio::decode_png(get_blob(masks_.at(protect_name)), true));
    }

    vector<pair<string, J>> change_guides;
    vector<string> step_submask(request.at("changes").size());
    for (size_t k = 0; k < request.at("changes").size(); ++k) {
        const auto &ch = request.at("changes")[k];
        const auto &gv = ch.at("guide");
        if (gv.is_string()) {
            const string gname = gv.get<string>();
            if (!guides_.contains(gname))
                throw DirectError(5, "RESOURCE_CHANGED", "unregistered change guide: " + gname);
            resource_pins["guide:" + gname] = guides_.at(gname);
            change_guides.emplace_back(gname, get_json_blob(guides_.at(gname)));
        } else {
            const string payload = canonical_json(gv);
            const string blob = draft_mode ? studio::hash(payload) : put_blob(payload);
            resource_pins["inlineGuide:" + to_string(k)] = blob;
            const string name =
                ch.contains("id") ? ch.at("id").get<string>() : ("inline-" + to_string(k));
            change_guides.emplace_back(name, gv);
        }
        if (ch.contains("mask")) {
            const string sub = ch.at("mask").get<string>();
            if (!masks_.contains(sub))
                throw DirectError(5, "SUBMASK_NOT_REGISTERED",
                                  "unregistered change submask: " + sub);
            resource_pins["submask:" + sub] = masks_.at(sub);
            step_submask[k] = sub;
        }
    }

    const string fmt = request.at("output").at("format").get<string>();
    const string prec = request.at("output").value("precision", string("srgb8-derived"));
    const string priv = request.at("output").value("privacy", string("clean"));
    const string ord_str = request.at("output").value("order", string("color"));
    const Order out_order = (ord_str == "bands") ? Order::bands : Order::color;
    J normalized_output = {{"format", fmt}, {"precision", prec}, {"privacy", priv}};
    if (request.at("output").contains("order") || out_order == Order::bands)
        normalized_output["order"] = ord_str;
    const unsigned cand_count = draft_mode ? 1u : request.at("candidates").get<unsigned>();
    const unsigned draft_variant = draft_mode ? unsigned(request.value("variant", 0)) : 0u;

    const size_t npix = size_t(width_) * size_t(height_);
    vector<uint8_t> write_mask(npix, 0);
    vector<uint8_t> protect_mask(npix, 0);
    size_t write_area = 0;
    for (int y = 0; y < height_; ++y) {
        for (int x = 0; x < width_; ++x) {
            size_t i = size_t(y) * size_t(width_) + size_t(x);
            bool prot = protect_raster && studio::coverage(protect_raster->data[i]) > 0;
            if (prot)
                protect_mask[i] = 1;
            bool in_bounds = x >= bounds.x && x < bounds.x + bounds.w && y >= bounds.y &&
                             y < bounds.y + bounds.h;
            bool in_mask = studio::coverage(mask_raster->data[i]) > 0;
            if (in_bounds && in_mask && !prot) {
                write_mask[i] = 1;
                ++write_area;
            }
        }
    }
    if (write_area == 0)
        throw DirectError(2, "INVALID_INPUT",
                          "effective write region W = bounds ∩ mask - protect is empty");

    vector<vector<uint8_t>> step_masks;
    const bool any_submask = any_of(step_submask.begin(), step_submask.end(),
                                    [](const string &name) { return !name.empty(); });
    if (any_submask) {
        step_masks.resize(step_submask.size());
        for (size_t k = 0; k < step_submask.size(); ++k) {
            if (step_submask[k].empty())
                continue;
            Raster sm = studio::decode_png(get_blob(masks_.at(step_submask[k])), true);
            step_masks[k] = write_mask;
            size_t narrowed = 0;
            for (size_t i = 0; i < npix; ++i) {
                const bool inside = studio::coverage(sm.data[i]) > 0;
                if (!inside || protect_mask[i])
                    step_masks[k][i] = 0;
                narrowed += step_masks[k][i] != 0;
            }
            if (narrowed == 0)
                throw DirectError(2, "INVALID_INPUT",
                                  "changes[" + to_string(k) + "].mask narrows W to an empty region");
        }
    }

    Raster base_master = reconstruct_master(current_sha());

    unique_ptr<Staging> preview_stage;
    fs::path temp_diag_dir;
    if (!preview_dir.empty()) {
        preview_stage = make_unique<Staging>(preview_dir);
    } else if (!draft_mode) {
        random_device rng;
        temp_diag_dir = root_ / "leases" / ("tmp-diag-" + to_string(rng()));
        preview_stage = make_unique<Staging>(temp_diag_dir);
    }

    const bool preview_cfg = v2 && request.contains("preview") && request.at("preview").is_object();
    const J preview_opts = preview_cfg ? request.at("preview") : J::object();
    studio::Rect preview_roi = bounds;
    if (preview_opts.contains("roi")) {
        const auto &r = preview_opts.at("roi");
        preview_roi = {r[0].get<int>(), r[1].get<int>(), r[2].get<int>(), r[3].get<int>()};
    }
    const int preview_zoom = preview_opts.value("zoom", 1);
    const bool preview_inline = preview_opts.value("returnInlineImages", false);
    const bool preview_steps = preview_opts.value("includeStepPreviews", false);
    const bool preview_include_context = preview_opts.value("includeContext", false);
    const bool has_explicit_max_bytes = preview_opts.contains("maxImageBytes");
    const size_t preview_max_bytes = size_t(preview_opts.value("maxImageBytes", 524288));
    const size_t compare_max_bytes =
        has_explicit_max_bytes ? preview_max_bytes : size_t(1572864); // 1.5 MiB default
    J previews_out = J::array();
    auto emit_preview = [&](const string &name, const Raster &img) {
        if (img.w > 0 && img.h > 0)
            previews_out.push_back(encode_preview_artifact(
                name, zoom_raster(img, preview_zoom), preview_dir, preview_stage.get(),
                preview_inline, preview_max_bytes));
    };
    auto emit_steps_list = [&](const string &cid, const vector<Raster> &crops) {
        if (!preview_steps)
            return;
        for (size_t i = 0; i < crops.size(); ++i) {
            string n = to_string(i + 1);
            emit_preview(cid + "-step-" + (n.size() < 2 ? "0" + n : n), crops[i]);
        }
    };

    if (prec == "vector")
        throw DirectError(2, "INVALID_INPUT",
                          "precision=vector applies only to Class B native vector documents");
    if (prec == "native" && fmt != "png")
        throw DirectError(2, "INVALID_INPUT", "precision=native requires output.format=png");

    vector<uint8_t> sensitive_mask;
    vector<uint8_t> blocked_read(npix, 0);
    if (priv == "redacted") {
        int margin_px = 0;
        studio::Asset sens_asset;
        for (const auto &[_, g] : change_guides) {
            if (g.contains("sensitiveMask") && g.at("sensitiveMask").is_string()) {
                string sname = g.at("sensitiveMask").get<string>();
                if (!masks_.contains(sname))
                    throw DirectError(3, "PRIVACY_UNPROVEN",
                                      "unregistered sensitiveMask: " + sname);
                resource_pins["sensitive:" + sname] = masks_.at(sname);
                sens_asset =
                    make_shared<Raster>(studio::decode_png(get_blob(masks_.at(sname)), true));
                margin_px = g.value("marginPx", 0);
                break;
            }
        }
        if (!sens_asset)
            throw DirectError(3, "PRIVACY_UNPROVEN",
                              "privacy=redacted requires explicit sensitiveMask in guide");
        dilate_sensitive_mask(*sens_asset, margin_px, width_, height_, write_mask, sensitive_mask,
                              blocked_read);
    }

    auto apply_v2_surface_params = [&](const J &g, SurfaceParams &sp) {
        if (!v2)
            return;
        const double darkening = clamp(g.value("rootDarkening", 0.0), 0.0, 0.9);
        sp.root_scale = float(1.0 - darkening);
        sp.root_ao_floor = float(1.0 - darkening);
        const string cap = g.value("capMode", string("open"));
        sp.cap_mode = cap == "rounded" ? 1 : (cap == "tapered" ? 2 : 0);
        sp.cap_length = clamp(g.value("capLength", 0.12), 0.02, 0.5);
        if (g.contains("textureSourceMask") && g.at("textureSourceMask").is_string()) {
            const string mname = g.at("textureSourceMask").get<string>();
            if (!masks_.contains(mname))
                throw DirectError(5, "RESOURCE_CHANGED",
                                  "unregistered textureSourceMask: " + mname);
            resource_pins["textureMask:" + mname] = masks_.at(mname);
            Raster donor = studio::decode_png(get_blob(masks_.at(mname)), true);
            sp.texture_mask.resize(donor.data.size());
            for (size_t i = 0; i < donor.data.size(); ++i)
                sp.texture_mask[i] =
                    uint8_t(clamp(int(lround(studio::coverage(donor.data[i]) * 255.0)), 0, 255));
        }
    };

    // Compute true WorkWindow ROI localization (falls back to full canvas for unbounded ops or >60% area).
    const bool want_steps_global = v2 && preview_steps;
    const WorkWindow ww = compute_work_window(request, change_guides, bounds, preview_roi,
                                              want_steps_global, width_, height_);
    const int wx = ww.roi.x, wy = ww.roi.y, w_w = ww.roi.w, w_h = ww.roi.h;
    const studio::Rect local_bounds{bounds.x - wx, bounds.y - wy, bounds.w, bounds.h};
    const vector<uint8_t> loc_write_owned =
        ww.localized ? slice_mask(write_mask, width_, ww.roi) : vector<uint8_t>{};
    const vector<uint8_t> loc_protect_owned =
        ww.localized ? slice_mask(protect_mask, width_, ww.roi) : vector<uint8_t>{};
    const vector<uint8_t> loc_blocked_owned =
        ww.localized ? slice_mask(blocked_read, width_, ww.roi) : vector<uint8_t>{};
    const vector<uint8_t> loc_sens_owned =
        ww.localized ? slice_mask(sensitive_mask, width_, ww.roi) : vector<uint8_t>{};
    vector<vector<uint8_t>> loc_step_masks;
    if (ww.localized && !step_masks.empty()) {
        loc_step_masks.resize(step_masks.size());
        for (size_t k = 0; k < step_masks.size(); ++k)
            if (!step_masks[k].empty())
                loc_step_masks[k] = slice_mask(step_masks[k], width_, ww.roi);
    }

    const vector<uint8_t> &w_write = ww.localized ? loc_write_owned : write_mask;
    const vector<uint8_t> &w_protect = ww.localized ? loc_protect_owned : protect_mask;
    const vector<uint8_t> &w_blocked = ww.localized ? loc_blocked_owned : blocked_read;
    const vector<uint8_t> &w_sens = ww.localized ? loc_sens_owned : sensitive_mask;
    const vector<vector<uint8_t>> &w_steps = ww.localized ? loc_step_masks : step_masks;
    const size_t w_npix = size_t(w_w) * size_t(w_h);

    auto run_solver = [&](const Raster &input_frame, unsigned variant, SynthesizeMeta &smeta,
                          J &provenance_out, vector<float> *light = nullptr,
                          vector<Raster> *step_crops = nullptr,
                          studio::Rect crop_wish = {},
                          warp::WarpMetrics *warp_metrics_out = nullptr) -> Raster {
        camera::SceneStats cam_stats;
        bool cam_ready = false;
        Raster win_input = ww.localized ? crop_raster(input_frame, ww.roi) : Raster{};
        const Raster &raw_in = ww.localized ? win_input : input_frame;
        Raster work_base_owned;
        if (!w_sens.empty()) {
            work_base_owned = raw_in;
            for (size_t i = 0; i < w_npix; ++i)
                if (w_sens[i])
                    work_base_owned.data[i] = {0, 0, 0, 65535};
        }
        const Raster &work_base = w_sens.empty() ? raw_in : work_base_owned;
        Raster cur = work_base;
        SurfaceParams sp;
        const studio::Rect loc_crop{crop_wish.x - wx, crop_wish.y - wy, crop_wish.w, crop_wish.h};

        for (size_t k = 0; k < request.at("changes").size(); ++k) {
            const auto &ch = request.at("changes")[k];
            const string kind = ch.at("kind").get<string>();
            const J &g_global = change_guides[k].second;
            const J g_local = ww.localized ? translate_guide_coords(kind, g_global, wx, wy) : J{};
            const J &g = ww.localized ? g_local : g_global;
            const string mat = ch.value("material", "");
            const vector<uint8_t> &wm =
                (k < w_steps.size() && !w_steps[k].empty()) ? w_steps[k] : w_write;
            const bool locks_alpha = step_locks_alpha(kind, g_global);
            vector<uint16_t> step_prev_alpha;
            if (locks_alpha) {
                step_prev_alpha.resize(size_t(local_bounds.w) * size_t(local_bounds.h));
                for (int y = 0; y < local_bounds.h; ++y)
                    for (int x = 0; x < local_bounds.w; ++x)
                        step_prev_alpha[size_t(y) * size_t(local_bounds.w) + size_t(x)] =
                            cur.data[size_t(local_bounds.y + y) * size_t(w_w) +
                                     size_t(local_bounds.x + x)][3];
            }
            if (smeta.applied_surface && (kind == "erase" || kind == "recolor" || kind == "repair"))
                fill(smeta.surface_coverage.begin(), smeta.surface_coverage.end(), 0.0f);

            if (kind == "diffusion_curves") {
                if (!w_sens.empty() && g.value("boundaryMode", string("canvas")) != "curves")
                    throw DirectError(3, "PRIVACY_UNPROVEN",
                                      "redacted privacy requires boundaryMode=curves for diffusion_curves");
                size_t chg = 0;
                try { chg = apply_diffusion_curves(cur, local_bounds, wm, g, locks_alpha); }
                catch (const invalid_argument &e) { throw DirectError(2, "INVALID_INPUT", e.what()); }
                provenance_out.push_back({{"kind", "diffusion_curves"}, {"guide", change_guides[k].first}, {"changed", chg}});
            } else if (kind == "sculpt") {
                size_t chg = 0;
                try { chg = apply_sculpt(cur, local_bounds, wm, g, locks_alpha); }
                catch (const invalid_argument &e) { throw DirectError(2, "INVALID_INPUT", e.what()); }
                provenance_out.push_back({{"kind", "sculpt"}, {"guide", change_guides[k].first}, {"changed", chg}});
            } else if (kind == "texture_transfer") {
                size_t chg = 0;
                try { validate_texture_transfer_guide(g_global); }
                catch (const invalid_argument &e) { throw DirectError(2, "INVALID_INPUT", e.what()); }
                const vector<uint8_t> *blk = w_sens.empty() ? nullptr : &w_sens;
                try { chg = apply_texture_transfer(cur, work_base, local_bounds, wm, blk, g, locks_alpha); }
                catch (const invalid_argument &e) { throw DirectError(3, "PRIVACY_UNPROVEN", e.what()); }
                provenance_out.push_back({{"kind", "texture_transfer"}, {"guide", change_guides[k].first}, {"changed", chg}});
            } else if (kind == "pixel_patch") {
                if (!w_sens.empty() && g.value("blend", string("replace")) != "replace")
                    throw DirectError(3, "PRIVACY_UNPROVEN",
                                      "redacted privacy requires blend=replace for pixel_patch");
                PixelPatchStats pstats;
                try { pstats = apply_pixel_patch(cur, wm, g, locks_alpha); }
                catch (const invalid_argument &e) { throw DirectError(2, "INVALID_INPUT", e.what()); }
                provenance_out.push_back({{"kind", "pixel_patch"},
                                          {"guide", change_guides[k].first},
                                          {"requested", pstats.requested},
                                          {"written", pstats.written},
                                          {"clipped", pstats.clipped},
                                          {"changed", pstats.changed}});
            } else if (kind == "erase") {
                if (g.value("lockAlpha", false))
                    throw DirectError(3, "ALPHA_LOCKED", "erase rejected because alpha is locked");
                if (!w_sens.empty())
                    throw DirectError(3, "PRIVACY_UNPROVEN",
                                      "redacted privacy requires opaque replacement, not erase");
                for (size_t i = 0; i < w_npix; ++i)
                    if (wm[i])
                        cur.data[i] = {0, 0, 0, 0};
                provenance_out.push_back({{"kind", "erase"}, {"guide", change_guides[k].first}});
            } else if (kind == "recolor") {
                if (!g.contains("color") || !g.at("color").is_array() ||
                    (g.at("color").size() != 3 && g.at("color").size() != 4))
                    throw DirectError(2, "INVALID_INPUT",
                                      "recolor guide requires color [r,g,b] or [r,g,b,a]");
                uint16_t r16 = uint16_t(clamp(g.at("color")[0].get<int>(), 0, 255) * 257);
                uint16_t g16 = uint16_t(clamp(g.at("color")[1].get<int>(), 0, 255) * 257);
                uint16_t b16 = uint16_t(clamp(g.at("color")[2].get<int>(), 0, 255) * 257);
                uint16_t a16 = g.at("color").size() == 4
                                   ? uint16_t(clamp(g.at("color")[3].get<int>(), 0, 255) * 257)
                                   : uint16_t(65535);
                const bool locked = g.value("lockAlpha", false);
                if (!w_sens.empty() && a16 != 65535)
                    throw DirectError(3, "PRIVACY_UNPROVEN",
                                      "redacted privacy forbids translucent recolor");
                bool preserve_luma = g.value("preserveLuminance", false);
                for (size_t i = 0; i < w_npix; ++i) {
                    if (!wm[i])
                        continue;
                    const auto alpha = locked ? raw_in.data[i][3] : a16;
                    if (locked && g.at("color").size() == 4 && a16 != alpha)
                        throw DirectError(3, "ALPHA_LOCKED", "explicit recolor alpha conflicts with lock");
                    if (preserve_luma) {
                        auto orig = cur.pixel(int(i % size_t(w_w)), int(i / size_t(w_w)));
                        float l = clamp(studio::luminance(orig) * 1.4f + 0.15f, 0.05f, 1.35f);
                        Sample s = {uint16_t(min(65535.0f, r16 * l)),
                                    uint16_t(min(65535.0f, g16 * l)),
                                    uint16_t(min(65535.0f, b16 * l)), alpha};
                        if (cur.depth == 8)
                            for (int c = 0; c < 4; ++c)
                                s[c] = byte_sample(s[c]);
                        cur.data[i] = s;
                    } else {
                        cur.data[i] = {r16, g16, b16, alpha};
                    }
                }
                provenance_out.push_back({{"kind", "recolor"}, {"guide", change_guides[k].first}});
            } else if (kind == "shape") {
                load_surface_guide(g, sp, mat);
                apply_v2_surface_params(g, sp);
                apply_cavity_shape(work_base, cur, wm, w_blocked, sp, variant, smeta);
                provenance_out.push_back({{"kind", "shape"}, {"guide", change_guides[k].first}});
            } else if (kind == "synthesize") {
                load_surface_guide(g, sp, mat);
                apply_v2_surface_params(g, sp);
                apply_curved_surface(work_base, cur, wm, w_blocked, sp, variant, smeta);
                provenance_out.push_back({{"kind", "synthesize"},
                                          {"guide", change_guides[k].first},
                                          {"material", sp.material},
                                          {"provenanceMode", smeta.provenance_mode}});
            } else if (kind == "integrate") {
                load_surface_guide(g, sp, mat);
                apply_v2_surface_params(g, sp);
                if (smeta.applied_surface)
                    apply_surface_integrate(work_base, cur, wm, w_protect, w_blocked, sp, variant,
                                            smeta);
                provenance_out.push_back({{"kind", "integrate"}, {"guide", change_guides[k].first}});
            } else if (kind == "repair") {
                const bool has_sub = !step_submask[k].empty();
                const string step_mask_key = has_sub ? string("pw-step-mask") : mask_name;
                studio::Asset wm_asset;
                if (has_sub) {
                    auto r = make_shared<Raster>(
                        Raster{width_, height_, 8, false, vector<Sample>(npix)});
                    for (size_t i = 0; i < npix; ++i) {
                        uint16_t v = wm[i] ? 65535 : 0;
                        r->data[i] = {v, v, v, 65535};
                    }
                    wm_asset = std::move(r);
                }
                J rep_req = {{"schema", "pixelweave/0.2-draft.2"},
                             {"project", project_name_},
                             {"revision", current_sha()},
                             {"mask", step_mask_key},
                             {"region", {bounds.x, bounds.y, bounds.w, bounds.h}},
                             {"lockAlpha", g.value("lockAlpha", true)}};
                if (protect_name != "none")
                    rep_req["protect"] = protect_name;
                if (g.contains("excludeRects"))
                    rep_req["excludeRects"] = g.at("excludeRects");
                if (g.contains("removal"))
                    rep_req["removal"] = g.at("removal");
                else if (!sensitive_mask.empty() && g.contains("sensitiveMask")) {
                    rep_req["removal"] = {{"sensitiveMask", g.at("sensitiveMask")},
                                          {"marginPx", g.value("marginPx", 0)},
                                          {"method", "isolated-inpaint"},
                                          {"completeCoverage", true},
                                          {"counterfactual", true}};
                }
                if (g.contains("operations")) {
                    rep_req["operations"] = g.at("operations");
                } else {
                    J op = {{"op", "inpaint"},
                            {"mask", g.value("mask", step_mask_key)},
                            {"seed", g.value("seed", uint32_t(42))},
                            {"variants", cand_count},
                            {"quality", g.value("quality", "final")},
                            {"illumination", g.value("illumination", "local")},
                            {"match", g.value("match", "spatial")},
                            {"blend", g.value("blend", "multiband-screened")}};
                    for (auto f : {"core", "donorMask", "exclude", "guides"})
                        if (g.contains(f))
                            op[f] = g.at(f);
                    rep_req["operations"] = J::array({op});
                }
                auto lookup = [&](const string &mkey) -> studio::Asset {
                    if (has_sub && mkey == step_mask_key)
                        return wm_asset;
                    if (!masks_.contains(mkey))
                        throw DirectError(5, "RESOURCE_CHANGED", "unregistered mask: " + mkey);
                    resource_pins["mask:" + mkey] = masks_.at(mkey);
                    return make_shared<Raster>(
                        studio::decode_png(get_blob(masks_.at(mkey)), true));
                };
                auto plan = repair::compile(cur, rep_req, lookup);
                auto out_rep = repair::solve(cur, plan, variant % plan.variants, light);
                repair::verify_sources(cur, plan, out_rep.sources);
                for (size_t i = 0; i < npix; ++i) {
                    if (!wm[i] && out_rep.raster.data[i] != cur.data[i])
                        throw DirectError(3, "OUTSIDE_WRITE",
                                          "repair modified pixel outside step submask W_k",
                                          {{"x", int(i % size_t(width_))},
                                           {"y", int(i / size_t(width_))}});
                }
                J maps = J::array();
                if (light && !draft_mode)
                    for (const auto &source : out_rep.sources)
                        maps.push_back(put_blob(encode_master_png(source)));
                cur = std::move(out_rep.raster);
                provenance_out.push_back({{"kind", "repair"},
                                          {"guide", change_guides[k].first},
                                          {"sourceMaps", maps},
                                          {"statistics", out_rep.statistics}});
            } else if (kind == "warp") {
                double dx = g.value("dx", 0.0) * (1.0 + 0.1 * double(variant));
                double dy = g.value("dy", 0.0) * (1.0 + 0.1 * double(variant));
                Raster warped = cur;
                for (int y = local_bounds.y; y < local_bounds.y + local_bounds.h; ++y) {
                    for (int x = local_bounds.x; x < local_bounds.x + local_bounds.w; ++x) {
                        size_t idx = size_t(y) * size_t(w_w) + size_t(x);
                        if (!wm[idx])
                            continue;
                        int sx = clamp(int(lround(x - dx)), 0, w_w - 1);
                        int sy = clamp(int(lround(y - dy)), 0, w_h - 1);
                        size_t sidx = size_t(sy) * size_t(w_w) + size_t(sx);
                        if (w_blocked[sidx])
                            throw DirectError(3, "FORBIDDEN_SAMPLE",
                                              "warp sampled forbidden pixel",
                                              {{"x", sx + wx}, {"y", sy + wy}});
                        warped.data[idx] = cur.data[sidx];
                    }
                }
                cur = std::move(warped);
                provenance_out.push_back({{"kind", "warp"}, {"guide", change_guides[k].first}});
            } else if (kind == "vector") {
                if (!cam_ready) {
                    camera::estimate_scene_stats(work_base, w_write, w_blocked, cam_stats, false);
                    cam_ready = true;
                }
                auto vg = load_vector_guide(g);
                vg.seed += variant * 131u;
                try {
                    vpaint::apply_vector(vg, work_base, cur, wm, w_protect, w_blocked, local_bounds,
                                         cam_stats);
                } catch (const vpaint::PaintError &e) {
                    throw DirectError(e.exit_code, e.code, e.what());
                }
                provenance_out.push_back({{"kind", "vector"},
                                          {"guide", change_guides[k].first},
                                          {"blendMode", g.value("blendMode", "normal")},
                                          {"featherPx", vg.feather_px},
                                          {"matchCamera", vg.match_camera}});
            } else if (kind == "adjust") {
                auto ag = load_adjust_guide(g);
                vpaint::apply_adjust(ag, cur, wm, w_protect, local_bounds);
                provenance_out.push_back({{"kind", "adjust"}, {"guide", change_guides[k].first}});
            } else if (kind == "mesh_warp") {
                warp::Mesh mesh;
                try {
                    mesh = load_mesh_guide(g_global, bounds);
                } catch (const warp::WarpError &e) {
                    throw DirectError(e.exit_code, e.code, e.what(),
                                      {{"x", e.at[0]}, {"y", e.at[1]}});
                }
                if (warp_metrics_out) {
                    const auto wm_stat = warp::measure_mesh(mesh);
                    if (wm_stat.cells > 0) {
                        if (warp_metrics_out->cells == 0 ||
                            wm_stat.max_stretch > warp_metrics_out->max_stretch) {
                            warp_metrics_out->max_stretch = wm_stat.max_stretch;
                            warp_metrics_out->at_x = wm_stat.at_x;
                            warp_metrics_out->at_y = wm_stat.at_y;
                        }
                        warp_metrics_out->min_ratio =
                            (warp_metrics_out->cells == 0)
                                ? wm_stat.min_ratio
                                : min(warp_metrics_out->min_ratio, wm_stat.min_ratio);
                        warp_metrics_out->min_jacobian =
                            (warp_metrics_out->cells == 0)
                                ? wm_stat.min_jacobian
                                : min(warp_metrics_out->min_jacobian, wm_stat.min_jacobian);
                        warp_metrics_out->cells += wm_stat.cells;
                    }
                }
                if (ww.localized) {
                    for (auto &p : mesh.src) {
                        p[0] -= double(wx);
                        p[1] -= double(wy);
                    }
                    for (auto &p : mesh.dst) {
                        p[0] -= double(wx);
                        p[1] -= double(wy);
                    }
                }
                warp::ApplyOptions opts;
                opts.feather_px = clamp(g_global.value("featherPx", 4.0), 0.0, 64.0);
                opts.match_lighting = g_global.value("matchLighting", string("local")) == "local";
                opts.lock_alpha = g_global.value("lockAlpha", true);
                opts.seed = g_global.value("seed", 1u) + variant * 131u;
                const bool from_original =
                    g_global.value("sampleSource", string("original")) == "original";
                try {
                    warp::apply_mesh(mesh, from_original ? work_base : cur, cur, wm, w_protect,
                                     w_blocked, local_bounds, opts);
                } catch (const warp::WarpError &e) {
                    throw DirectError(e.exit_code, e.code, e.what(),
                                      {{"x", e.at[0] + double(wx)}, {"y", e.at[1] + double(wy)}});
                }
                provenance_out.push_back({{"kind", "mesh_warp"},
                                          {"guide", change_guides[k].first},
                                          {"sampleSource", from_original ? "original" : "current"},
                                          {"vertices", mesh.src.size()},
                                          {"featherPx", opts.feather_px}});
            }

            if (locks_alpha) {
                for (int y = 0; y < local_bounds.h; ++y)
                    for (int x = 0; x < local_bounds.w; ++x) {
                        const size_t fi =
                            size_t(local_bounds.y + y) * size_t(w_w) + size_t(local_bounds.x + x);
                        if (cur.data[fi][3] !=
                            step_prev_alpha[size_t(y) * size_t(local_bounds.w) + size_t(x)])
                            throw DirectError(3, "ALPHA_LOCKED", "edit changed locked alpha",
                                              {{"x", bounds.x + x}, {"y", bounds.y + y}});
                    }
            }
            if (step_crops)
                step_crops->push_back(crop_raster(cur, loc_crop));
        }

        if (!ww.localized)
            return cur;
        // Blit modified bounds back onto a full-canvas copy of input_frame.
        Raster full_out = input_frame;
        for (int y = 0; y < bounds.h; ++y) {
            const size_t src_row =
                size_t(local_bounds.y + y) * size_t(w_w) + size_t(local_bounds.x);
            const size_t dst_row = size_t(bounds.y + y) * size_t(width_) + size_t(bounds.x);
            copy_n(cur.data.data() + src_row, size_t(bounds.w), full_out.data.data() + dst_row);
        }
        return full_out;
    };

    delivery::SpanIndex parent_index;
    if (!draft_mode) {
        string parent_svg = load_vector_root(current_sha());
        if (!delivery::SpanIndex::parse_standalone(parent_svg, parent_index, 64))
            throw DirectError(3, "UNSUPPORTED_VECTOR",
                              "failed to load Class A vectorRoot into SpanIndex");
    }

    bool alpha_locked = true;
    for (size_t k = 0; k < request.at("changes").size(); ++k) {
        const string kind = request.at("changes")[k].at("kind").get<string>();
        const auto &g = change_guides[k].second;
        if (!step_locks_alpha(kind, g))
            alpha_locked = false;
    }
    bool has_surface_op = false, has_repair_op = false;
    bool has_vector_op = false, has_warp_op = false;
    for (const auto &ch : request.at("changes")) {
        string k = ch.at("kind").get<string>();
        if (k == "synthesize" || k == "shape" || k == "integrate")
            has_surface_op = true;
        if (k == "repair")
            has_repair_op = true;
        if (k == "vector" || k == "adjust" || k == "diffusion_curves" || k == "sculpt" ||
            k == "texture_transfer")
            has_vector_op = true;
        if (k == "mesh_warp")
            has_warp_op = true;
    }

    Raster base_preview_s8;
    if (draft_mode) {
        size_t base_quantized = 0;
        base_preview_s8 = to_srgb8_raster(base_master, true, base_quantized);
    }

    J candidates_out = J::array();
    for (unsigned ci = 0; ci < cand_count; ++ci) {
        SynthesizeMeta smeta;
        warp::WarpMetrics warp_metrics;
        J provenance = J::array();
        vector<float> light;
        const string cid = string("candidate-") + char('a' + ci);
        vector<Raster> step_crops;
        Raster cand_master =
            run_solver(base_master, draft_mode ? draft_variant : ci, smeta, provenance, &light,
                       want_steps_global ? &step_crops : nullptr,
                       want_steps_global ? preview_roi : studio::Rect{}, &warp_metrics);

        int cmin_x = width_, cmin_y = height_, cmax_x = -1, cmax_y = -1;
        size_t changed_px = 0;
        vector<delivery::SpanRect> regions;
        for (int y = 0; y < height_; ++y) {
            for (int x = 0; x < width_; ++x) {
                size_t i = size_t(y) * size_t(width_) + size_t(x);
                if (alpha_locked && cand_master.data[i][3] != base_master.data[i][3])
                    throw DirectError(3, "ALPHA_LOCKED", "edit changed locked alpha",
                                      {{"x", x}, {"y", y}});
                if (cand_master.data[i] != base_master.data[i]) {
                    if (!write_mask[i])
                        throw DirectError(3, "OUTSIDE_WRITE",
                                          "solver modified pixel outside authorized W",
                                          {{"x", x}, {"y", y}});
                    if (!regions.empty() && regions.back().y == y &&
                        regions.back().x + regions.back().w == x)
                        ++regions.back().w;
                    else
                        regions.push_back({x, y, 1, 1});
                    ++changed_px;
                    cmin_x = min(cmin_x, x);
                    cmin_y = min(cmin_y, y);
                    cmax_x = max(cmax_x, x);
                    cmax_y = max(cmax_y, y);
                }
            }
        }

        if (!sensitive_mask.empty()) {
            for (size_t i = 0; i < npix; ++i)
                if (sensitive_mask[i] && cand_master.data[i][3] != 65535)
                    throw DirectError(3, "PRIVACY_UNPROVEN",
                                      "sensitive pixel not opaquely replaced");
        }

        size_t quantized_px = 0;
        Raster srgb8_cand = (prec == "native")
                                ? cand_master
                                : to_srgb8_raster(cand_master, prec == "srgb8-derived", quantized_px);

        bool unchanged = (changed_px == 0);
        const J changed_bounds =
            changed_px ? J::array({cmin_x, cmin_y, cmax_x - cmin_x + 1, cmax_y - cmin_y + 1})
                       : J::array({0, 0, 0, 0});
        if (draft_mode) {
            Raster base_crop = crop_raster(base_preview_s8, preview_roi);
            Raster cand_crop = crop_raster(srgb8_cand, preview_roi);
            emit_preview("base-roi", base_crop);
            emit_preview("candidate-" + cid, cand_crop);
            if (v4 && base_crop.w > 0 && base_crop.h > 0 && cand_crop.w > 0 && cand_crop.h > 0) {
                int c_zoom = 1;
                Raster cmp = build_compare_roi_image(base_crop, cand_crop, preview_zoom, c_zoom);
                previews_out.push_back(encode_preview_artifact(
                    "compare-roi", cmp, preview_dir, preview_stage.get(), preview_inline,
                    compare_max_bytes, c_zoom));
            }
            if (v4 && preview_include_context && srgb8_cand.w > 0 && srgb8_cand.h > 0) {
                Raster ctx = build_context_thumbnail(srgb8_cand, preview_roi);
                previews_out.push_back(encode_preview_artifact(
                    "context-1x", ctx, preview_dir, preview_stage.get(), preview_inline,
                    compare_max_bytes));
            }
            emit_steps_list(cid, step_crops);
            candidates_out.push_back(J{{"candidate", cid},
                                       {"unchanged", unchanged},
                                       {"changedPixels", changed_px},
                                       {"changedBounds", changed_bounds},
                                       {"publicReady", false}});
            continue;
        }

        string cand_svg;
        if (unchanged)
            cand_svg = parent_index.emit_canonical_from_geometry(nullptr, fmt == "svgz", out_order);
        J geom_stats = {{"dirtyPixels", 0},    {"dirtyTiles", 0},
                        {"reusedSpans", parent_index.span_count()},
                        {"splitSpans", 0},     {"deletedSpans", 0},
                        {"addedSpans", 0},     {"totalSpans", parent_index.span_count()},
                        {"compacted", false},  {"fragmentationRatio", 1.0}};

        if (!unchanged) {
            auto working_idx = ci + 1 == cand_count && sensitive_mask.empty()
                                   ? std::move(parent_index)
                                   : parent_index;
            Image cand_img = raster_to_image_clean(
                prec == "native" ? to_srgb8_raster(cand_master, true, quantized_px) : srgb8_cand);
            auto st = working_idx.update_regions(cand_img, regions);
            string verr;
            if (!working_idx.verify(&verr))
                throw DirectError(3, "OVERDRAW", "SpanIndex invariant failed: " + verr);
            cand_svg = working_idx.emit_canonical_from_geometry(nullptr, fmt == "svgz", out_order);
            geom_stats = {{"dirtyPixels", st.dirty_pixels},
                          {"dirtyTiles", st.dirty_tiles},
                          {"reusedSpans", st.reused_spans},
                          {"splitSpans", st.split_spans},
                          {"deletedSpans", st.deleted_spans},
                          {"addedSpans", st.added_spans},
                          {"totalSpans", st.total_spans},
                          {"dirtyBitmapBytes", st.dirty_bitmap_bytes},
                          {"deadSlotRatio", st.dead_slot_ratio},
                          {"fragmentationRatio", st.fragmentation_ratio},
                          {"compacted", st.compacted}};
        }

        J privacy_proof = {{"status", "not-applicable"}};
        if (priv == "redacted") {
            string ref_public_bytes =
                fmt == "png"    ? studio::encode_png(strip_hidden_rgb(
                                      prec == "native" ? cand_master : srgb8_cand))
                : fmt == "svgz" ? gzip(cand_svg)
                                : cand_svg;
            for (int pat = 0; pat < 3; ++pat) {
                Raster cf_base = make_counterfactual_base(base_master, sensitive_mask, pat);
                SynthesizeMeta cf_meta;
                J cf_prov = J::array();
                Raster cf_out = run_solver(cf_base, ci, cf_meta, cf_prov);
                if (cf_out.data != cand_master.data)
                    throw DirectError(3, "PRIVACY_UNPROVEN",
                                      "counterfactual sensitive data altered candidate pixels");
                size_t cf_q = 0;
                Raster cf_s8 = (prec == "native")
                                   ? cf_out
                                   : to_srgb8_raster(cf_out, prec == "srgb8-derived", cf_q);
                string cf_public;
                if (fmt == "png") {
                    cf_public = studio::encode_png(strip_hidden_rgb(cf_s8));
                } else {
                    delivery::SpanIndex cf_idx = parent_index;
                    if (!unchanged) {
                        Image cf_img = raster_to_image_clean(cf_s8);
                        cf_idx.update_regions(cf_img, regions);
                    }
                    string cf_svg =
                        cf_idx.emit_canonical_from_geometry(nullptr, fmt == "svgz", out_order);
                    cf_public = (fmt == "svgz") ? gzip(cf_svg) : cf_svg;
                }
                if (cf_public != ref_public_bytes)
                    throw DirectError(3, "PRIVACY_UNPROVEN",
                                      "counterfactual sensitive data altered public deliverable bytes");
            }
            privacy_proof = {{"status", "passed"},
                             {"counterfactuals", 3},
                             {"artifactSha256", studio::hash(ref_public_bytes)},
                             {"byteIdentical", true}};
        }

        studio::Gate dgate{bounds, mask_raster, protect_raster, false, {}};
        Diag19Config dcfg;
        dcfg.budget_ms = 5000;
        dcfg.has_surface = has_surface_op;
        dcfg.has_repair = has_repair_op;
        dcfg.has_vector = has_vector_op;
        dcfg.has_warp = has_warp_op;
        dcfg.warp_max_stretch = warp_metrics.max_stretch;
        dcfg.warp_min_ratio = warp_metrics.min_ratio;
        dcfg.warp_min_jacobian = warp_metrics.min_jacobian;
        dcfg.warp_at_x = warp_metrics.at_x;
        dcfg.warp_at_y = warp_metrics.at_y;
        dcfg.warp_cells = warp_metrics.cells;
        dcfg.reference_light = light;
        dcfg.allow_unchanged = unchanged;
        bool diag_incomplete = false, diag_hard_fail = false;
        J diag = run_diagnostics_v19(base_master, cand_master, dgate, write_mask, protect_mask,
                                     blocked_read, has_surface_op ? &smeta : nullptr, dcfg,
                                     *preview_stage, cid, diag_incomplete, diag_hard_fail);

        auto patch = workspace::difference(base_master, cand_master);
        J storage;
        store_vector(storage, cand_svg);
        string vec_sha = storage.at("vectorRoot");
        string patch_sha = put_blob(patch.bytes);
        string pix_sha = workspace::pixel_id(cand_master);

        J binding_obj = {{"project", project_name_},
                         {"projectId", project_id_},
                         {"revision", current_alias()},
                         {"revisionHash", current_sha()},
                         {"epoch", epoch()},
                         {"preparedRequestId", req_id},
                         {"requestSha256", req_canon_hash},
                         {"resources", resource_pins},
                         {"engine", PW_VERSION},
                         {"candidate", cid},
                         {"vectorRoot", vec_sha},
                         {"pixels", pix_sha},
                         {"output", normalized_output}};
        string binding = canonical_hash(binding_obj);

        J cand_record = {{"schema", "pixelweave.direct.candidate/0.1"},
                         {"projectId", project_id_},
                         {"parent", current_sha()},
                         {"parentEpoch", epoch()},
                         {"preparedRequestId", req_id},
                         {"candidate", cid},
                         {"docClass", "A"},
                         {"unchanged", unchanged},
                         {"vectorRoot", vec_sha},
                         {"patch", patch_sha},
                         {"pixels", pix_sha},
                         {"changedPixels", changed_px},
                         {"changedBounds", changed_bounds},
                         {"geometryStats", geom_stats},
                         {"provenance", provenance},
                         {"privacyProof", privacy_proof},
                         {"diagnostics", diag},
                         {"diagnosticsComplete", !diag_incomplete},
                         {"hardFailed", diag_hard_fail},
                         {"output", normalized_output},
                         {"bindingDigest", binding}};
        cand_record.update(storage);
        for (const auto &operation : provenance)
            if (operation.contains("sourceMaps"))
                for (const auto &map : operation.at("sourceMaps"))
                    cand_record["sourceMaps"].push_back(map);
        string rec_sha = put_blob(canonical_json(cand_record));

        if (!preview_dir.empty())
            save(preview_stage->path() / (cid + ".png"),
                 studio::encode_png(strip_hidden_rgb(srgb8_cand)), false);
        if (preview_cfg) {
            emit_preview(cid + "-roi", crop_raster(srgb8_cand, preview_roi));
            emit_steps_list(cid, step_crops);
        }

        candidates_out.push_back({{"candidate", cid},
                                  {"recordSha256", rec_sha},
                                  {"bindingDigest", binding},
                                  {"unchanged", unchanged},
                                  {"changedPixels", changed_px},
                                  {"changedBounds", cand_record.at("changedBounds")},
                                  {"geometryStats", geom_stats},
                                  {"provenance", provenance},
                                  {"privacyProof", privacy_proof},
                                  {"diagnostics", diag},
                                  {"diagnosticsComplete", !diag_incomplete},
                                  {"hardFailed", diag_hard_fail},
                                  {"publicReady", false}});
    }

    if (draft_mode) {
        J draft_report = {{"schema", report_schema},
                          {"phase", "draft"},
                          {"status", "drafted"},
                          {"publicReady", false},
                          {"requestId", req_id},
                          {"base",
                           {{"project", project_name_},
                            {"revision", current_alias()},
                            {"revisionHash", current_sha()},
                            {"epoch", epoch()}}},
                          {"docClass", doc_class_},
                          {"epoch", epoch()},
                          {"candidates", candidates_out},
                          {"previews", previews_out}};
        if (!preview_dir.empty()) {
            save(preview_stage->path() / "report.json", draft_report.dump(2) + "\n", false);
            preview_stage->publish();
        } else if (!temp_diag_dir.empty()) {
            preview_stage.reset();
            error_code ec;
            fs::remove_all(temp_diag_dir, ec);
        }
        error_code draft_ec;
        fs::create_directories(root_ / "drafts", draft_ec);
        save(root_ / "drafts" / (req_id + ".json"),
             canonical_json(J{{"requestId", req_id},
                              {"requestSha256", req_canon_hash},
                              {"phase", "draft"},
                              {"revision", current_alias()},
                              {"revisionHash", current_sha()},
                              {"epoch", epoch()},
                              {"engine", PW_VERSION}}) +
                 "\n",
             true);
        return draft_report;
    }

    J response = {{"schema", report_schema},
                  {"phase", "prepare"},
                  {"status", "prepared"},
                  {"publicReady", false},
                  {"requestId", req_id},
                  {"base",
                   {{"project", project_name_},
                    {"revision", current_alias()},
                    {"revisionHash", current_sha()},
                    {"epoch", epoch()}}},
                  {"docClass", doc_class_},
                  {"candidates", candidates_out}};
    if (preview_cfg)
        response["previews"] = previews_out;

    if (!preview_dir.empty()) {
        save(preview_stage->path() / "report.json", response.dump(2) + "\n", false);
        preview_stage->publish();
    } else if (!temp_diag_dir.empty()) {
        preview_stage.reset();
        error_code ec;
        fs::remove_all(temp_diag_dir, ec);
    }

    write_idempotency_record(req_id, {{"phase", "prepare"},
                                      {"requestSha256", req_canon_hash},
                                      {"response", response}});
    return response;
}

} // namespace pw::direct
