#!/usr/bin/env node
/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const serverPath = path.join(__dirname, "vesktop-mcp-server.cjs");

function encodeWsFrame(text) {
  const payload = Buffer.from(text, "utf8");
  if (payload.length < 126) {
    return Buffer.concat([Buffer.from([0x81, payload.length]), payload]);
  }
  const header = Buffer.alloc(4);
  header[0] = 0x81;
  header[1] = 126;
  header.writeUInt16BE(payload.length, 2);
  return Buffer.concat([header, payload]);
}

function decodeWsFrames(buffer) {
  const messages = [];
  let offset = 0;
  while (offset + 2 <= buffer.length) {
    const opcode = buffer[offset] & 0x0f;
    const masked = (buffer[offset + 1] & 0x80) !== 0;
    let len = buffer[offset + 1] & 0x7f;
    let pos = offset + 2;
    if (len === 126) {
      if (pos + 2 > buffer.length) break;
      len = buffer.readUInt16BE(pos);
      pos += 2;
    } else if (len === 127) {
      break;
    }
    const maskLen = masked ? 4 : 0;
    if (pos + maskLen + len > buffer.length) break;
    const mask = masked ? buffer.subarray(pos, pos + 4) : null;
    pos += maskLen;
    const payload = Buffer.from(buffer.subarray(pos, pos + len));
    if (mask) {
      for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4];
    }
    offset = pos + len;
    if (opcode === 0x01) messages.push(payload.toString("utf8"));
  }
  return { messages, remaining: buffer.subarray(offset) };
}

