#!/usr/bin/env node
/**
 * Zero-dependency MCP server (stdio JSON-RPC 2.0) for high-level
 * Vesktop/Discord & Vencord control over local CDP (127.0.0.1:9222).
 *
 * Security:
 * - Connects strictly to 127.0.0.1 (no remote hosts).
 * - Never reads, logs, or returns Discord tokens or cookies.
 * - Optional VESKTOP_MCP_READONLY=1 blocks all mutating tools.
 * - Optional VESKTOP_MCP_ALLOWED_GUILDS=id1,id2 restricts guild write tools.
 */

const http = require("http");
const readline = require("readline");

const CDP_HOST = "127.0.0.1";
const CDP_PORT = Number(process.env.VESKTOP_CDP_PORT || 9222);
const CDP_CALL_TIMEOUT_MS = Number(process.env.VESKTOP_CDP_TIMEOUT_MS || 20000);
const READONLY_MODE = process.env.VESKTOP_MCP_READONLY === "1" || process.env.VESKTOP_MCP_READONLY === "true";
const ALLOWED_GUILDS = new Set(
  String(process.env.VESKTOP_MCP_ALLOWED_GUILDS || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
);

const WRITE_TOOLS = new Set([
  "switch_account",
  "send_chat_message",
  "send_message",
  "send_and_wait_reply",
  "edit_message",
  "delete_message",
  "react_message",
  "mark_as_read",
  "click_message_button",
  "select_message_menu",
  "submit_modal",
  "run_vencord_command",
  "join_voice_channel",
  "leave_voice_channel",
  "set_audio_state",
  "set_status",
  "set_plugin_enabled",
  "set_plugin_setting",
  "set_vencord_setting",
  "set_quick_css",
  "set_theme_enabled",
  "set_theme_links",
  "show_toast",
  "relaunch_client",
]);

const GUILD_SCOPED_WRITE_TOOLS = new Set([
  "send_chat_message",
  "send_message",
  "send_and_wait_reply",
  "edit_message",
  "delete_message",
  "react_message",
  "click_message_button",
  "select_message_menu",
  "submit_modal",
]);

function getPageTarget() {
  return new Promise((resolve, reject) => {
    const req = http.get(`http://${CDP_HOST}:${CDP_PORT}/json/list`, (res) => {
      let data = "";
      res.on("data", (chunk) => (data += chunk));
      res.on("end", () => {
        try {
          const pages = JSON.parse(data);
          const page = pages.find((p) => p.type === "page");
          if (!page) reject(new Error("No Vesktop page target found on CDP"));
          else resolve(page);
        } catch (e) {
          reject(e);
        }
      });
    });
    req.on("error", () =>
      reject(new Error(`Vesktop CDP unreachable at ${CDP_HOST}:${CDP_PORT}. Launch with vesktop-mcp.`))
    );
    req.setTimeout(3000, () => req.destroy(new Error("CDP discovery timed out")));
  });
}

function createCDPClient() {
  let ws = null;
  let wsUrl = null;
  let nextId = 1;
  const pending = new Map();

  function resetConnection(reason) {
    for (const [, entry] of pending) {
      clearTimeout(entry.timer);
      entry.reject(new Error(reason || "CDP WebSocket closed"));
    }
    pending.clear();
    if (ws) {
      try {
        ws.close();
      } catch {
        // ignore
      }
      ws = null;
      wsUrl = null;
    }
  }

  async function ensureConnected() {
    if (ws && ws.readyState === 1) return;
    resetConnection("Reconnecting CDP WebSocket");

    const page = await getPageTarget();
    wsUrl = page.webSocketDebuggerUrl;
    const socket = new WebSocket(wsUrl);

    await new Promise((resolve, reject) => {
      const onOpen = () => {
        socket.removeEventListener("error", onErr);
        resolve();
      };
      const onErr = (e) => {
        socket.removeEventListener("open", onOpen);
        reject(e.error || new Error("CDP WebSocket connection failed"));
      };
      socket.addEventListener("open", onOpen, { once: true });
      socket.addEventListener("error", onErr, { once: true });
    });

    socket.addEventListener("message", (ev) => {
      let msg;
      try {
        msg = JSON.parse(ev.data);
      } catch {
        return;
      }
      if (msg.id !== undefined && pending.has(msg.id)) {
        const entry = pending.get(msg.id);
        pending.delete(msg.id);
        clearTimeout(entry.timer);
        if (msg.error) entry.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
        else entry.resolve(msg.result);
      }
    });

    socket.addEventListener("close", () => {
      if (ws === socket) resetConnection("CDP WebSocket closed");
    });
    socket.addEventListener("error", () => {
      if (ws === socket) resetConnection("CDP WebSocket error");
    });

    ws = socket;
  }

  async function send(method, params = {}, timeoutMs = CDP_CALL_TIMEOUT_MS) {
    await ensureConnected();
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`CDP call timed out after ${timeoutMs}ms: ${method}`));
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer });
      try {
        ws.send(JSON.stringify({ id, method, params }));
      } catch (e) {
        clearTimeout(timer);
        pending.delete(id);
        resetConnection(e.message);
        reject(e);
      }
    });
  }

  async function evalInPage(expression, timeoutMs = CDP_CALL_TIMEOUT_MS) {
    const res = await send(
      "Runtime.evaluate",
      { expression, returnByValue: true, awaitPromise: true },
      timeoutMs
    );
    if (res.exceptionDetails) {
      const desc =
        res.exceptionDetails.exception?.description ||
        res.exceptionDetails.text ||
        "Page evaluation failed";
      throw new Error(desc);
    }
    return res.result?.value;
  }

  async function callBridge(method, args = [], timeoutMs = CDP_CALL_TIMEOUT_MS) {
    const serializedArgs = args.map((a) => (a === undefined ? "null" : JSON.stringify(a))).join(", ");
    return evalInPage(
      `(async () => {
        const b = window.Vencord?.Api?.McpBridge;
        if (!b || typeof b[${JSON.stringify(method)}] !== "function") {
          throw new Error("Vencord.Api.McpBridge.${method} is unavailable. Build/inject MCPcord Vencord first.");
        }
        return await b[${JSON.stringify(method)}](${serializedArgs});
      })()`,
      timeoutMs
    );
  }

  async function hasBridge() {
    return Boolean(await evalInPage(`Boolean(window.Vencord?.Api?.McpBridge)`));
  }

  return { send, evalInPage, callBridge, hasBridge, close: () => resetConnection("Shutdown") };
}

