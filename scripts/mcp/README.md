# Vesktop & Vencord MCP Tools

Lightweight zero-dependency local automation layer for **Vesktop/Discord** and **Vencord** over Chrome DevTools Protocol (`127.0.0.1:9222`), backed by the typed in-client bridge [`Vencord.Api.McpBridge`](../../src/api/McpBridge.ts).

## Components

- `vesktop-mcp`: Launches Vesktop with localhost-only CDP and RAM-saving Chromium flags.
- `vesktop-mcp.desktop`: Desktop entry (`Vesktop (MCP + Leve)`).
- `vesktop-mcp-server.cjs`: Zero-dependency stdio MCP server exposing **47 tools** and **11 resources/templates** with persistent CDP WebSocket reconnection, strict `127.0.0.1` binding, and zero token/cookie exposure.
- `vesktop-switch`: CLI shortcut to list or switch saved accounts in `MultiAccountStore`.
- `test-mcp-server.mjs`: Automated protocol, routing, and guardrail test suite (`node scripts/mcp/test-mcp-server.mjs`).

## Capabilities

### Discord Control
- **Context & Accounts**: `get_current_context`, `list_accounts`, `switch_account`
- **Discovery & Navigation**: `list_guilds`, `list_channels`, `list_dms`, `open_channel`, `open_dm`, `list_unread_mention_channels`, `list_unread_summary`, `search_users`, `get_user_info`
- **Structured Messages**: `read_recent_messages` (via `MessageStore` with embeds, attachments, reactions, buttons, selects), `send_message` (direct + replies), `send_chat_message`, `edit_message`, `delete_message`, `react_message`, `mark_as_read`, `search_messages`, `wait_for_message` (event-driven via `FluxDispatcher`)
- **Bots & UI Components**: `click_message_button`, `select_message_menu`, `submit_modal`, `list_slash_commands`, `run_vencord_command`
- **Voice & Presence**: `get_voice_state`, `join_voice_channel`, `leave_voice_channel`, `set_audio_state`, `set_status`

### Vencord Control & Diagnostics
- **Runtime & Patches**: `get_vencord_info`, `get_patch_status`, `open_vencord_settings`, `show_toast`, `relaunch_client`
- **Plugins**: `list_plugins`, `get_plugin`, `set_plugin_enabled`, `set_plugin_setting`
- **Settings, QuickCSS & Themes**: `get_vencord_settings`, `set_vencord_setting`, `get_quick_css`, `set_quick_css`, `list_themes`, `set_theme_enabled`, `set_theme_links`

### MCP Resources
- Static: `discord://context`, `discord://accounts`, `discord://guilds`, `discord://dms`, `discord://unread`, `vencord://info`, `vencord://plugins`, `vencord://quickcss`
- Templates: `discord://guild/{guildId}/channels`, `discord://channel/{channelId}/messages`, `vencord://plugin/{name}`

## Environment Variables (Optional)

- `VESKTOP_CDP_PORT`: Local CDP port (default `9222`).
- `VESKTOP_CDP_TIMEOUT_MS`: Per-call CDP timeout in ms (default `20000`).
- `VESKTOP_MCP_READONLY=1`: Blocks all mutating tools (send/edit/delete/react/switch/plugin/setting/theme/relaunch).
- `VESKTOP_MCP_ALLOWED_GUILDS=id1,id2`: Restricts guild write tools to an allowlist of guild IDs.

## Install

```bash
cp vesktop-mcp vesktop-mcp-server.cjs vesktop-switch ~/.local/bin/
chmod +x ~/.local/bin/vesktop-mcp ~/.local/bin/vesktop-mcp-server.cjs ~/.local/bin/vesktop-switch
cp vesktop-mcp.desktop ~/.local/share/applications/
```

## MCP config example (`~/.gemini/config/mcp_config.json`)

```json
{
  "mcpServers": {
    "vesktop-control": {
      "command": "node",
      "args": ["/home/<user>/.local/bin/vesktop-mcp-server.cjs"]
    },
    "vesktop-devtools": {
      "command": "npx",
      "args": [
        "-y",
        "chrome-devtools-mcp@latest",
        "--browserUrl=http://127.0.0.1:9222",
        "--redactNetworkHeaders",
        "--usageStatistics=false"
      ]
    }
  }
}
```