function startMockCdpServer() {
  const evaluated = [];
  const server = http.createServer((req, res) => {
    if (req.url === "/json/list") {
      const { port } = server.address();
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify([{ type: "page", webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/1` }]));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  server.on("upgrade", (req, socket) => {
    const key = req.headers["sec-websocket-key"];
    const accept = crypto
      .createHash("sha1")
      .update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11")
      .digest("base64");
    socket.write(
      "HTTP/1.1 101 Switching Protocols\r\n" +
      "Upgrade: websocket\r\n" +
      "Connection: Upgrade\r\n" +
      `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
    );

    let buf = Buffer.alloc(0);
    socket.on("data", chunk => {
      buf = Buffer.concat([buf, chunk]);
      const { messages, remaining } = decodeWsFrames(buf);
      buf = remaining;
      for (const raw of messages) {
        const msg = JSON.parse(raw);
        if (msg.method === "Runtime.evaluate") {
          const expr = msg.params.expression;
          evaluated.push(expr);
          let value = { ok: true };
          if (expr.includes("Boolean(window.Vencord?.Api?.McpBridge)")) {
            value = true;
          } else if (expr.includes('b["getContext"]')) {
            value = { bridgeVersion: "2.1.0", user: { id: "1", username: "tester" } };
          } else if (expr.includes('b["openChannel"]')) {
            value = { url: "https://discord.com/channels/999/123", guildId: "999", channelId: "123" };
          } else if (expr.includes('b["sendAndWaitReply"]')) {
            value = { sent: true, sentMessageId: "m1", cooldownDetected: false, captchaDetected: false, reply: { id: "m2", renderedText: "ok" } };
          } else if (expr.includes('b["getQuickCss"]')) {
            value = { enabled: true, css: "body { color: red; }" };
          } else if (expr.includes('b["listChannels"]')) {
            value = [{ id: "c1", name: "general", type: "text" }];
          } else if (expr.includes('b["getPlugin"]')) {
            value = { name: "CrashHandler", enabled: true, settings: [] };
          }
          socket.write(encodeWsFrame(JSON.stringify({ id: msg.id, result: { result: { value } } })));
        }
      }
    });
  });

  return new Promise(resolve => {
    server.listen(0, "127.0.0.1", () => {
      resolve({ server, port: server.address().port, evaluated });
    });
  });
}

function createMcpClient(env = {}) {
  const proc = spawn(process.execPath, [serverPath], {
    env: { ...process.env, ...env },
    stdio: ["pipe", "pipe", "pipe"],
  });

  let nextId = 1;
  let buffer = "";
  const pending = new Map();

  proc.stdout.on("data", chunk => {
    buffer += chunk.toString("utf8");
    const lines = buffer.split("\n");
    buffer = lines.pop();
    for (const line of lines) {
      if (!line.trim()) continue;
      const msg = JSON.parse(line);
      if (pending.has(msg.id)) {
        const resolve = pending.get(msg.id);
        pending.delete(msg.id);
        resolve(msg);
      }
    }
  });

  const request = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      const timer = setTimeout(() => reject(new Error(`Timeout waiting for ${method}`)), 5000);
      pending.set(id, msg => {
        clearTimeout(timer);
        resolve(msg);
      });
      proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });

  const close = () => {
    proc.kill();
  };

  return { request, close };
}

async function run() {
  const { server, port } = await startMockCdpServer();
  const client = createMcpClient({ VESKTOP_CDP_PORT: String(port) });
  const readonlyClient = createMcpClient({ VESKTOP_CDP_PORT: String(port), VESKTOP_MCP_READONLY: "1" });

  try {
    // 1. Initialize
    const initRes = await client.request("initialize");
    assert.equal(initRes.result.serverInfo.name, "vesktop-control");
    assert.equal(initRes.result.serverInfo.version, "2.1.0");
    assert.ok(initRes.result.capabilities.tools);
    assert.ok(initRes.result.capabilities.resources);

    // 2. Tools list sanity
    const toolsRes = await client.request("tools/list");
    const { tools } = toolsRes.result;
    assert.ok(tools.length >= 40, `Expected >= 40 tools, got ${tools.length}`);
    const names = new Set(tools.map(t => t.name));
    assert.equal(names.size, tools.length, "Duplicate tool names detected");
    for (const expected of [
      "get_current_context",
      "list_channels",
      "list_dms",
      "read_recent_messages",
      "send_message",
      "send_and_wait_reply",
      "click_message_button",
      "wait_for_message",
      "get_vencord_info",
      "list_plugins",
      "set_plugin_enabled",
      "set_plugin_setting",
      "set_quick_css",
      "list_themes",
      "get_patch_status",
    ]) {
      assert.ok(names.has(expected), `Missing expected tool: ${expected}`);
    }

    // 3. Resources & templates list
    const resList = await client.request("resources/list");
    assert.ok(resList.result.resources.length >= 8);
    const tplList = await client.request("resources/templates/list");
    assert.equal(tplList.result.resourceTemplates.length, 3);

    // 4. Bridge tool call & resource reads
    const ctxRes = await client.request("tools/call", { name: "get_current_context", arguments: {} });
    assert.ok(!ctxRes.result.isError);
    assert.equal(JSON.parse(ctxRes.result.content[0].text).bridgeVersion, "2.1.0");

    // open_channel without guild_id should never emit bare undefined in JS expression
    const openRes = await client.request("tools/call", { name: "open_channel", arguments: { channel_id: "123" } });
    assert.ok(!openRes.result.isError);
    assert.equal(JSON.parse(openRes.result.content[0].text).guildId, "999");

    // send_and_wait_reply works and is blocked in readonly mode
    const sawRes = await client.request("tools/call", {
      name: "send_and_wait_reply",
      arguments: { text: "ping", channel_id: "123", from_author_id: "bot1" },
    });
    assert.ok(!sawRes.result.isError);
    assert.equal(JSON.parse(sawRes.result.content[0].text).reply.renderedText, "ok");

    const sawBlocked = await readonlyClient.request("tools/call", {
      name: "send_and_wait_reply",
      arguments: { text: "ping", channel_id: "123" },
    });
    assert.equal(sawBlocked.result.isError, true);

    const cssRes = await client.request("resources/read", { uri: "vencord://quickcss" });
    assert.equal(cssRes.result.contents[0].mimeType, "text/css");
    assert.equal(cssRes.result.contents[0].text, "body { color: red; }");

    const chRes = await client.request("resources/read", { uri: "discord://guild/123/channels" });
    assert.equal(JSON.parse(chRes.result.contents[0].text)[0].name, "general");

    const plugRes = await client.request("resources/read", { uri: "vencord://plugin/CrashHandler" });
    assert.equal(JSON.parse(plugRes.result.contents[0].text).name, "CrashHandler");

    // 5. Read-only guardrail
    const blockedRes = await readonlyClient.request("tools/call", {
      name: "set_plugin_enabled",
      arguments: { name: "CrashHandler", enabled: false },
    });
    assert.equal(blockedRes.result.isError, true);
    assert.match(blockedRes.result.content[0].text, /VESKTOP_MCP_READONLY=1/);

    const allowedRead = await readonlyClient.request("tools/call", {
      name: "get_current_context",
      arguments: {},
    });
    assert.ok(!allowedRead.result.isError);

    // 6. Unknown method error
    const unknownRes = await client.request("nonexistent/method");
    assert.equal(unknownRes.error.code, -32601);

    console.log(`PASS: All MCP server tests succeeded (${tools.length} tools, ${resList.result.resources.length} resources, ${tplList.result.resourceTemplates.length} templates).`);
  } finally {
    client.close();
    readonlyClient.close();
    server.close();
  }
}

run().catch(err => {
  console.error("FAIL:", err);
  process.exit(1);
});
