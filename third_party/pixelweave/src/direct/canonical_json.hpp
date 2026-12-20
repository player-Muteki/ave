#pragma once
#include "studio/runtime.hpp"
#include <string>

namespace pw::direct {

// RFC 8785 (JCS) canonical JSON serialization for restricted JSON values:
// UTF-16 code-unit sorted object keys, no extraneous whitespace, finite numbers only.
std::string canonical_json(const studio::J &value);

// SHA-256 hex digest of RFC 8785 canonical JSON representation.
std::string canonical_hash(const studio::J &value);

} // namespace pw::direct
