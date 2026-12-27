#include "texture.hpp"
#include "workspace/progress.hpp"
#include <queue>

namespace pw::repair {
using namespace std;
namespace {
// Integer s-t min-cut for a bounded patch. Source denotes the old label,
// sink denotes the proposed source offset. Residual BFS resolves tied cuts.
struct Cut {
    struct Edge {
        int to, reverse, capacity;
    };
    vector<vector<Edge>> graph;
    vector<int> depth, next;
    int source, sink;
    explicit Cut(int n) : graph(n + 2), depth(n + 2), next(n + 2), source(n), sink(n + 1) {}
    void link(int u, int v, int forward, int backward = 0) {
        int a = int(graph[u].size()), b = int(graph[v].size());
        graph[u].push_back({v, b, forward});
        graph[v].push_back({u, a, backward});
    }
    bool levels() {
        fill(depth.begin(), depth.end(), -1);
        queue<int> q;
        q.push(source);
        depth[source] = 0;
        while (!q.empty()) {
            int i = q.front();
            q.pop();
            for (auto &edge : graph[i])
                if (edge.capacity > 0 && depth[edge.to] < 0) {
                    depth[edge.to] = depth[i] + 1;
                    q.push(edge.to);
                }
        }
        return depth[sink] >= 0;
    }
    int send(int i, int flow) {
        if (i == sink)
            return flow;
        for (int &k = next[i]; k < int(graph[i].size()); ++k) {
            auto &edge = graph[i][k];
            if (!edge.capacity || depth[edge.to] != depth[i] + 1)
                continue;
            int amount = send(edge.to, min(edge.capacity, flow));
            if (amount) {
                edge.capacity -= amount;
                graph[edge.to][edge.reverse].capacity += amount;
                return amount;
            }
        }
        return 0;
    }
    void minimize() {
        while (levels()) {
            fill(next.begin(), next.end(), 0);
            while (send(source, 1 << 29)) {
            }
        }
    }
};
} // namespace

J Texture::seams() {
    size_t patches = 0, switched = 0;
    const int w = plan.w, h = plan.h;
    // Sample only full support squares. The nearest structured pixels
    // remain fixed constraints for the seam even on the second pass.
    auto fixed = [&](int i) { return !phase.empty() && abs(phase[i].distance) < 3; };
    size_t done = 0;
    if (!op.preview)
        for (int i : order) {
            if (!(done++ % 2048))
                workspace::progress("seams", done, order.size());
            int x = i % w, y = i / w, s = from[i], r = radius[s];
            if (r < 2 || fixed(i) || (x % r || y % r))
                continue;
            int side = 2 * r + 1;
            vector<int> nodes(side * side, -1), cost(side * side);
            size_t altered = 0;
            for (int v = max(-r, -y); v <= min(r, h - y - 1); ++v)
                for (int u = max(-r, -x); u <= min(r, w - x - 1); ++u) {
                    int delta = v * w + u, j = i + delta, z = s + delta;
                    if (from[j] < 0 || region[j] != region[i] || fixed(j))
                        continue;
                    int k = (v + r) * side + u + r;
                    nodes[k] = j;
                    if (from[j] != z)
                        ++altered;
                    float change = error(colors[from[j]], colors[z]);
                    cost[k] = 1 + int(6000 * min(1.f, change));
                }
            if (altered < 3)
                continue;
            Cut cut(side * side);
            ++patches;
            for (int k = 0; k < int(nodes.size()); ++k) {
                int j = nodes[k];
                if (j < 0)
                    continue;
                int z = s + (j - i);
                bool edge = false;
                for (int d : {-1, 1, -side, side}) {
                    int l = k + d;
                    if (l < 0 || l >= int(nodes.size()) || abs(k % side - l % side) > 1 ||
                        nodes[l] < 0) {
                        edge = true;
                        continue;
                    }
                    if (l < k)
                        continue;
                    int next = nodes[l];
                    auto before = colors[from[next]] + colors[from[j]] * (-1);
                    auto after = colors[s + (next - i)] + colors[z] * (-1);
                    int weight = cost[k] + cost[l] + int(1800 * min(1.f, error(before, after)));
                    cut.link(k, l, weight, weight);
                }
                int ring = max(abs(k % side - r), abs(k / side - r));
                if (edge)
                    cut.link(cut.source, k, 1 << 24);
                else if (ring <= r / 3)
                    cut.link(k, cut.sink, 1 << 24);
                else {
                    int novelty = max(0, uses[z] - uses[from[j]] + 1);
                    cut.link(cut.source, k, min(10000, novelty * (variant == 1 ? 80 : 12)));
                    cut.link(k, cut.sink, 4);
                }
            }
            cut.minimize();
            for (int k = 0; k < int(nodes.size()); ++k) {
                int j = nodes[k];
                if (j < 0 || cut.depth[k] >= 0)
                    continue;
                int z = s + (j - i);
                if (from[j] == z)
                    continue;
                --uses[from[j]];
                from[j] = z;
                ++uses[z];
                ++switched;
            }
        }
    return {{"patches", patches}, {"reassigned", switched}, {"algorithm", "integer-mincut"}};
}
} // namespace pw::repair
