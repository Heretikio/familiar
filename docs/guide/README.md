# Familiar: feature guide

This folder documents the feature areas of Familiar, one document per area.
Each area is built and documented by one work package:

| Area | Document | In short |
|---|---|---|
| How it all plugs together | [ARCHITECTURE.md](ARCHITECTURE.md) | The registry, the slots, host modules, shared contracts, test helpers. |
| Fewer round trips, smaller outputs | [agent.md](agent.md) | `browser_batch`, budgeted `read_page` and `get_page_text`, better `find`, change summaries, JavaScript dialogs. |
| Permissions and safety | [permissions.md](permissions.md) | Permission modes, per-site approvals, plan approval, untrusted-content markers, injection flagging. |
| Text input | [input.md](input.md) | `form_input` read back and rich text editors, what a click focused, `type` checks, `insert_text`, clipboard shortcuts. |
| Uploads and capture | [media.md](media.md) | `file_upload` path policy, `upload_image` drop at a coordinate, real `gif_creator`, screenshot scale. |
| Chat side panel | [sidepanel.md](sidepanel.md) | In-browser chat against any OpenAI-compatible endpoint (default: a local model). |
| Shortcuts and workflows | [shortcuts.md](shortcuts.md) | Saved prompts and step workflows, schedules, recording to shortcut. |
| Sessions and browsers | [sessions.md](sessions.md) | One tab group per session, cleanup, `list_connected_browsers`, `select_browser`, diagnostics. |
| Setting it up | [setup.md](setup.md) | Registering the MCP server in a client, session names, `host/doctor.js`. |
| Firefox and LibreWolf | [firefox.md](firefox.md) | The shim over `chrome.debugger`, the generated Firefox manifest, installing the XPI, dialogs, what Firefox cannot do. |
| Prompt for a local model | [pi-system-prompt.md](pi-system-prompt.md) | A short system-prompt snippet: untrusted content, when to ask the user, how to read errors. |

All six packages are merged on the `mit` branch together with the extension
core and the host. What changed is in [../../CHANGELOG.md](../../CHANGELOG.md).

## Ground rules

- No domain blocklist. Nothing is blocked unless you configure it.
- Every safety feature is a setting you can change (`get_config`, `set_config`,
  or the settings pages linked from the extension's options page).
- It works with any stdio MCP client. Nothing depends on Claude Code.
- Nothing calls a cloud service by default. The chat side panel talks to the
  endpoint you configure, which defaults to a model on this machine.
- License: to be decided (see `LICENSE`); third-party notices in `THIRD_PARTY_NOTICES`.
