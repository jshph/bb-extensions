---
name: excalidraw
description: Use when working with .excalidraw drawing files in a BB workspace or explaining the BB Excalidraw panel.
---

# BB Excalidraw

The Excalidraw plugin adds an **Excalidraw** action to an existing thread's
right-panel launcher. The action lists `.excalidraw` files in that thread's
workspace and can create a new drawing at the workspace root.

Opening an `.excalidraw` file uses the **Excalidraw canvas** file opener. Its
toolbar switches between **Canvas** and BB's native **Source** view. Canvas
changes autosave with compare-and-swap protection; if the file changed on disk,
reload it before continuing rather than overwriting the other change.

Drawing files use the standard Excalidraw JSON format and remain ordinary
workspace files that agents can inspect, edit, commit, and share.
