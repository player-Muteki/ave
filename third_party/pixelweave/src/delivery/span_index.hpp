#pragma once
#include "delivery.hpp"
#include <cstdint>
#include <string>
#include <string_view>
#include <unordered_map>
#include <unordered_set>
#include <vector>

namespace pw::delivery {

enum class SpanAxis : uint8_t { row, column, box };

struct Span {
    int x0 = 0, y0 = 0, x1 = 0, y1 = 0;
    Color color = 0;
    SpanAxis axis = SpanAxis::row;
    uint64_t uid = 0;
};

struct SpanRect {
    int x = 0, y = 0, w = 0, h = 0;
};

struct SpanLineageEvent {
    uint64_t old_uid = 0;
    std::vector<uint64_t> replacement_uids; // empty => deleted, size>=1 => split/trimmed
};

struct UpdateStats {
    int tile_size = 64;
    size_t dirty_tiles = 0;
    size_t dirty_pixels = 0;
    size_t removed_spans = 0;
    size_t added_spans = 0;
    size_t split_spans = 0;
    size_t deleted_spans = 0;
    size_t reused_spans = 0;
    size_t rebuilt_colors = 0;
    size_t total_spans = 0;
    size_t dirty_bitmap_bytes = 0;
    double dead_slot_ratio = 0.0;
    double fragmentation_ratio = 1.0;
    bool compacted = false;
    bool fell_back = false;
    std::vector<SpanLineageEvent> lineage;
};

// Spatial tile-indexed exact SVG span table supporting local interval cutting,
// sparse multi-ROI updates without full-canvas dirty masks, collision-proof
// verification, bounded anti-fragmentation compaction, span lineage tracking,
// and direct canonical public byte-identical re-emission from geometry.
class SpanIndex {
    int w_ = 0, h_ = 0, tile_size_ = 64;
    int tiles_x_ = 0, tiles_y_ = 0;
    Pixels canvas_;
    struct Slot {
        Span span;
        uint32_t gen = 0;
        size_t bucket_pos = 0;
        bool alive = false;
    };
    struct TileRef {
        size_t id = 0;
        uint32_t gen = 0;
    };
    std::vector<Slot> slots_;
    std::vector<size_t> free_ids_;
    size_t alive_count_ = 0;
    uint64_t next_uid_ = 1;
    std::vector<std::vector<TileRef>> tile_spans_;
    std::vector<uint64_t> tile_hashes_;
    struct Bucket {
        std::vector<size_t> ids;
        std::string cached_paths;
        bool dirty = true;
    };
    std::unordered_map<Color, Bucket> buckets_[3];

    static Color normalize_color(Color c) { return (c >> 24) ? c : 0; }
    bool is_live(const TileRef &ref) const {
        return ref.id < slots_.size() && slots_[ref.id].alive && slots_[ref.id].gen == ref.gen;
    }
    uint64_t compute_tile_hash(int tx, int ty, const Pixels &px) const;
    size_t insert_span(const Span &s);
    void remove_span(size_t id);
    void rebuild_bucket(int axis_idx, Color c, Bucket &b) const;
    void merge_row_spans(int y, const std::unordered_set<Color> &colors, size_t &removed,
                         size_t &added);
    void merge_column_spans(int x, const std::unordered_set<Color> &colors, size_t &removed,
                            size_t &added);
    void merge_box_bands(const std::unordered_set<Color> &colors, size_t &removed, size_t &added);
    bool compact_if_fragmented(const std::vector<int> &dirty_rows, UpdateStats &stats);

  public:
    SpanIndex() = default;

    // Parse Pixelweave's canonical exact SVG subset and prove pixel equivalence
    // against `expected`. Returns false on any unknown syntax or mismatch.
    static bool parse(std::string_view xml, const Image &expected, SpanIndex &out,
                      int tile_size = 64);

    // Parse Pixelweave's canonical exact SVG subset directly from its declared
    // dimensions and spans (verifying single-coverage & strict grammar without
    // requiring a pre-rendered Image).
    static bool parse_standalone(std::string_view xml, SpanIndex &out, int tile_size = 64);

    // Construct directly from an image using horizontal row spans.
    static SpanIndex from_image(const Image &im, int tile_size = 64);

    int width() const { return w_; }
    int height() const { return h_; }
    int tile_size() const { return tile_size_; }
    size_t span_count() const { return alive_count_; }
    size_t slot_count() const { return slots_.size(); }
    double dead_slot_ratio() const {
        return slots_.empty() ? 0.0 : double(free_ids_.size()) / double(slots_.size());
    }
    const Pixels &pixels() const { return canvas_; }

    // Apply local pixel edits inside [rx0, rx1) x [ry0, ry1) (default full canvas).
    UpdateStats update(const Image &updated, int rx0 = 0, int ry0 = 0, int rx1 = -1, int ry1 = -1);

    // Apply sparse multi-ROI edits without scanning the enclosing bounding box of distant regions.
    UpdateStats update_regions(const Image &updated, const std::vector<SpanRect> &rois);

    // Explicitly compact dead slots and merge fragmented spans across dirty or all rows.
    void compact_slots();

    // Emit single-coverage SVG using cached per-color path fragments; only colors
    // affected since the previous emit are regenerated.
    std::string emit_incremental();

    // Emit canonical row-layout SVG directly from the live SpanIndex geometry
    // (merging contiguous spans directly from geometry buckets without re-scanning
    // PNG pixels or invoking the full PNG encoder). Guaranteed byte-identical to
    // `header(im) + paths(im, Layout::rows) + "</svg>"` regardless of edit history.
    std::string emit_canonical_rows() const;

    // Choose among the six flat-exact layouts from live geometry. Return XML even
    // when the winner is selected by compressed size.
    std::string emit_canonical_from_geometry(std::string *layout_out = nullptr,
                                             bool compressed = false,
                                             Order order = Order::color) const;

    // Collect all live span UIDs for lineage / reuse proof.
    std::vector<uint64_t> live_uids() const;

    // Independently verify 1-bit single coverage and tile-index consistency.
    bool verify(std::string *error = nullptr) const;
};

} // namespace pw::delivery
