#!/usr/bin/env node
/**
 * Lightweight zero-dependency MCP server (stdio JSON-RPC 2.0) for high-level
 * Vesktop/Discord control over local CDP (127.0.0.1:9222).
 *
 * Security:
 * - Connects strictly to 127.0.0.1:9222 (no remote hosts).
 * - Never reads, logs, or returns Discord tokens or cookies.
 * - Uses Discord's native in-memory switchAccountToken API via MultiAccountStore.
 */

const http = require("http");
const readline = require("readline");

const CDP_HOST = "127.0.0.1";
const CDP_PORT = Number(process.env.VESKTOP_CDP_PORT || 9222);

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

async function withCDP(fn) {
  const page = await getPageTarget();
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  let nextId = 1;
  await new Promise((resolve, reject) => {
    ws.addEventListener("open", resolve, { once: true });
    ws.addEventListener("error", (e) => reject(e.error || new Error("WebSocket error")), { once: true });
  });
  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      const onMsg = (ev) => {
        const msg = JSON.parse(ev.data);
        if (msg.id === id) {
          ws.removeEventListener("message", onMsg);
          if (msg.error) reject(new Error(msg.error.message || JSON.stringify(msg.error)));
          else resolve(msg.result);
        }
      };
      ws.addEventListener("message", onMsg);
      ws.send(JSON.stringify({ id, method, params }));
    });
  try {
    return await fn(send, page);
  } finally {
    ws.close();
  }
}

async function evalInPage(send, expression) {
  const res = await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
  if (res.exceptionDetails) {
    throw new Error(res.exceptionDetails.text || "Page evaluation failed");
  }
  return res.result?.value;
}

