# mcpcord

A lightweight Vencord/Vesktop fork with a **built-in MCP server** (`McpBridge v2.1.0` — 48 tools, 8 resources, and 3 templates) and a minimal build mode (`VENCORD_MINIMAL=1`) to significantly reduce RAM usage.

## What's included

- **`VENCORD_MINIMAL=1`**: strips non-essential plugins at build time without deleting them from the repository (much smaller `vencordDesktopRenderer.js` bundle).
- **`src/api/McpBridge.ts`**: in-memory bridge for Vesktop (account switching, reading/sending messages, navigation, plugins, themes, voice, etc. — never exposes tokens).
- **`scripts/mcp/`**:
  - `vesktop-mcp-server.cjs`: zero-dependency stdio MCP server.
  - `vesktop-mcp`: Vesktop launcher with CDP on `127.0.0.1:9222` and low-RAM flags.
  - `vesktop-switch`: CLI shortcut to switch saved accounts in `MultiAccountStore`.
  - `test-mcp-server.mjs`: local test suite for the MCP server.

---

## How to use

### 1. Build and install into Vesktop

```bash
pnpm install
VENCORD_MINIMAL=1 pnpm build -- --disable-updater
cp dist/vencordDesktop* ~/.config/vesktop/sessionData/vencordFiles/
```

To keep extra plugins in the minimal build:

```bash
VENCORD_MINIMAL=1 VENCORD_KEEP_PLUGINS=plugin1,plugin2 pnpm build -- --disable-updater
```

### 2. Install the MCP helpers

```bash
cp scripts/mcp/vesktop-mcp scripts/mcp/vesktop-mcp-server.cjs scripts/mcp/vesktop-switch ~/.local/bin/
chmod +x ~/.local/bin/vesktop-mcp ~/.local/bin/vesktop-mcp-server.cjs ~/.local/bin/vesktop-switch
```

*(Optional)* Install the desktop shortcut:

```bash
cp scripts/mcp/vesktop-mcp.desktop ~/.local/share/applications/
```

### 3. Launch Vesktop in MCP mode

```bash
vesktop-mcp
```

This starts Vesktop with `--remote-debugging-address=127.0.0.1 --remote-debugging-port=9222` (localhost only) and memory-saving flags.

### 4. Configure your MCP client (`mcp_config.json`)

```json
{
  "mcpServers": {
    "vesktop-control": {
      "command": "node",
      "args": ["/home/YOUR_USER/.local/bin/vesktop-mcp-server.cjs"]
    }
  }
}
```

### 5. Test

```bash
node scripts/mcp/test-mcp-server.mjs
```

List or switch saved accounts from the terminal:

```bash
vesktop-switch
vesktop-switch <username-or-id>
```

---

## Main tools

- **Accounts:** `list_accounts`, `switch_account`, `get_user_info`, `set_status`
- **Navigation:** `list_guilds`, `list_channels`, `list_dms`, `open_channel`, `open_dm`, `get_current_context`
- **Messages:** `read_recent_messages` (with recursive Components V2 text extraction), `search_messages`, `send_chat_message`, `send_message`, `send_and_wait_reply`, `react_message`, `click_message_button`
- **Vencord:** `get_vencord_info`, `list_plugins`, `set_plugin_enabled`, `list_themes`, `show_toast`

See [scripts/mcp/README.md](scripts/mcp/README.md) for more details.
