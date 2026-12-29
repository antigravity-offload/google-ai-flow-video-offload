# Google AI Flow Video Offload Rules

## 1. When to Use `generate_video_flow`

- Use `generate_video_flow` from `google-ai-flow-video-offload-bridge` (port `19227`) whenever the user asks to generate videos via **Google AI Flow** (`labs.google/fx/tools/flow` / `flow.google.com`), or as a high-bitrate `720p / 24fps` fallback when Google AI Studio Video (`19226`) hits daily quota limits.
- Default settings match the standard Flow sprite workflow: `subMode: "frames"` (帧 / Start-Frame locked for 100% character & green-screen fidelity; also supports `"ingredients"` / 素材), `aspectRatio: "16:9"`, `model: "Omni 1.2 Flash"`, `resolution: "720p"`, `duration: 4`, `count: 1`, `maxCredits: 30`, `ensureAgentOff: true`.
- If `generate_video_flow` is not enabled in the current session's MCP tool list, automatically fall back to the local bridge CLI:
  - macOS / Linux: `node "$HOME/.gemini/config/plugins/google-ai-flow-video-offload/scripts/gen.mjs" --prompt "..." --outputPath "/abs/out.mp4" --subMode frames --aspectRatio 16:9 --model "Omni 1.2 Flash" --resolution 720p --duration 4 --count 1 --firstFrame "/abs/first.png"`
  - Diagnostics: `node "$HOME/.gemini/config/plugins/google-ai-flow-video-offload/scripts/gen.mjs" --status --probeDom`
- Always run `--dryRun` first when testing a new Flow UI change so credits are never burned unexpectedly.

## 2. Credit Protection & Diagnostics

- Never auto-retry a job that timed out after clicking submit (Flow deducts credits on submit).
- Keep the Flow Agent toggle (slashed double-star icon next to `→`) **OFF**; it is NOT an audio mute toggle.
- If `extensionConnected: false`, guide the user to load `~/.gemini/config/plugins/google-ai-flow-video-offload/extension` in `edge://extensions` or `chrome://extensions` with Developer mode enabled, open a Google Flow project tab, and verify the green **`Flow 视频外脑 · 就绪`** island at the top-left corner.
- Never attempt to bypass login or CAPTCHA.