const TOOLS = [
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
  {
    name: "list_guilds",
    description: "List all guilds the currently active Vesktop account belongs to (including servers inside folders).",
    inputSchema: {
      type: "object",
      properties: {
        filter: { type: "string", description: "Optional case-insensitive substring filter." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "open_channel",
    description: "Navigate Vesktop to a Discord guild channel or DM channel.",
    inputSchema: {
      type: "object",
      properties: {
        guild_id: { type: "string", description: "Guild ID or '@me' for DMs." },
        channel_id: { type: "string", description: "Channel ID." },
      },
      required: ["guild_id", "channel_id"],
      additionalProperties: false,
    },
  },
  {
    name: "read_recent_messages",
    description: "Read the last N visible messages from the currently open Discord channel.",
    inputSchema: {
      type: "object",
      properties: {
        limit: { type: "number", description: "Number of recent messages to return (default 15, max 40)." },
      },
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
        wait_ms: { type: "number", description: "Milliseconds to wait for bot response (default 2500ms)." },
      },
      required: ["text"],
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
];

async function handleToolCall(name, args = {}) {
  return withCDP(async (send) => {
    switch (name) {
      case "list_accounts": {
        const val = await evalInPage(
          send,
          `(() => {
            const cur = window.Vencord?.Webpack?.findStore?.("UserStore")?.getCurrentUser?.();
            const ms = window.Vencord?.Webpack?.findStore?.("MultiAccountStore");
            const users = ms?.getUsers?.() || [];
            return {
              current: cur ? { id: cur.id, username: cur.username } : null,
              accounts: users.map(u => ({ id: u.id, username: u.username, valid: u.tokenStatus === 2 }))
            };
          })()`
        );
        return val;
      }

      case "switch_account": {
        const want = String(args.account || "").trim();
        const waitMs = Math.min(Math.max(Number(args.wait_ms || 4500), 1000), 15000);
        if (!want) throw new Error("account is required");
        const result = await evalInPage(
          send,
          `(() => {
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
            return { switching_to: target.username, id: target.id };
          })()`
        );
        if (result?.error) return result;
        await new Promise((r) => setTimeout(r, waitMs));
        const current = await evalInPage(
          send,
          `(() => {
            const u = window.Vencord?.Webpack?.findStore?.("UserStore")?.getCurrentUser?.();
            return u ? { id: u.id, username: u.username } : null;
          })()`
        );
        return { ...result, current };
      }

      case "list_guilds": {
        const filter = String(args.filter || "").trim().toLowerCase();
        return evalInPage(
          send,
          `(() => {
            const gs = window.Vencord?.Webpack?.findStore?.("GuildStore");
            const all = Object.values(gs?.getGuilds?.() || {}).map(g => ({ id: g.id, name: g.name }));
            const f = ${JSON.stringify(filter)};
            return f ? all.filter(g => g.name.toLowerCase().includes(f) || g.id === f) : all;
          })()`
        );
      }

      case "open_channel": {
        const path = `/channels/${encodeURIComponent(args.guild_id)}/${encodeURIComponent(args.channel_id)}`;
        await evalInPage(
          send,
          `(() => {
            const nav = window.Vencord?.Webpack?.findByProps?.("transitionTo");
            if (nav) nav.transitionTo(${JSON.stringify(path)});
            else location.href = ${JSON.stringify("https://discord.com" + path)};
          })()`
        );
        for (let i = 0; i < 12; i++) {
          await new Promise((r) => setTimeout(r, 400));
          const cnt = await evalInPage(send, `document.querySelectorAll("li[id^=chat-messages-]").length`);
          if (cnt > 0) break;
        }
        return { url: "https://discord.com" + path };
      }

      case "read_recent_messages": {
        const limit = Math.min(Math.max(Number(args.limit || 15), 1), 40);
        return evalInPage(
          send,
          `(() => {
            const items = [...document.querySelectorAll("li[id^=chat-messages-]")].slice(-${limit});
            return items.map(el => ({
              id: el.id,
              text: el.innerText.replace(/\\n+/g, " | ").slice(0, 500),
              buttons: [...el.querySelectorAll("button")].map(b => b.innerText.trim()).filter(Boolean)
            }));
          })()`
        );
      }

      case "send_chat_message": {
        const text = String(args.text || "");
        const waitMs = Math.min(Math.max(Number(args.wait_ms || 2500), 500), 10000);
        if (!text) throw new Error("text is required");
        const focused = await evalInPage(
          send,
          `(() => {
            const el = document.querySelector("[role=textbox][contenteditable=true]");
            if (!el) return false;
            el.focus();
            return true;
          })()`
        );
        if (!focused) throw new Error("Chat textbox not found in current view");
        await send("Input.insertText", { text });
        await new Promise((r) => setTimeout(r, 150));
        await send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
        await send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
        await new Promise((r) => setTimeout(r, waitMs));
        return evalInPage(
          send,
          `(() => {
            const el = [...document.querySelectorAll("li[id^=chat-messages-]")].slice(-1)[0];
            return el ? { id: el.id, text: el.innerText.replace(/\\n+/g, " | ").slice(0, 800), buttons: [...el.querySelectorAll("button")].map(b => b.innerText.trim()).filter(Boolean) } : null;
          })()`
        );
      }

      case "list_unread_mention_channels": {
        const gid = String(args.guild_id || "").trim();
        return evalInPage(
          send,
          `(() => {
            const rs = window.Vencord?.Webpack?.findStore?.("ReadStateStore");
            const cs = window.Vencord?.Webpack?.findStore?.("ChannelStore");
            const all = Object.values(cs?.getMutableGuildChannelsForGuild?.(${JSON.stringify(gid)}) || {});
            return all
              .map(c => ({ id: c.id, name: c.name, mentions: rs?.getMentionCount?.(c.id) || 0 }))
              .filter(x => x.mentions > 0);
          })()`
        );
      }

      default:
        throw new Error(`Unknown tool: ${name}`);
    }
  });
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
      capabilities: { tools: {} },
      serverInfo: { name: "vesktop-control", version: "1.0.0" },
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
  } else if (method === "ping") {
    respond(id, {});
  } else if (id !== undefined) {
    respondError(id, -32601, `Method not found: ${method}`);
  }
});
