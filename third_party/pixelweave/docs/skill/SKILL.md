---
name: pixelweave-direct-edit
description: Use the Pixelweave 0.4.1 MCP tools to run the unified lossless pixel-SVG editing loop (PNG/JPEG or Pixelweave-converted pixel SVG/SVGZ -> unified 64x64 SpanIndex -> linear-light pixel/vector/warp editing -> lossless pure-vector SVG/SVGZ + PNG). Trigger when asked to edit PNG/JPG images, retouch photos, modify Pixelweave pixel-SVGs, or produce zero-history lossless SVG/SVGZ + PNG deliverables.
---

# Pixelweave 0.4.1 Unified Lossless Pixel-SVG Editing Protocol

**Scope & Single-Pipeline Guarantee**: Pixelweave 0.4.1 targets **PNG / JPEG** sources and **Pixelweave-converted lossless pixel SVG/SVGZ** files (external third-party SVG editors are out of scope). Every imported asset passes strict clean-room `svg_safety` validation into the unified 64×64 `SpanIndex` + 16-bit linear-light workspace. Every delivered SVG/SVGZ is strictly lossless (`max_error = 0`), zero-`<image>`, zero-history, and single-coverage audited.

## MCP Tool Surface (6 Tools)
- **Sole Project-Ledger Visual Write Tool** (`readOnlyHint: false`):
  - `edit` (`schema: "pixelweave/direct-edit/0.4"`, `phase: "draft" | "prepare" | "commit"`):
    - `output`: `{format: "svg"|"svgz"|"png", precision?: "srgb8-derived"|"srgb8-exact"|"native", privacy?: "clean"|"redacted", order?: "color"|"bands"}`
    - `preview` (draft/prepare): `{roi?: [x,y,w,h], zoom?: 1..16, includeStepPreviews?: bool, includeContext?: bool, returnInlineImages?: bool, maxImageBytes?: 16384..4194304}`
    - `commit` (0.4): `{schema, phase: "commit", requestId, base, preparedRequestId, candidate, decisionRef, deliverDir?: string, compress?: bool}`
- **File-Output Format Helpers** (`readOnlyHint: false`, default `force: false` — refuse silent overwrite):
  - `convert` (`{input, output, mode?: "spans"|"exact"|"trace"|"gradient", order?: "color"|"bands", force?: bool}` — accepts `.png`, `.jpg`, `.jpeg`)
  - `render` (`{input, output, force?: bool}` — enforces `svg_safety` before rendering `.svg`/`.svgz` to lossless `.png`)
- **Strictly Read-Only Tools** (`readOnlyHint: true`):
  - `observe` (`{project, view?: {crop?: [x,y,w,h], zoom?: 1..16, grid?: int, sampleMetrics?: bool, includePixels?: bool, includeGeometry?: bool, mask?: string, returnInlineImage?: bool, maxImageBytes?: int}}` — note: `pixels` is ALWAYS the 64-hex revision SHA-256 digest; `includePixels: true` returns the RGBA matrix under `pixelValues`)
  - `verify` (`{project, revision?: string}`)
  - `audit` (project mode `{project, file, format, precision, privacy, revision?}` OR standalone mode `{file, reference, format?, precision?}`)

## Step 1: Observe & Counterfactual Physical Reasoning (Before Any Draft)

Never treat a visual edit as an isolated sticker or local paint-over. Inspect the ROI via `observe` (`view: {crop, zoom: 4, sampleMetrics: true, includeGeometry: true, returnInlineImage: true}`) and run a **4-dimension counterfactual physical check**: *"If this target change actually happened in physical reality inside this scene, what MUST change simultaneously in neighboring regions?"*

1. **Geometry & Topology (Structure / Space / Continuity)**
   - Does the change require space, an opening, a contact shift, or continuous surface deformation in adjacent geometry?
   - Are rigid anchors nearby that must stay fixed while soft/articulated neighbors move?
   - **Action**: Apply `mesh_warp` (`mode: "handles"` with `pins` + `handles` `push`/`expand` & optional `strength`, or `ribbon`/`grid`) BEFORE synthesizing or painting new material so neighboring surfaces deform physically first.
