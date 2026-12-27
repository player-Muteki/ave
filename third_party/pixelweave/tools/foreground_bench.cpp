// Numerical harness for foreground_bench.py. Only the linear input and alpha
// are supplied. Reference foregrounds never cross the process boundary.
#include "studio/job.hpp"
#include <chrono>
#include <iostream>
using namespace pw::studio;
int main(int argc, char **argv) {
    using namespace std;
    static_assert(sizeof(Pixel) == 4 * sizeof(float));
    if (argc != 3)
        return 2;
    int w = stoi(argv[1]), h = stoi(argv[2]);
    if (w < 1 || h < 1 || w > 32767 || h > 32767 || w * h > 16777216)
        return 2;
    auto photo = make_shared<Raster>();
    photo->w = w;
    photo->h = h;
    photo->linear = true;
    photo->data.resize(w * h);
    if (!cin.read(reinterpret_cast<char *>(photo->data.data()), w * h * sizeof(Sample)))
        return 2;
    auto alpha = make_shared<Raster>(*photo);
    for (int i = 0; i < w * h; ++i) {
        auto &pixel = photo->data[i];
        alpha->data[i] = {65535, 65535, 65535, pixel[3]};
        pixel[3] = 65535;
    }
    Extraction extract;
    extract.alpha = alpha;
    const auto start = chrono::steady_clock::now();
    ExtractionStats stats;
    auto result = foreground(*photo, extract, 8, stats);
    double time = chrono::duration<double>(chrono::steady_clock::now() - start).count();
    cerr << time << '\n';
    cout.write(reinterpret_cast<const char *>(result.data()), result.size() * sizeof(Pixel));
    return !cout;
}
