# BB Excalidraw

A BB plugin that embeds the official Excalidraw React editor in BB's tileable
right panel. It follows the local-first file model popularized by the Obsidian
Excalidraw plugin while using standard `.excalidraw` JSON files in the active
BB workspace.

## Features

- Tileable Excalidraw launcher in each thread's right panel
- Recursive workspace drawing browser and new-drawing creation
- `.excalidraw` file opener with Canvas / Source switching
- Debounced autosave with SHA-256 compare-and-swap conflict detection
- Standard Excalidraw JSON compatible with excalidraw.com and other editors

## Development

```sh
npm install --include=dev
bb plugin build
bb plugin install .
```

The editor package loads Excalidraw's fonts from its upstream CDN by default,
matching the package's documented embedding behavior.
