# Google AI Flow Video Offload

Zero-dependency Antigravity plugin + Chrome/Edge MV3 extension + local MCP/WS bridge (port `19227`) for automated video generation on **Google AI Flow** (`labs.google/fx/*/tools/flow*` & `flow.google.com/*`).

## Features
- **Exact Popover Control**: Video (`视频`), Frames (`帧` — default Start-Frame locked for 100% character fidelity) or Ingredients (`素材`), `16:9` / `9:16`, `Omni 1.2 Flash` model selector, `360p` / `720p` / `1080p`, `3–15s` controlled duration slider, and `x1`–`x4` output count.
- **Credit Protection**: Defaults to `x1`, parses `生成将消耗 N 个点数` against `maxCredits` before submit, locks submit against duplicate clicks, and supports `--dryRun`.
- **Zero-Popup Reference Upload**: Temporarily intercepts `HTMLInputElement.prototype.click` in the page's MAIN world (`chrome.scripting.executeScript`) to inject local PNG/JPG/WebP files with no OS file dialog, with paste/drop fallbacks.
- **Background-Safe Lossless MP4 Download**: Downloads raw MP4 bytes in the MV3 Service Worker via `host_permissions` (bypasses CDN CORS and verifies MP4 `ftyp` magic bytes).
- **Flow Agent Guard**: Explicitly keeps the slashed double-star **Flow Agent** switch OFF so direct generation settings stay visible.

## Install (macOS / Linux)
```bash
bash install.sh
```
Then load `~/.gemini/config/plugins/google-ai-flow-video-offload/extension` in `edge://extensions` or `chrome://extensions` with Developer mode enabled, open a Google Flow project tab, and add `labs.google` / `flow.google.com` to Edge's "Always keep these sites active" list for background generation.
