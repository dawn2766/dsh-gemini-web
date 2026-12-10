Connect a self-hosted or third-party Gemini Web site directly to DeepSeek Harness as a native model provider (`Gemini-Web`). Requests run in-process over the site's HTTP protocol with no gateway and no local port.

### Highlights

- **Native models**: Provides `gemini-auto`, `gemini-hydrogen`, and `gemini-neon`, with Low / Medium / High thinking levels.
- **Rich sessions**: Streams responses and thinking steps, reuses multi-turn threads, supports image inputs and generated media display, and bridges tool calls.
- **Local credentials**: Site URL, account credentials, and session cookies stay in this machine's credential store and are reused across restarts.
- **Resilient recovery**: Heals expired sessions, switches cars with typed cooldowns, respells content-filter hits, and fails fast on persistent canned refusals.

### Quick start

Enter your site address, user name, and password in **Settings** below and click **Save and connect**. Once connected, pick a `Gemini-Web` model in the chat model selector.

### Notes

- This is not the official Gemini API; availability, quotas, and features depend on the connected site.
- Credentials are stored only on this machine and are never bundled with the plugin.
- Defaults to a 400K context window (configurable in Settings below); oversized replays surface as context-window errors so the harness can compact.
