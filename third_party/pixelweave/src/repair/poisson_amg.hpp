#pragma once
#include "studio/raster.hpp"
#include <array>
#include <cstdint>
#include <functional>
#include <memory>
#include <vector>

namespace pw::repair {

// Sparse symmetric M-matrix row on a 2D grid (up to 4-neighbor off-diagonals).
// System solved: A u = b where A_{ii} = diagonal and A_{ij} = -weight (weight > 0).
struct PoissonRow {
    int x = 0, y = 0;
    uint32_t material = 0;
    float diagonal = 0.0f;
    struct Edge {
        int to = 0;
        int weight = 0;
    };
    std::array<Edge, 4> edges{};
    int count = 0;
    void add(int id, int value);
};

struct PoissonSolveResult {
    std::vector<studio::Pixel> u;
    float residual_linf = 0.0f;
    int iterations = 0;
    int levels = 1;
};

// Shared multi-level Algebraic Multigrid (AMG) Poisson solver with constant
// material-preserving Galerkin coarsening (P^T A P) and exact Gaussian elimination
// on the coarsest grid (<= 40 nodes).
class PoissonAMG {
    struct Level;
    std::unique_ptr<Level> root_;

  public:
    explicit PoissonAMG(size_t n);
    ~PoissonAMG();
    PoissonAMG(PoissonAMG &&) noexcept;
    PoissonAMG &operator=(PoissonAMG &&) noexcept;

    size_t size() const;
    PoissonRow &row(size_t i);
    studio::Pixel &rhs(size_t i);
    studio::Pixel &solution(size_t i);

    void build(int max_depth = 5);
    PoissonSolveResult solve(float tol = 1e-5f, int max_iters = 32,
                             const std::function<void(int, int)> &progress_cb = {});
};

} // namespace pw::repair
