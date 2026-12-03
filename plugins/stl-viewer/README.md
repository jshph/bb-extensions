# bb-plugin-stl-viewer

BB file opener for `.stl` files: a Three.js viewer with OrbitControls tuned for
mouse and touch (one-finger orbit, pinch zoom, two-finger pan, double-tap fit),
view presets, wireframe, grid, and a size/triangle readout.

The server resolves the opener's `(source, path)` to a host path and returns a
short-lived `bb.sdk.files.createPreview` URL, so large binary STLs stream
directly to the browser instead of going through RPC as base64.

```
npm install --include=dev
bb plugin build
bb plugin install .
```
