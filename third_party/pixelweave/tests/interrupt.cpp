#include "workspace/pair.hpp"
#include <cstdlib>
#include <stdexcept>

// This executable is only linked into the test suite. Terminate without
// unwinding to leave the exact on-disk state of an interrupted writer.
int main(int argc, char **argv) {
    if (argc != 2)
        return 2;
    int step = std::stoi(argv[1]);
    try {
        pw::workspace::save_pair("out.svg", "new output", "side/history.svgz", "new side", true,
                                 [step](int position) {
                                     if (position == step)
                                         std::_Exit(42);
                                     if (step == 3 && position == 1)
                                         throw std::runtime_error("simulated disk error");
                                 });
    } catch (const std::exception &) {
        return 3;
    }
    return 0;
}