2. **Light Transport & Media (Shadows / Reflections / Ambient Occlusion / Bounces)**
   - Does adding, removing, or moving matter cast a new contact shadow, deepen crevice AO, alter a reflection, or bounce colored light onto nearby surfaces?
   - **Action**: Couple `sculpt` (`shapes`, `lightDir`, `wrapSss`, `creviceAo`), `diffusion_curves` (multi-level Poisson-AMG linear-light color diffusion), `vector` (`blendMode: "multiply"` soft contact shadow), or `adjust` aligned to `estimatedLightDir`.
3. **Occlusion & Depth (Z-Order / Edge Integration / Overlapping Foreground)**
   - What foreground elements (strands, edges, frames, specular rims, thin structures) sit in front of the edited region and must remain unbroken on top?
   - **Action**: Order `changes[]` back-to-front, protect untouched areas with `selection.protect`, and restore foreground overlaps with `pixel_patch` or `texture_transfer` (`donorRect`, `strength`, `blurRadius`).
4. **Optics & Material (Camera PSF / Sensor Noise / Surface Micro-Texture / Alpha)**
   - Does the edited region match surrounding focus blur (`estimatedPsfSigma`), grain (`estimatedNoiseSigma`), and surface texture?
   - **Action**: Match optical sharpness and grain via `matchCamera: true`, `texture_transfer`, or `sculpt` + `featherPx`. Set `lockAlpha: false` explicitly on `pixel_patch`/`sculpt`/`diffusion_curves` when alpha modification is intended.

## Step 2: Iterate in `phase: "draft"` + Adversarial Visual Critique

1. Call `edit` with `phase: "draft"` (zero ledger writes, zero `epoch` bump). Pass `preview: {roi, returnInlineImages: true, includeContext: true}` when you need both zoomed detail and 1× scene context.
2. Inspect the automatically generated side-by-side **`compare-roi.png`** (Left: Before | Right: After, zoomed 400%) and optional **`context-1x.png`**.
3. **Adversarial Visual Critique (Mandatory before `prepare`)**:
   - Act as a skeptical reviewer trying to spot a fake: check for **physical contradictions** (unopened seams, missing contact shadows, broken overlaps), **optical mismatches** (plastic smoothness, halo seams, wrong noise/PSF), and **collateral drift** outside the target.
   - If ANY artifact is visible at 400%, refine `changes[]`, `pins`/`handles`, shading, or edge integration and re-run `draft`.

## Step 3: Prepare (10 Diagnostic Checks), Authorize, Commit & Audit

1. Call `edit` with `phase: "prepare"` and inspect all **10 diagnostic checks** (`copy`, `structure`, `light`, `detail`, `contact`, `occlusion`, `material`, `intent`, `vector_seam`, `warp_distortion`).
2. Obtain host `authorize` (`decisionRef`), then call `edit` with `phase: "commit"` passing `deliverDir` (and optional `compress: true` for `.svgz`) — or via CLI `--deliver-dir DIR [--compress]` — for atomic 4-artifact bundle delivery (`original.png`, `original.svg[z]`, `edited.svg[z]`, `edited.png`). Retrying the exact same `commit` with `deliverDir` is idempotent and tamper-checked.
3. Independently verify `edited.svg[z]` vs `edited.png` via `audit` (`{file, reference}` -> `max_error = 0`, zero `<image>`, zero history).

## Security & Contract Invariants
- Hard write clip: every primitive is strictly clipped to `W = bounds ∩ mask \ protect` inside a localized `WorkWindow`.
- Recoverable errors: on `STALE_PARENT` or `INVALID_INPUT`, read `currentRevision`, `currentEpoch`, `allowedFields`, and `hint` from the error payload and retry cleanly.
- Privacy isolation: `privacy: "redacted"` enforces zero-leak `blocked_read` checks, requires 3-counterfactual byte-identical removal proof, and refuses unredacted 4-artifact bundle export (`deliver-bundle` / `commit --deliver-dir`).