const cdp = createCDPClient();

const TOOLS = [
  // --- Context & Accounts ---
  {
    name: "get_current_context",
    description: "Get the currently active Discord account, selected guild, selected channel, voice state, URL, and MCP bridge version.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "list_accounts",
    description: "List the currently active Discord account and saved accounts in Vesktop's MultiAccountStore (never exposes tokens).",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "switch_account",
    description: "Switch Vesktop to another saved Discord account by username substring or user ID using Discord's native in-memory account switcher.",
    inputSchema: {
      type: "object",
      properties: {
        account: { type: "string", description: "Username (or substring) or Discord user ID." },
        wait_ms: { type: "number", description: "Wait time after switching (default 4500ms)." },
      },
      required: ["account"],
      additionalProperties: false,
    },
  },

  // --- Discovery & Navigation ---
  {
    name: "list_guilds",
    description: "List all guilds the active account belongs to, with member count, unread status, and mention count.",
    inputSchema: {
      type: "object",
      properties: {
        filter: { type: "string", description: "Optional case-insensitive substring or guild ID filter." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "list_channels",
    description: "List visible channels and active threads in a guild.",
    inputSchema: {
      type: "object",
      properties: {
        guild_id: { type: "string", description: "Guild ID." },
        filter: { type: "string", description: "Optional case-insensitive channel name/ID filter." },
        include_categories: { type: "boolean", description: "Include category channels (default false)." },
      },
      required: ["guild_id"],
      additionalProperties: false,
    },
  },
  {
    name: "list_dms",
    description: "List private DMs and group DMs ordered by recency.",
    inputSchema: {
      type: "object",
      properties: {
        filter: { type: "string", description: "Optional filter by username, group name, or ID." },
        limit: { type: "number", description: "Max DMs to return (default 30, max 100)." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "open_channel",
    description: "Navigate Vesktop to a Discord guild channel or DM channel (guild_id is resolved automatically if omitted).",
    inputSchema: {
      type: "object",
      properties: {
        guild_id: { type: "string", description: "Optional Guild ID or '@me' for DMs (auto-resolved from ChannelStore when omitted)." },
        channel_id: { type: "string", description: "Channel ID." },
      },
      required: ["channel_id"],
      additionalProperties: false,
    },
  },
  {
    name: "open_dm",
    description: "Open or create a DM channel with a user by user ID.",
    inputSchema: {
      type: "object",
      properties: {
        user_id: { type: "string", description: "Discord user ID." },
      },
      required: ["user_id"],
      additionalProperties: false,
    },
  },
  {
    name: "list_unread_mention_channels",
    description: "List channels with unread mentions in a specific guild for the active account.",
    inputSchema: {
      type: "object",
      properties: {
        guild_id: { type: "string", description: "Guild ID to inspect." },
      },
      required: ["guild_id"],
      additionalProperties: false,
    },
  },
  {
    name: "list_unread_summary",
    description: "Summarize unread channels and mentions across all guilds and DMs.",
    inputSchema: {
      type: "object",
      properties: {
        only_mentions: { type: "boolean", description: "Only return channels/DMs with mentions (default false)." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "search_users",
    description: "Search cached users, friends, and guild members by username, global name, nickname, or ID.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Search text or user ID." },
        guild_id: { type: "string", description: "Optional guild ID to include guild members." },
        limit: { type: "number", description: "Max results (default 20, max 50)." },
      },
      required: ["query"],
      additionalProperties: false,
    },
  },
  {
    name: "get_user_info",
    description: "Get cached user info, online status, friend/block state, and guild member details.",
    inputSchema: {
      type: "object",
      properties: {
        user_id: { type: "string", description: "Discord user ID." },
        guild_id: { type: "string", description: "Optional guild ID for member info." },
      },
      required: ["user_id"],
      additionalProperties: false,
    },
  },

  // --- Messages ---
  {
    name: "read_recent_messages",
    description: "Read structured recent messages from MessageStore for any channel (defaults to currently open channel) including full content, embeds, attachments, reactions, and bot buttons/selects.",
    inputSchema: {
      type: "object",
      properties: {
        channel_id: { type: "string", description: "Optional channel ID (defaults to currently open channel)." },
        limit: { type: "number", description: "Number of recent messages (default 20, max 100)." },
        before: { type: "string", description: "Optional message ID to paginate backwards from." },
        fetch: { type: "boolean", description: "Force fetching from Discord API (default false)." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "send_message",
    description: "Send a message directly to any channel via Discord's MessageActions (supports replies without switching channels; fast timeout guard prevents hangs after account switching).",
    inputSchema: {
      type: "object",
      properties: {
        text: { type: "string", description: "Message content to send." },
        channel_id: { type: "string", description: "Optional channel ID (defaults to currently open channel)." },
        reply_to_message_id: { type: "string", description: "Optional message ID to reply to." },
        mention_replied_user: { type: "boolean", description: "Ping the replied user (default false)." },
        timeout_ms: { type: "number", description: "Max time to wait for send acknowledgement (default 8000ms)." },
      },
      required: ["text"],
      additionalProperties: false,
    },
  },
  {
    name: "send_and_wait_reply",
    description: "Send a bot command and wait for a fresh reply (reads content, embeds, and Components V2 text), automatically flagging cooldown (⏳) or captcha, with optional pacing and confirm button auto-click.",
    inputSchema: {
      type: "object",
      properties: {
        text: { type: "string", description: "Message/command content to send." },
        channel_id: { type: "string", description: "Optional channel ID (defaults to currently open channel)." },
        from_author_id: { type: "string", description: "Optional bot/user ID to match reply from." },
        contains: { type: "string", description: "Optional case-insensitive substring to match in reply content, embeds, or Components V2 text." },
        timeout_ms: { type: "number", description: "Max wait time for reply in ms (default 12000, max 30000)." },
        confirm_button: { type: "string", description: "Optional button label substring to click on the reply (aborted on cooldown/captcha)." },
        min_interval_ms: { type: "number", description: "Optional per-channel cooldown spacing in ms (e.g. 7500)." },
        reply_to_message_id: { type: "string", description: "Optional message ID to reply to." },
        mention_replied_user: { type: "boolean", description: "Ping the replied user (default false)." },
      },
      required: ["text"],
      additionalProperties: false,
    },
  },
  {
    name: "send_chat_message",
    description: "Type and send a message in the currently open Discord channel via the UI textbox, then return the latest message.",
    inputSchema: {
      type: "object",
      properties: {
        text: { type: "string", description: "Message text to send." },
        wait_ms: { type: "number", description: "Milliseconds to wait for response (default 2500ms)." },
      },
      required: ["text"],
      additionalProperties: false,
    },
  },
  {
    name: "edit_message",
    description: "Edit an existing message authored by the active account.",
    inputSchema: {
      type: "object",
      properties: {
        message_id: { type: "string", description: "Message ID to edit." },
        text: { type: "string", description: "New message content." },
        channel_id: { type: "string", description: "Optional channel ID (defaults to current channel)." },
      },
      required: ["message_id", "text"],
      additionalProperties: false,
    },
  },
  {
    name: "delete_message",
    description: "Delete a message by ID.",
    inputSchema: {
      type: "object",
      properties: {
        message_id: { type: "string", description: "Message ID to delete." },
        channel_id: { type: "string", description: "Optional channel ID (defaults to current channel)." },
      },
      required: ["message_id"],
      additionalProperties: false,
    },
  },
  {
    name: "react_message",
    description: "Add or remove an emoji reaction on a message (supports Unicode emoji like '🔥' or custom 'name:id').",
    inputSchema: {
      type: "object",
      properties: {
        message_id: { type: "string", description: "Message ID." },
        emoji: { type: "string", description: "Unicode emoji or custom emoji ('name:id' or '<:name:id>')." },
        remove: { type: "boolean", description: "Remove reaction instead of adding (default false)." },
        channel_id: { type: "string", description: "Optional channel ID (defaults to current channel)." },
      },
      required: ["message_id", "emoji"],
      additionalProperties: false,
    },
  },
  {
    name: "mark_as_read",
    description: "Mark a channel as read.",
    inputSchema: {
      type: "object",
      properties: {
        channel_id: { type: "string", description: "Optional channel ID (defaults to current channel)." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "search_messages",
    description: "Search messages in a guild or channel using Discord's native search API.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Search text." },
        guild_id: { type: "string", description: "Guild ID (defaults to currently selected guild)." },
        channel_id: { type: "string", description: "Optional channel ID filter." },
        author_id: { type: "string", description: "Optional author user ID filter." },
        limit: { type: "number", description: "Max results (default 15, max 25)." },
      },
      required: ["query"],
      additionalProperties: false,
    },
  },
  {
    name: "wait_for_message",
    description: "Wait for a matching MESSAGE_CREATE or MESSAGE_UPDATE event via FluxDispatcher instead of fixed sleeps.",
    inputSchema: {
      type: "object",
      properties: {
        channel_id: { type: "string", description: "Channel ID to watch (defaults to current channel)." },
        from_author_id: { type: "string", description: "Optional author/bot user ID to filter by." },
        contains: { type: "string", description: "Optional case-insensitive substring to match in content or embeds." },
        timeout_ms: { type: "number", description: "Timeout in ms (default 10000, max 30000)." },
      },
      additionalProperties: false,
    },
  },

  // --- Bot & UI Interactions ---
  {
    name: "click_message_button",
    description: "Click a button component on a visible message by label substring or 0-based index.",
    inputSchema: {
      type: "object",
      properties: {
        message_id: { type: "string", description: "Message ID." },
        button: {
          oneOf: [{ type: "string" }, { type: "number" }],
          description: "Button label substring or 0-based index.",
        },
        channel_id: { type: "string", description: "Optional channel ID." },
      },
      required: ["message_id", "button"],
      additionalProperties: false,
    },
  },
  {
    name: "select_message_menu",
    description: "Open a select menu on a visible message and select one or more option labels.",
    inputSchema: {
      type: "object",
      properties: {
        message_id: { type: "string", description: "Message ID." },
        options: {
          type: "array",
          items: { type: "string" },
          description: "Option label substrings to select.",
        },
        menu_index: { type: "number", description: "0-based select menu index on the message (default 0)." },
        channel_id: { type: "string", description: "Optional channel ID." },
      },
      required: ["message_id", "options"],
      additionalProperties: false,
    },
  },
  {
    name: "submit_modal",
    description: "Fill fields in the currently open Discord modal dialog and click its submit button.",
    inputSchema: {
      type: "object",
      properties: {
        fields: {
          type: "object",
          additionalProperties: { type: "string" },
          description: "Map of field label/placeholder substring (or '0', '1' index) to value.",
        },
        submit_button: { type: "string", description: "Optional submit button label substring." },
      },
      required: ["fields"],
      additionalProperties: false,
    },
  },
  {
    name: "list_slash_commands",
    description: "List available Vencord slash commands and Discord application commands in a channel.",
    inputSchema: {
      type: "object",
      properties: {
        channel_id: { type: "string", description: "Optional channel ID (defaults to current channel)." },
        filter: { type: "string", description: "Optional name/description substring filter." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "run_vencord_command",
    description: "Execute a registered Vencord slash command directly by name.",
    inputSchema: {
      type: "object",
      properties: {
        command: { type: "string", description: "Command name (with or without leading '/')." },
        args: {
          type: "object",
          description: "Optional key-value map of command arguments.",
        },
        channel_id: { type: "string", description: "Optional channel ID (defaults to current channel)." },
      },
      required: ["command"],
      additionalProperties: false,
    },
  },

  // --- Voice & Presence ---
  {
    name: "get_voice_state",
    description: "Get current voice connection state and participants in the active voice channel or guild.",
    inputSchema: {
      type: "object",
      properties: {
        guild_id: { type: "string", description: "Optional guild ID to list voice participants across its channels." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "join_voice_channel",
    description: "Join a voice channel by ID.",
    inputSchema: {
      type: "object",
      properties: {
        channel_id: { type: "string", description: "Voice channel ID." },
      },
      required: ["channel_id"],
      additionalProperties: false,
    },
  },
  {
    name: "leave_voice_channel",
    description: "Disconnect from the current voice channel.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "set_audio_state",
    description: "Set self-mute and/or self-deaf audio states.",
    inputSchema: {
      type: "object",
      properties: {
        mute: { type: "boolean", description: "Desired self-mute state." },
        deaf: { type: "boolean", description: "Desired self-deaf state." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "set_status",
    description: "Update Discord online status and/or custom status text.",
    inputSchema: {
      type: "object",
      properties: {
        status: { type: "string", enum: ["online", "idle", "dnd", "invisible"], description: "Presence status." },
        custom_text: { type: ["string", "null"], description: "Custom status text, or null/empty to clear." },
      },
      additionalProperties: false,
    },
  },

  // --- Vencord Control & Diagnostics ---
  {
    name: "get_vencord_info",
    description: "Get Vencord runtime info, build flags, plugin counts, pending patches count, QuickCSS state, and active themes.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "list_plugins",
    description: "List Vencord plugins with enabled/started state, restart requirement, dependencies, and setting keys.",
    inputSchema: {
      type: "object",
      properties: {
        filter: { type: "string", description: "Optional case-insensitive name/description filter." },
        enabled_only: { type: "boolean", description: "Only show enabled plugins (default false)." },
        has_settings: { type: "boolean", description: "Only show plugins with configurable settings (default false)." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "get_plugin",
    description: "Get full metadata and all settings (schema, defaults, options, current values) for a Vencord plugin.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "Plugin name (case-insensitive)." },
      },
      required: ["name"],
      additionalProperties: false,
    },
  },
  {
    name: "set_plugin_enabled",
    description: "Enable or disable a Vencord plugin (starts/stops live when no restart is required, or reports restartRequired).",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "Plugin name." },
        enabled: { type: "boolean", description: "True to enable, false to disable." },
      },
      required: ["name", "enabled"],
      additionalProperties: false,
    },
  },
  {
    name: "set_plugin_setting",
    description: "Update a specific setting on a Vencord plugin.",
    inputSchema: {
      type: "object",
      properties: {
        plugin: { type: "string", description: "Plugin name." },
        key: { type: "string", description: "Setting key." },
        value: { description: "New setting value." },
      },
      required: ["plugin", "key", "value"],
      additionalProperties: false,
    },
  },
  {
    name: "get_vencord_settings",
    description: "Get non-sensitive top-level Vencord settings.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "set_vencord_setting",
    description: "Update a safe top-level Vencord setting (e.g., useQuickCss, autoUpdate, frameless, notifications).",
    inputSchema: {
      type: "object",
      properties: {
        key: { type: "string", description: "Top-level Vencord setting key." },
        value: { description: "New value." },
      },
      required: ["key", "value"],
      additionalProperties: false,
    },
  },
  {
    name: "get_quick_css",
    description: "Read current Vencord QuickCSS content and enabled state.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "set_quick_css",
    description: "Update Vencord QuickCSS live and optionally enable/disable QuickCSS.",
    inputSchema: {
      type: "object",
      properties: {
        css: { type: "string", description: "CSS content." },
        enable: { type: "boolean", description: "Optional flag to enable or disable useQuickCss." },
      },
      required: ["css"],
      additionalProperties: false,
    },
  },
  {
    name: "list_themes",
    description: "List local Vencord themes and online theme CSS links.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "set_theme_enabled",
    description: "Enable or disable a local Vencord theme by filename.",
    inputSchema: {
      type: "object",
      properties: {
        file_name: { type: "string", description: "Theme filename (e.g. mytheme.theme.css)." },
        enabled: { type: "boolean", description: "True to enable, false to disable." },
      },
      required: ["file_name", "enabled"],
      additionalProperties: false,
    },
  },
  {
    name: "set_theme_links",
    description: "Replace the list of online Vencord theme CSS links.",
    inputSchema: {
      type: "object",
      properties: {
        links: { type: "array", items: { type: "string" }, description: "Array of theme CSS URLs." },
      },
      required: ["links"],
      additionalProperties: false,
    },
  },
  {
    name: "open_vencord_settings",
    description: "Open a Vencord settings tab in Discord UI.",
    inputSchema: {
      type: "object",
      properties: {
        tab: {
          type: "string",
          description: "Settings tab ID (e.g. vencord_main_panel, vencord_plugins_panel, vencord_themes_panel, vencord_updater_panel, vencord_cloud_panel).",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "get_patch_status",
    description: "Inspect pending/unapplied Vencord webpack patches for debugging.",
    inputSchema: {
      type: "object",
      properties: {
        plugin: { type: "string", description: "Optional plugin name substring filter." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "show_toast",
    description: "Show a toast notification inside Discord.",
    inputSchema: {
      type: "object",
      properties: {
        text: { type: "string", description: "Toast message." },
        variant: { type: "string", enum: ["info", "success", "failure"], description: "Toast style (default info)." },
      },
      required: ["text"],
      additionalProperties: false,
    },
  },
  {
    name: "relaunch_client",
    description: "Reload the Discord renderer window (default) or perform a full Vesktop relaunch (hard: true).",
    inputSchema: {
      type: "object",
      properties: {
        hard: { type: "boolean", description: "If true, relaunches the full Electron/Vesktop app instead of reloading the page." },
      },
      additionalProperties: false,
    },
  },
];

const RESOURCES = [
  { uri: "discord://context", name: "Current Discord Context", description: "Active account, guild, channel, voice state, and URL.", mimeType: "application/json" },
  { uri: "discord://accounts", name: "Saved Accounts", description: "Active and saved accounts in MultiAccountStore (no tokens).", mimeType: "application/json" },
  { uri: "discord://guilds", name: "Guilds List", description: "All guilds for the active account with unread/mention counts.", mimeType: "application/json" },
  { uri: "discord://dms", name: "Direct Messages", description: "Recent DMs and group DMs.", mimeType: "application/json" },
  { uri: "discord://unread", name: "Unread Summary", description: "Unread channels and mentions across all guilds and DMs.", mimeType: "application/json" },
  { uri: "vencord://info", name: "Vencord Info", description: "Vencord version, build flags, plugin counts, and pending patches.", mimeType: "application/json" },
  { uri: "vencord://plugins", name: "Vencord Plugins", description: "All installed Vencord plugins and their enabled state.", mimeType: "application/json" },
  { uri: "vencord://quickcss", name: "Vencord QuickCSS", description: "Current QuickCSS content.", mimeType: "text/css" },
];

const RESOURCE_TEMPLATES = [
  {
    uriTemplate: "discord://guild/{guildId}/channels",
    name: "Guild Channels",
    description: "Visible channels and active threads for a guild.",
    mimeType: "application/json",
  },
  {
    uriTemplate: "discord://channel/{channelId}/messages",
    name: "Channel Messages",
    description: "Recent structured messages for a channel.",
    mimeType: "application/json",
  },
  {
    uriTemplate: "vencord://plugin/{name}",
    name: "Vencord Plugin Details",
    description: "Metadata and settings for a specific Vencord plugin.",
    mimeType: "application/json",
  },
];

async function enforceGuardrails(toolName, args) {
  if (READONLY_MODE && WRITE_TOOLS.has(toolName)) {
    throw new Error(`Tool "${toolName}" is blocked because VESKTOP_MCP_READONLY=1 is enabled.`);
  }
  if (ALLOWED_GUILDS.size > 0 && GUILD_SCOPED_WRITE_TOOLS.has(toolName)) {
    const guildId = await cdp.evalInPage(
      `(() => {
        const cid = ${JSON.stringify(args.channel_id || "")} || window.Vencord?.Webpack?.findStore?.("SelectedChannelStore")?.getChannelId?.();
        const ch = cid ? window.Vencord?.Webpack?.findStore?.("ChannelStore")?.getChannel?.(cid) : null;
        return ch?.guild_id || window.Vencord?.Webpack?.findStore?.("SelectedGuildStore")?.getGuildId?.() || null;
      })()`
    );
    if (guildId && !ALLOWED_GUILDS.has(guildId)) {
      throw new Error(`Write tool "${toolName}" is blocked for guild ${guildId} (not in VESKTOP_MCP_ALLOWED_GUILDS).`);
    }
  }
}

async function handleToolCall(name, args = {}) {
  await enforceGuardrails(name, args);

  switch (name) {
    case "get_current_context":
      return cdp.callBridge("getContext");

    case "list_accounts":
      if (await cdp.hasBridge()) return cdp.callBridge("listAccounts");
      return cdp.evalInPage(`(() => {
        const cur = window.Vencord?.Webpack?.findStore?.("UserStore")?.getCurrentUser?.();
        const ms = window.Vencord?.Webpack?.findStore?.("MultiAccountStore");
        const users = ms?.getUsers?.() || [];
        return {
          current: cur ? { id: cur.id, username: cur.username } : null,
          accounts: users.map(u => ({ id: u.id, username: u.username, valid: u.tokenStatus === 2 }))
        };
      })()`);

    case "switch_account": {
      const want = String(args.account || "").trim();
      const waitMs = Math.min(Math.max(Number(args.wait_ms || 4500), 1000), 15000);
      if (!want) throw new Error("account is required");
      const result = (await cdp.hasBridge())
        ? await cdp.callBridge("switchAccount", [want])
        : await cdp.evalInPage(`(() => {
            const ms = window.Vencord?.Webpack?.findStore?.("MultiAccountStore");
            const users = ms?.getUsers?.() || [];
            const want = ${JSON.stringify(want)}.toLowerCase();
            const target = users.find(u => u.id === want || u.username.toLowerCase() === want)
              || users.find(u => u.username.toLowerCase().includes(want));
            if (!target) return { error: "Account not found", available: users.map(u => u.username) };
            if (target.tokenStatus !== 2) return { error: "Saved session expired (re-login in Vesktop)", username: target.username };
            const sw = window.Vencord?.Webpack?.findByProps?.("switchAccountToken");
            const auth = window.Vencord?.Webpack?.findByProps?.("getToken", "setToken");
            const t = auth?.getToken?.(target.id);
            if (!sw || !t) return { error: "Native switch API unavailable" };
            sw.switchAccountToken(t);
            return { switchingTo: target.username, id: target.id };
          })()`);
      if (result?.error) return result;
      await new Promise((r) => setTimeout(r, waitMs));
      const current = await cdp.evalInPage(`(() => {
        const u = window.Vencord?.Webpack?.findStore?.("UserStore")?.getCurrentUser?.();
        return u ? { id: u.id, username: u.username } : null;
      })()`);
      return { ...result, current };
    }

    case "list_guilds":
      if (await cdp.hasBridge()) return cdp.callBridge("listGuilds", [args.filter || ""]);
      return cdp.evalInPage(`(() => {
        const gs = window.Vencord?.Webpack?.findStore?.("GuildStore");
        const all = Object.values(gs?.getGuilds?.() || {}).map(g => ({ id: g.id, name: g.name }));
        const f = ${JSON.stringify(String(args.filter || "").trim().toLowerCase())};
        return f ? all.filter(g => g.name.toLowerCase().includes(f) || g.id === f) : all;
      })()`);

    case "list_channels":
      return cdp.callBridge("listChannels", [args.guild_id, args.filter || "", Boolean(args.include_categories)]);

    case "list_dms":
      return cdp.callBridge("listDms", [args.filter || "", args.limit ?? 30]);

    case "open_channel": {
      const cid = String(args.channel_id || "").trim();
      if (!cid) throw new Error("channel_id is required");
      let gid = String(args.guild_id || "").trim();
      let res = null;
      if (await cdp.hasBridge()) {
        res = await cdp.callBridge("openChannel", [gid || null, cid]);
        gid = res?.guildId || gid || "@me";
      } else {
        if (!gid) {
          gid = await cdp.evalInPage(`(() => {
            const cs = window.Vencord?.Webpack?.findStore?.("ChannelStore");
            return cs?.getChannel?.(${JSON.stringify(cid)})?.guild_id || "@me";
          })()`);
        }
        const path = `/channels/${encodeURIComponent(gid)}/${encodeURIComponent(cid)}`;
        await cdp.evalInPage(`(() => {
          const nav = window.Vencord?.Webpack?.findByProps?.("transitionTo");
          if (nav) nav.transitionTo(${JSON.stringify(path)});
          else location.href = ${JSON.stringify("https://discord.com" + path)};
        })()`);
      }
      for (let i = 0; i < 12; i++) {
        await new Promise((r) => setTimeout(r, 350));
        const cnt = await cdp.evalInPage(`document.querySelectorAll("li[id^=chat-messages-]").length`);
        if (cnt > 0) break;
      }
      const path = `/channels/${encodeURIComponent(gid)}/${encodeURIComponent(cid)}`;
      return res || { url: "https://discord.com" + path, guildId: gid, channelId: cid };
    }

    case "open_dm":
      return cdp.callBridge("openDm", [args.user_id]);

    case "list_unread_mention_channels":
      if (await cdp.hasBridge()) return cdp.callBridge("listUnreadMentionChannels", [args.guild_id]);
      return cdp.evalInPage(`(() => {
        const rs = window.Vencord?.Webpack?.findStore?.("ReadStateStore");
        const cs = window.Vencord?.Webpack?.findStore?.("ChannelStore");
        const all = Object.values(cs?.getMutableGuildChannelsForGuild?.(${JSON.stringify(String(args.guild_id || "").trim())}) || {});
        return all
          .map(c => ({ id: c.id, name: c.name, mentions: rs?.getMentionCount?.(c.id) || 0 }))
          .filter(x => x.mentions > 0);
      })()`);

    case "list_unread_summary":
      return cdp.callBridge("listUnreadSummary", [Boolean(args.only_mentions)]);

    case "search_users":
      return cdp.callBridge("searchUsers", [args.query, args.guild_id || "", args.limit ?? 20]);

    case "get_user_info":
      return cdp.callBridge("getUserInfo", [args.user_id, args.guild_id || ""]);

    case "read_recent_messages":
      if (await cdp.hasBridge()) {
        return cdp.callBridge("readMessages", [
          args.channel_id || "",
          args.limit ?? 20,
          args.before || "",
          Boolean(args.fetch),
        ]);
      }
      return cdp.evalInPage(`(() => {
        const limit = ${Math.min(Math.max(Number(args.limit || 15), 1), 40)};
        const items = [...document.querySelectorAll("li[id^=chat-messages-]")].slice(-limit);
        return items.map(el => ({
          id: el.id,
          text: el.innerText.replace(/\\n+/g, " | ").slice(0, 500),
          buttons: [...el.querySelectorAll("button")].map(b => b.innerText.trim()).filter(Boolean)
        }));
      })()`);

    case "send_message":
      return cdp.callBridge("sendMessage", [
        args.text,
        args.channel_id || "",
        args.reply_to_message_id || "",
        Boolean(args.mention_replied_user),
        args.timeout_ms ?? 8000,
      ]);

    case "send_and_wait_reply": {
      const timeoutMs = Math.min(Math.max(Number(args.timeout_ms || 12000), 1000), 30000);
      const minIntervalMs = Math.min(Math.max(Number(args.min_interval_ms || 0), 0), 30000);
      return cdp.callBridge(
        "sendAndWaitReply",
        [
          args.text,
          args.channel_id || "",
          args.from_author_id || "",
          args.contains || "",
          timeoutMs,
          args.confirm_button || "",
          minIntervalMs,
          args.reply_to_message_id || "",
          Boolean(args.mention_replied_user),
        ],
        timeoutMs + minIntervalMs + (args.confirm_button ? 12000 : 8000)
      );
    }

    case "send_chat_message": {
      const text = String(args.text || "");
      const waitMs = Math.min(Math.max(Number(args.wait_ms || 2500), 500), 10000);
      if (!text) throw new Error("text is required");
      const focused = await cdp.evalInPage(`(() => {
        const el = document.querySelector("[role=textbox][contenteditable=true]");
        if (!el) return false;
        el.focus();
        return true;
      })()`);
      if (!focused) throw new Error("Chat textbox not found in current view");
      await cdp.send("Input.insertText", { text });
      await new Promise((r) => setTimeout(r, 150));
      await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
      await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
      await new Promise((r) => setTimeout(r, waitMs));
      if (await cdp.hasBridge()) {
        const latest = await cdp.callBridge("readMessages", ["", 1, "", false]);
        return latest?.messages?.[0] ?? null;
      }
      return cdp.evalInPage(`(() => {
        const el = [...document.querySelectorAll("li[id^=chat-messages-]")].slice(-1)[0];
        return el ? { id: el.id, text: el.innerText.replace(/\\n+/g, " | ").slice(0, 800), buttons: [...el.querySelectorAll("button")].map(b => b.innerText.trim()).filter(Boolean) } : null;
      })()`);
    }

    case "edit_message":
      return cdp.callBridge("editMessage", [args.message_id, args.text, args.channel_id || ""]);

    case "delete_message":
      return cdp.callBridge("deleteMessage", [args.message_id, args.channel_id || ""]);

    case "react_message":
      return cdp.callBridge("reactMessage", [args.message_id, args.emoji, Boolean(args.remove), args.channel_id || ""]);

    case "mark_as_read":
      return cdp.callBridge("markAsRead", [args.channel_id || ""]);

    case "search_messages":
      return cdp.callBridge("searchMessages", [
        args.query,
        args.guild_id || "",
        args.channel_id || "",
        args.author_id || "",
        args.limit ?? 15,
      ]);

    case "wait_for_message": {
      const timeoutMs = Math.min(Math.max(Number(args.timeout_ms || 10000), 500), 30000);
      return cdp.callBridge(
        "waitForMessage",
        [args.channel_id || "", args.from_author_id || "", args.contains || "", timeoutMs],
        timeoutMs + 5000
      );
    }

    case "click_message_button":
      return cdp.callBridge("clickMessageButton", [args.message_id, args.button, args.channel_id || ""]);

    case "select_message_menu":
      return cdp.callBridge("selectMessageMenu", [args.message_id, args.options || [], args.menu_index ?? 0, args.channel_id || ""]);

    case "submit_modal":
      return cdp.callBridge("submitModal", [args.fields || {}, args.submit_button || ""]);

    case "list_slash_commands":
      return cdp.callBridge("listSlashCommands", [args.channel_id || "", args.filter || ""]);

    case "run_vencord_command":
      return cdp.callBridge("runVencordCommand", [args.command, args.args || {}, args.channel_id || ""]);

    case "get_voice_state":
      return cdp.callBridge("getVoiceState", [args.guild_id || ""]);

    case "join_voice_channel":
      return cdp.callBridge("setVoiceChannel", [args.channel_id]);

    case "leave_voice_channel":
      return cdp.callBridge("setVoiceChannel", [null]);

    case "set_audio_state":
      return cdp.callBridge("setAudioState", [args.mute, args.deaf]);

    case "set_status":
      return cdp.callBridge("setStatus", [args.status, args.custom_text]);

    case "get_vencord_info":
      return cdp.callBridge("getVencordInfo");

    case "list_plugins":
      return cdp.callBridge("listPlugins", [args.filter || "", Boolean(args.enabled_only), Boolean(args.has_settings)]);

    case "get_plugin":
      return cdp.callBridge("getPlugin", [args.name]);

    case "set_plugin_enabled":
      return cdp.callBridge("setPluginEnabled", [args.name, Boolean(args.enabled)]);

    case "set_plugin_setting":
      return cdp.callBridge("setPluginSetting", [args.plugin, args.key, args.value]);

    case "get_vencord_settings":
      return cdp.callBridge("getVencordSettings");

    case "set_vencord_setting":
      return cdp.callBridge("setVencordSetting", [args.key, args.value]);

    case "get_quick_css":
      return cdp.callBridge("getQuickCss");

    case "set_quick_css":
      return cdp.callBridge("setQuickCss", [args.css, args.enable]);

    case "list_themes":
      return cdp.callBridge("listThemes");

    case "set_theme_enabled":
      return cdp.callBridge("setThemeEnabled", [args.file_name, Boolean(args.enabled)]);

    case "set_theme_links":
      return cdp.callBridge("setThemeLinks", [args.links || []]);

    case "open_vencord_settings":
      return cdp.callBridge("openVencordSettings", [args.tab || "vencord_main_panel"]);

    case "get_patch_status":
      return cdp.callBridge("getPatchStatus", [args.plugin || ""]);

    case "show_toast":
      return cdp.callBridge("showToast", [args.text, args.variant || "info"]);

    case "relaunch_client":
      return cdp.callBridge("relaunchClient", [Boolean(args.hard)]);

    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

async function handleResourceRead(uri) {
  if (uri === "discord://context") {
    const val = await handleToolCall("get_current_context");
    return { contents: [{ uri, mimeType: "application/json", text: JSON.stringify(val, null, 2) }] };
  }
  if (uri === "discord://accounts") {
    const val = await handleToolCall("list_accounts");
    return { contents: [{ uri, mimeType: "application/json", text: JSON.stringify(val, null, 2) }] };
  }
  if (uri === "discord://guilds") {
    const val = await handleToolCall("list_guilds");
    return { contents: [{ uri, mimeType: "application/json", text: JSON.stringify(val, null, 2) }] };
  }
  if (uri === "discord://dms") {
    const val = await handleToolCall("list_dms");
    return { contents: [{ uri, mimeType: "application/json", text: JSON.stringify(val, null, 2) }] };
  }
  if (uri === "discord://unread") {
    const val = await handleToolCall("list_unread_summary");
    return { contents: [{ uri, mimeType: "application/json", text: JSON.stringify(val, null, 2) }] };
  }
  if (uri === "vencord://info") {
    const val = await handleToolCall("get_vencord_info");
    return { contents: [{ uri, mimeType: "application/json", text: JSON.stringify(val, null, 2) }] };
  }
  if (uri === "vencord://plugins") {
    const val = await handleToolCall("list_plugins");
    return { contents: [{ uri, mimeType: "application/json", text: JSON.stringify(val, null, 2) }] };
  }
  if (uri === "vencord://quickcss") {
    const val = await handleToolCall("get_quick_css");
    return { contents: [{ uri, mimeType: "text/css", text: val?.css ?? "" }] };
  }

  let match;
  if ((match = /^discord:\/\/guild\/([^/]+)\/channels$/.exec(uri))) {
    const val = await handleToolCall("list_channels", { guild_id: decodeURIComponent(match[1]) });
    return { contents: [{ uri, mimeType: "application/json", text: JSON.stringify(val, null, 2) }] };
  }
  if ((match = /^discord:\/\/channel\/([^/]+)\/messages$/.exec(uri))) {
    const val = await handleToolCall("read_recent_messages", { channel_id: decodeURIComponent(match[1]), limit: 25 });
    return { contents: [{ uri, mimeType: "application/json", text: JSON.stringify(val, null, 2) }] };
  }
  if ((match = /^vencord:\/\/plugin\/([^/]+)$/.exec(uri))) {
    const val = await handleToolCall("get_plugin", { name: decodeURIComponent(match[1]) });
    return { contents: [{ uri, mimeType: "application/json", text: JSON.stringify(val, null, 2) }] };
  }

  throw new Error(`Unknown resource URI: ${uri}`);
}

function respond(id, result) {
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n");
}

function respondError(id, code, message) {
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } }) + "\n");
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", async (line) => {
  if (!line.trim()) return;
  let req;
  try {
    req = JSON.parse(line);
  } catch {
    return;
  }
  const { id, method, params } = req;
  if (method === "initialize") {
    respond(id, {
      protocolVersion: "2024-11-05",
      capabilities: { tools: {}, resources: {} },
      serverInfo: { name: "vesktop-control", version: "2.1.0" },
    });
  } else if (method === "notifications/initialized") {
    // No response needed
  } else if (method === "tools/list") {
    respond(id, { tools: TOOLS });
  } else if (method === "tools/call") {
    try {
      const value = await handleToolCall(params?.name, params?.arguments || {});
      respond(id, { content: [{ type: "text", text: JSON.stringify(value, null, 2) }] });
    } catch (e) {
      respond(id, {
        content: [{ type: "text", text: `ERROR: ${e.message}` }],
        isError: true,
      });
    }
  } else if (method === "resources/list") {
    respond(id, { resources: RESOURCES });
  } else if (method === "resources/templates/list") {
    respond(id, { resourceTemplates: RESOURCE_TEMPLATES });
  } else if (method === "resources/read") {
    try {
      const result = await handleResourceRead(params?.uri);
      respond(id, result);
    } catch (e) {
      respondError(id, -32602, e.message);
    }
  } else if (method === "ping") {
    respond(id, {});
  } else if (id !== undefined) {
    respondError(id, -32601, `Method not found: ${method}`);
  }
});

process.on("SIGINT", () => {
  cdp.close();
  process.exit(0);
});
process.on("SIGTERM", () => {
  cdp.close();
  process.exit(0);
});
