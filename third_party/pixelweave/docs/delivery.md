# Public export and verification

An approved PNG, SVG or SVGZ can be flattened directly. Existing editable
layers and undo records stay with the original. Use a new destination.

```sh
pixelweave export approved.svg --profile flat-exact --output public.svg
pixelweave audit public.svg --reference approved.png
pixelweave export approved.png --output public.svgz
pixelweave export approved.svgz --output public.png
pixelweave export approved.png --output limited.svgz --max-bytes 1048576
```

Standalone export accepts an optional integer byte limit from 1 to 268435456.
It checks the final encoded file, including compression for SVGZ.
`OUTPUT_LIMIT` leaves the destination unpublished. The encoder keeps the
selected format and precision. The independent XML size limit still applies.

A successful export prints JSON with `status=published` and `publicReady=true`.
A successful read-only audit prints `status=verified` and never publishes.
Both compare against the named reference at its native size. Use an approved
reference from outside the submitted package. File audit regenerates the
canonical representation using the current build and rejects even equivalent
paint if the bytes differ. Retain the build and its compression libraries to
reproduce this check. A failure leaves an existing destination untouched.
CLI errors are returned as JSON on stderr with exit code 2 for invalid
arguments, 1 for runtime failure and 3 for a refused delivery.

SVG export considers six integer path layouts. A separate parser rejects
any other markup, duplicate paint, empty geometry, gaps, hidden paths and
out-of-bounds runs. Fully transparent pixels have no geometry. A direction
group containing translucent paint uses `opacity="0.999999"` to composite
its paths together in browsers. This value rounds to full opacity at 8 and
16 bits. It changes the canonical bytes of translucent SVGs. Keep the
original build for audits of earlier files. The renderer checks premultiplied RGBA8. The SVG
represents the reviewed native raster at this resolution. Keep editable
vectors and smooth gradients separately when required.

PNG defaults to `--precision native` and preserves the approved sample values,
including RGB under zero alpha, the transfer function and 8 or 16 bit depth.
The audit reports the count of such hidden nonzero pixels. SVG and SVGZ
default to `--precision srgb8-exact`. A change in sample values after a
round trip fails with `LOSSY_TARGET`. Explicit `--precision srgb8-derived`
authorizes one conversion, records the number of quantized pixels and keeps
the source file untouched. Use the same precision for verification.

This entry point checks the approved appearance and file structure only.
It cannot verify the original edit mask, visual intent or provenance of
replacement pixels. It refuses `redacted`. Never share an editable document,
a sidecar, or a PNG with sensitive hidden channels as a proven removal.
