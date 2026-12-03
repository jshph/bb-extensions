---
name: stl-viewer
description: Show STL meshes to the user in BB's interactive 3D viewer (orbit, pan, zoom; works with touch). Use whenever you produce or reference an .stl file the user should look at.
---

# STL Viewer

The STL Viewer plugin registers a file opener for `.stl`. Any `.stl` file the
user opens in BB's right panel renders as an interactive 3D view instead of the
raw-file preview.

## Show an STL to the user

- Open it directly in the user's panel:
  `bb thread open <path/to/model.stl>` (worktree-relative or absolute).
- Or link it in your reply as a normal Markdown file link, e.g.
  `[clip v3 snug](pcb/rendering/clip/omi-pendant-clip-v3top-snug.stl)`.
  Clicking the link opens the viewer. Prefer this over (or alongside)
  static PNG renders when the user needs to inspect shape or fit.

## What the user can do in the viewer

- Touch: one finger orbits, pinch zooms, two fingers pan, double-tap fits.
- Mouse: left-drag orbits, right-drag pans, wheel zooms, double-click fits.
- Toolbar: Fit, Iso/Top/Front/Right presets, wireframe, floor grid, reload.
- Overlay shows bounding-box size in mm (STL units assumed mm), triangle
  count, and file size.

## Constraints

- Binary and ASCII STL are both supported. Z is treated as up.
- The viewer reads the current file on open; after regenerating an STL, the
  user can press Reload (or you can re-open it).
- Very large meshes (≥ ~1M triangles / 50 MB) load but may be slow on phones;
  link a decimated variant for mobile review when practical.
