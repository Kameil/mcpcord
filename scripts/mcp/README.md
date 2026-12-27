# Vesktop MCP Tools

Lightweight local automation helpers for Vesktop over Chrome DevTools Protocol (`127.0.0.1:9222`).

- `vesktop-mcp`: Launches Vesktop with localhost-only CDP and RAM-saving Chromium flags.
- `vesktop-mcp.desktop`: Desktop entry (`Vesktop (MCP + Leve)`).
- `vesktop-mcp-server.cjs`: Zero-dependency stdio MCP server (`list_accounts`, `switch_account`, `list_guilds`, `open_channel`, `read_recent_messages`, `send_chat_message`, `list_unread_mention_channels`). Never exposes Discord tokens or cookies.
- `vesktop-switch`: CLI shortcut to list or switch saved accounts in `MultiAccountStore`.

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
