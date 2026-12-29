---
name: google-ai-flow-video-offload
description: Generate videos via your logged-in Google AI Flow tab (labs.google/fx/tools/flow or flow.google.com, default Video / Frames[帧] Start-Frame locked / 16:9 / Omni 1.2 Flash / 720p / 4s / x1) using the zero-dependency Chrome/Edge MV3 extension + MCP bridge (port 19227) and save lossless MP4 directly to disk.
---

# Google AI Flow Video Offload

Use `generate_video_flow` / `get_flow_video_status` (MCP server `google-ai-flow-video-offload-bridge`, port `19227`) or CLI fallback `scripts/gen.mjs`.

## CLI Fallback

```bash
# Check status & live DOM probe
node "$HOME/.gemini/config/plugins/google-ai-flow-video-offload/scripts/gen.mjs" --status --probeDom

# Dry run (configure popover, verify credits, upload image, fill prompt WITHOUT submitting)
node "$HOME/.gemini/config/plugins/google-ai-flow-video-offload/scripts/gen.mjs" \
  --prompt "..." \
  --outputPath "/abs/out.mp4" \
  --subMode frames \
  --aspectRatio "16:9" \
  --model "Omni 1.2 Flash" \
  --resolution "720p" \
  --duration 4 \
  --count 1 \
  --firstFrame "/abs/ref.png" \
  --dryRun

# Full generation & direct MP4 save
node "$HOME/.gemini/config/plugins/google-ai-flow-video-offload/scripts/gen.mjs" \
  --prompt "..." \
  --outputPath "/abs/out.mp4" \
  --firstFrame "/abs/ref.png"
```
