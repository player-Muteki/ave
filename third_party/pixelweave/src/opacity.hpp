#pragma once
#include <string_view>

namespace pw {
// Chromium can round twice when compositing individual alpha groups directly
// onto white. Composite the existing direction group as a unit first. This
// fixed value is below 1 in float, but rounds to full opacity at both 8 and
// 16 bits. Never attach it to a group containing only opaque paint.
inline constexpr std::string_view composite_alpha = " opacity=\"0.999999\"";
} // namespace pw
