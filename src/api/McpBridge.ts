/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { commands as vencordCommands } from "@api/Commands";
import { isPluginEnabled, pluginRequiresRestart, plugins, startDependenciesRecursive, startPlugin, stopPlugin } from "@api/PluginManager";
import { Settings } from "@api/Settings";
import { sendMessage as sendDiscordMessage } from "@utils/discord";
import { relaunch } from "@utils/native";
import { OptionType, PluginSettingDef } from "@utils/types";
import type { Channel, Message, User } from "@vencord/discord-types";
import { findByProps, findStore } from "@webpack";
import {
    ApplicationCommandIndexStore,
    ChannelActionCreators,
    ChannelStore,
    FluxDispatcher,
    GuildMemberCountStore,
    GuildMemberStore,
    GuildReadStateStore,
    GuildStore,
    MediaEngineStore,
    MessageActions,
    MessageStore,
    NavigationRouter,
    PermissionsBits,
    PermissionStore,
    PresenceStore,
    PrivateChannelSortStore,
    ReadStateStore,
    RelationshipStore,
    RestAPI,
    SelectedChannelStore,
    SelectedGuildStore,
    SelfPresenceStore,
    SettingsRouter,
    showToast as showDiscordToast,
    UserSettingsActionCreators,
    UserStore,
    VoiceStateStore
} from "@webpack/common";
import { patches } from "@webpack/patcher";

import gitHash from "~git-hash";

export const BRIDGE_VERSION = "2.1.0";

const lastCommandAtByChannel = new Map<string, number>();
const CAPTCHA_RE = /verify\.poketwo\.net|whoa there|\bcaptcha\b/i;

const OPTION_TYPE_NAMES: Record<number, string> = {
    [OptionType.STRING]: "STRING",
    [OptionType.NUMBER]: "NUMBER",
    [OptionType.BIGINT]: "BIGINT",
    [OptionType.BOOLEAN]: "BOOLEAN",
    [OptionType.SELECT]: "SELECT",
    [OptionType.SLIDER]: "SLIDER",
    [OptionType.COMPONENT]: "COMPONENT",
    [OptionType.CUSTOM]: "CUSTOM"
};

const CHANNEL_TYPE_NAMES: Record<number, string> = {
    0: "text",
    1: "dm",
    2: "voice",
    3: "group_dm",
    4: "category",
    5: "announcement",
    10: "announcement_thread",
    11: "public_thread",
    12: "private_thread",
    13: "stage_voice",
    14: "directory",
    15: "forum",
    16: "media"
};

const SAFE_VENCORD_SETTINGS = new Set([
    "autoUpdate",
    "autoUpdateNotification",
    "useQuickCss",
    "eagerPatches",
    "blockPhoenix",
    "disableBackgroundOptimization",
    "enabledThemes",
    "enableReactDevtools",
    "themeLinks",
    "frameless",
    "transparent",
    "winCtrlQ",
    "macosVibrancyStyle",
    "windowsMaterial",
    "disableMinSize",
    "nativeTitleBar",
    "notifications"
]);

function channelTypeName(type: number): string {
    return CHANNEL_TYPE_NAMES[type] ?? `unknown_${type}`;
}

function resolveChannelId(channelId?: string): string {
    const resolved = channelId?.trim() || SelectedChannelStore?.getChannelId?.();
    if (!resolved) throw new Error("No channel specified and no channel is currently selected");
    return resolved;
}

function serializeUser(u: User | null | undefined) {
    if (!u) return null;
    return {
        id: u.id,
        username: u.username,
        globalName: u.globalName ?? null,
        bot: Boolean(u.bot)
    };
}

function extractComponentTextFromRaw(nodes: any): string {
    if (!Array.isArray(nodes)) return "";
    const parts: string[] = [];
    const walk = (node: any) => {
        if (!node || typeof node !== "object") return;
        if (node.type === 10 && typeof node.content === "string" && node.content.trim()) {
            parts.push(node.content.trim());
        }
        if (Array.isArray(node.components)) {
            for (const child of node.components) walk(child);
        }
        if (node.accessory) walk(node.accessory);
    };
    for (const root of nodes) walk(root);
    return parts.join("\n");
}

function buildSearchHaystack(msg: any): string {
    const embedText = (msg?.embeds ?? []).map((e: any) => {
        const fields = Array.isArray(e.fields)
            ? e.fields.map((f: any) => `${f.rawName ?? f.name ?? ""} ${f.rawValue ?? f.value ?? ""}`).join(" ")
            : "";
        return `${e.rawTitle ?? e.title ?? ""} ${e.rawDescription ?? e.description ?? ""} ${fields} ${e.footer?.text ?? ""}`;
    }).join(" ");
    const compText = extractComponentTextFromRaw(msg?.components);
    return [msg?.content ?? "", embedText, compText].filter(Boolean).join("\n");
}

function extractComponents(msg: Message) {
    const buttons: Array<{ row: number; index: number; label: string; customId: string | null; style: number | null; disabled: boolean; url: string | null; }> = [];
    const selects: Array<{ row: number; customId: string | null; placeholder: string | null; disabled: boolean; options: Array<{ label: string; value: string; description: string | null; }>; }> = [];
    const textParts: string[] = [];
    const rows = (msg as any).components;
    if (!Array.isArray(rows)) return { buttons, selects, componentText: "" };

    let buttonIdx = 0;
    const walk = (comp: any, rowIdx: number) => {
        if (!comp || typeof comp !== "object") return;
        if (comp.type === 2) {
            buttons.push({
                row: rowIdx,
                index: buttonIdx++,
                label: comp.label ?? comp.emoji?.name ?? "",
                customId: comp.customId ?? comp.custom_id ?? null,
                style: comp.style ?? null,
                disabled: Boolean(comp.disabled),
                url: comp.url ?? null
            });
            return;
        }
        if (comp.type === 3 || (comp.type >= 5 && comp.type <= 8)) {
            selects.push({
                row: rowIdx,
                customId: comp.customId ?? comp.custom_id ?? null,
                placeholder: comp.placeholder ?? null,
                disabled: Boolean(comp.disabled),
                options: Array.isArray(comp.options)
                    ? comp.options.map((o: any) => ({
                        label: o.label ?? "",
                        value: o.value ?? "",
                        description: o.description ?? null
                    }))
                    : []
            });
            return;
        }
        if (comp.type === 10 && typeof comp.content === "string" && comp.content.trim()) {
            textParts.push(comp.content.trim());
        }
        if (Array.isArray(comp.components)) {
            for (const child of comp.components) walk(child, rowIdx);
        }
        if (comp.accessory) {
            walk(comp.accessory, rowIdx);
        }
    };

    rows.forEach((row: any, rowIdx: number) => walk(row, rowIdx));

    return { buttons, selects, componentText: textParts.join("\n") };
}

function serializeMessage(msg: Message) {
    const { buttons, selects, componentText } = extractComponents(msg);
    const ts = (msg.timestamp as any)?.toISOString?.() ?? String(msg.timestamp ?? "");
    const editedTs = (msg.editedTimestamp as any)?.toISOString?.() ?? (msg.editedTimestamp ? String(msg.editedTimestamp) : null);
    const embeds = (msg.embeds ?? []).map((e: any) => ({
        title: e.rawTitle ?? e.title ?? null,
        description: e.rawDescription ?? e.description ?? null,
        url: e.url ?? null,
        footer: e.footer?.text ?? null,
        fields: Array.isArray(e.fields)
            ? e.fields.map((f: any) => ({
                name: f.rawName ?? f.name ?? "",
                value: f.rawValue ?? f.value ?? ""
            }))
            : []
    }));
    const embedLines = embeds.flatMap(e => [
        e.title,
        e.description,
        ...e.fields.map(f => `${f.name}: ${f.value}`),
        e.footer
    ].filter(Boolean) as string[]);
    const renderedText = [
        (msg.content ?? "").trim(),
        ...embedLines,
        componentText
    ].filter(Boolean).join("\n");

    return {
        id: msg.id,
        channelId: msg.channel_id,
        author: serializeUser(msg.author),
        content: msg.content ?? "",
        componentText,
        renderedText,
        timestamp: ts,
        editedTimestamp: editedTs,
        pinned: Boolean(msg.pinned),
        embeds,
        attachments: (msg.attachments ?? []).map((a: any) => ({
            id: a.id,
            filename: a.filename,
            url: a.url,
            size: a.size,
            contentType: a.content_type ?? null
        })),
        reactions: (msg.reactions ?? []).map((r: any) => ({
            emoji: r.emoji?.id ? `${r.emoji.name}:${r.emoji.id}` : (r.emoji?.name ?? ""),
            count: r.count ?? 0,
            me: Boolean(r.me)
        })),
        buttons,
        selects,
        referencedMessageId: msg.messageReference?.message_id ?? null
    };
}

function serializeChannel(c: Channel) {
    return {
        id: c.id,
        guildId: c.guild_id ?? null,
        name: c.name || "",
        type: channelTypeName(c.type),
        typeId: c.type,
        parentId: c.parent_id ?? null,
        topic: c.topic ?? null,
        position: c.position ?? 0,
        unread: Boolean(ReadStateStore?.hasUnread?.(c.id)),
        mentionCount: ReadStateStore?.getMentionCount?.(c.id) ?? 0
    };
}

function findMessageElement(messageId: string, channelId?: string): HTMLElement | null {
    const cid = channelId?.trim() || SelectedChannelStore?.getChannelId?.();
    if (cid) {
        const exact = document.getElementById(`chat-messages-${cid}-${messageId}`);
        if (exact) return exact;
    }
    return document.querySelector<HTMLElement>(`li[id^="chat-messages-"][id$="-${messageId}"]`);
}

function serializeSettingDef(key: string, def: PluginSettingDef, currentValue: unknown) {
    const base: Record<string, unknown> = {
        key,
        type: OPTION_TYPE_NAMES[def.type] ?? String(def.type),
        description: "description" in def ? def.description : "",
        value: currentValue,
        restartNeeded: "restartNeeded" in def ? Boolean(def.restartNeeded) : false
    };
    if ("default" in def) base.default = def.default;
    if (def.type === OptionType.SELECT) {
        base.options = def.options.map(o => ({ label: o.label, value: o.value, default: Boolean(o.default) }));
    }
    return base;
}

function setNativeInputValue(el: HTMLInputElement | HTMLTextAreaElement, value: string) {
    const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
    if (setter) setter.call(el, value);
    else el.value = value;
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
}

function normalizeEmojiForApi(emoji: string): string {
    const trimmed = emoji.trim();
    const customMatch = /^<a?:([^:>]+:\d+)>$/.exec(trimmed);
    const raw = customMatch ? customMatch[1] : trimmed;
    return encodeURIComponent(raw);
}

/**
 * Returns the current Discord and Vencord context (active user, guild, channel, voice state, URL).
 */
export function getContext() {
    const currentUser = UserStore?.getCurrentUser?.();
    const guildId = SelectedGuildStore?.getGuildId?.() ?? null;
    const channelId = SelectedChannelStore?.getChannelId?.() ?? null;
    const guild = guildId ? GuildStore?.getGuild?.(guildId) : null;
    const channel = channelId ? ChannelStore?.getChannel?.(channelId) : null;
    const voiceChannelId = SelectedChannelStore?.getVoiceChannelId?.() ?? null;
    const voiceChannel = voiceChannelId ? ChannelStore?.getChannel?.(voiceChannelId) : null;

    return {
        bridgeVersion: BRIDGE_VERSION,
        url: location.href,
        user: serializeUser(currentUser),
        status: SelfPresenceStore?.getStatus?.() ?? null,
        guild: guild ? { id: guild.id, name: guild.name } : null,
        channel: channel ? serializeChannel(channel) : null,
        voice: {
            channelId: voiceChannelId,
            channelName: voiceChannel?.name ?? null,
            guildId: voiceChannel?.guild_id ?? null,
            selfMute: Boolean(MediaEngineStore?.isSelfMute?.()),
            selfDeaf: Boolean(MediaEngineStore?.isSelfDeaf?.())
        }
    };
}

/**
 * Lists the currently active account and saved accounts in MultiAccountStore without exposing tokens.
 */
export function listAccounts() {
    const cur = UserStore?.getCurrentUser?.();
    const ms = findStore("MultiAccountStore") as any;
    const users: any[] = ms?.getUsers?.() ?? [];
    return {
        current: serializeUser(cur),
        accounts: users.map(u => ({
            id: u.id,
            username: u.username,
            valid: u.tokenStatus === 2
        }))
    };
}

/**
 * Switches to another saved Discord account by username substring or user ID using Discord's native switcher.
 */
export function switchAccount(account: string) {
    const want = String(account || "").trim().toLowerCase();
    if (!want) throw new Error("account is required");

    const ms = findStore("MultiAccountStore") as any;
    const users: any[] = ms?.getUsers?.() ?? [];
    const target = users.find(u => u.id === want || u.username.toLowerCase() === want)
        || users.find(u => u.username.toLowerCase().includes(want));

    if (!target) {
        return { error: "Account not found", available: users.map(u => u.username) };
    }
    if (target.tokenStatus !== 2) {
        return { error: "Saved session expired (re-login in Vesktop)", username: target.username };
    }

    const sw = findByProps("switchAccountToken") as any;
    const auth = findByProps("getToken", "setToken") as any;
    const token = auth?.getToken?.(target.id);
    if (!sw || !token) {
        return { error: "Native switch API unavailable" };
    }

    sw.switchAccountToken(token);
    return { switchingTo: target.username, id: target.id };
}

/**
 * Lists guilds the current account belongs to, with unread and mention indicators.
 */
export function listGuilds(filter?: string) {
    const needle = String(filter || "").trim().toLowerCase();
    const all = Object.values(GuildStore?.getGuilds?.() ?? {}).map(g => ({
        id: g.id,
        name: g.name,
        memberCount: GuildMemberCountStore?.getMemberCount?.(g.id) ?? null,
        unread: Boolean(GuildReadStateStore?.hasUnread?.(g.id)),
        mentionCount: GuildReadStateStore?.getMentionCount?.(g.id) ?? 0
    }));
    return needle
        ? all.filter(g => g.name.toLowerCase().includes(needle) || g.id === needle)
        : all;
}

/**
 * Lists visible channels and active threads for a guild.
 */
export function listChannels(guildId: string, filter?: string, includeCategories = false) {
    const gid = String(guildId || "").trim();
    if (!gid) throw new Error("guild_id is required");

    const needle = String(filter || "").trim().toLowerCase();
    const rawChannels = Object.values(ChannelStore?.getMutableGuildChannelsForGuild?.(gid) ?? {});
    const threads = ChannelStore?.getAllThreadsForGuild?.(gid) ?? [];

    const seen = new Set<string>();
    const combined: Channel[] = [];
    for (const c of [...rawChannels, ...threads]) {
        if (!c || seen.has(c.id)) continue;
        seen.add(c.id);
        if (!includeCategories && c.type === 4) continue;
        if (PermissionStore?.can && PermissionsBits?.VIEW_CHANNEL && c.type !== 4) {
            if (!PermissionStore.can(PermissionsBits.VIEW_CHANNEL, c)) continue;
        }
        combined.push(c);
    }

    const mapped = combined
        .map(serializeChannel)
        .sort((a, b) => a.position - b.position);

    return needle
        ? mapped.filter(c => c.name.toLowerCase().includes(needle) || c.id === needle)
        : mapped;
}

/**
 * Lists private DMs and group DMs ordered by recency.
 */
export function listDms(filter?: string, limit = 30) {
    const needle = String(filter || "").trim().toLowerCase();
    const max = Math.min(Math.max(Number(limit || 30), 1), 100);
    const ids = PrivateChannelSortStore?.getPrivateChannelIds?.() ?? [];

    const result = ids
        .map(id => ChannelStore?.getChannel?.(id))
        .filter((c): c is Channel => Boolean(c))
        .map(c => {
            const recipientIds: string[] = (c as any).recipients ?? [];
            const recipients = recipientIds.map(uid => serializeUser(UserStore?.getUser?.(uid))).filter(Boolean);
            const displayName = c.name
                || recipients.map(r => r!.globalName || r!.username).join(", ")
                || c.id;
            return {
                id: c.id,
                type: channelTypeName(c.type),
                name: displayName,
                recipients,
                unread: Boolean(ReadStateStore?.hasUnread?.(c.id)),
                mentionCount: ReadStateStore?.getMentionCount?.(c.id) ?? 0
            };
        });

    const filtered = needle
        ? result.filter(d =>
            d.name.toLowerCase().includes(needle)
            || d.id === needle
            || d.recipients.some(r => r!.username.toLowerCase().includes(needle) || r!.id === needle)
        )
        : result;

    return filtered.slice(0, max);
}

/**
 * Navigates to a Discord guild channel or DM channel. Resolves guildId automatically if omitted.
 */
export function openChannel(guildId: string | null | undefined, channelId: string) {
    const cid = String(channelId || "").trim();
    if (!cid) throw new Error("channel_id is required");
    const resolvedGuildId = String(guildId || "").trim()
        || ChannelStore?.getChannel?.(cid)?.guild_id
        || "@me";
    const path = `/channels/${encodeURIComponent(resolvedGuildId)}/${encodeURIComponent(cid)}`;
    if (NavigationRouter?.transitionTo) NavigationRouter.transitionTo(path);
    else location.href = "https://discord.com" + path;
    return { url: "https://discord.com" + path, guildId: resolvedGuildId, channelId: cid };
}

/**
 * Opens or creates a DM channel with the specified user ID.
 */
export async function openDm(userId: string) {
    const uid = String(userId || "").trim();
    if (!uid) throw new Error("user_id is required");
    const channelId = await ChannelActionCreators.openPrivateChannel(uid);
    return { userId: uid, channelId: channelId ?? SelectedChannelStore?.getChannelId?.() ?? null };
}

/**
 * Lists channels with unread mentions in a specific guild.
 */
export function listUnreadMentionChannels(guildId: string) {
    const gid = String(guildId || "").trim();
    if (!gid) throw new Error("guild_id is required");
    const all = Object.values(ChannelStore?.getMutableGuildChannelsForGuild?.(gid) ?? {});
    return all
        .map(c => ({ id: c.id, name: c.name, mentions: ReadStateStore?.getMentionCount?.(c.id) ?? 0 }))
        .filter(x => x.mentions > 0);
}

/**
 * Summarizes unread channels and mentions across all guilds and DMs.
 */
export function listUnreadSummary(onlyMentions = false) {
    const dms = listDms(undefined, 100).filter(d => onlyMentions ? d.mentionCount > 0 : (d.unread || d.mentionCount > 0));
    const guilds: Array<{ guildId: string; guildName: string; channels: Array<{ id: string; name: string; unread: boolean; mentions: number; }>; }> = [];

    for (const g of Object.values(GuildStore?.getGuilds?.() ?? {})) {
        const channels = Object.values(ChannelStore?.getMutableGuildChannelsForGuild?.(g.id) ?? {})
            .map(c => ({
                id: c.id,
                name: c.name,
                unread: Boolean(ReadStateStore?.hasUnread?.(c.id)),
                mentions: ReadStateStore?.getMentionCount?.(c.id) ?? 0
            }))
            .filter(c => onlyMentions ? c.mentions > 0 : (c.unread || c.mentions > 0));

        if (channels.length > 0) {
            guilds.push({ guildId: g.id, guildName: g.name, channels });
        }
    }

    return { dms, guilds };
}

/**
 * Searches cached users, friends, and optionally members of a specific guild.
 */
export function searchUsers(query: string, guildId?: string, limit = 20) {
    const needle = String(query || "").trim().toLowerCase();
    if (!needle) throw new Error("query is required");
    const max = Math.min(Math.max(Number(limit || 20), 1), 50);

    const seen = new Map<string, any>();
    const addUser = (u: User | undefined | null, nick: string | null = null, isFriend = false) => {
        if (!u) return;
        const match = u.id === needle
            || u.username.toLowerCase().includes(needle)
            || (u.globalName?.toLowerCase().includes(needle) ?? false)
            || (nick?.toLowerCase().includes(needle) ?? false);
        if (!match) return;
        if (!seen.has(u.id)) {
            seen.set(u.id, {
                ...serializeUser(u),
                nick,
                isFriend,
                status: PresenceStore?.getStatus?.(u.id) ?? "offline"
            });
        }
    };

    const friendIds = RelationshipStore?.getFriendIDs?.() ?? [];
    for (const fid of friendIds) {
        addUser(UserStore?.getUser?.(fid), null, true);
    }

    const targetGuildId = guildId?.trim() || SelectedGuildStore?.getGuildId?.();
    if (targetGuildId) {
        const members = GuildMemberStore?.getMembers?.(targetGuildId) ?? [];
        for (const m of members) {
            addUser(UserStore?.getUser?.(m.userId), m.nick ?? null, friendIds.includes(m.userId));
        }
    }

    const allUsers = Object.values((UserStore as any)?.getUsers?.() ?? {}) as User[];
    for (const u of allUsers) {
        if (seen.size >= max) break;
        addUser(u, null, friendIds.includes(u.id));
    }

    return [...seen.values()].slice(0, max);
}

/**
 * Gets detailed info for a user by ID, including status, relationship, and guild member details.
 */
export function getUserInfo(userId: string, guildId?: string) {
    const uid = String(userId || "").trim();
    if (!uid) throw new Error("user_id is required");
    const user = UserStore?.getUser?.(uid);
    if (!user) return { error: "User not in cache", userId: uid };

    const gid = guildId?.trim() || SelectedGuildStore?.getGuildId?.();
    const member = gid ? GuildMemberStore?.getMember?.(gid, uid) : null;

    return {
        ...serializeUser(user),
        status: PresenceStore?.getStatus?.(uid) ?? "offline",
        isFriend: Boolean(RelationshipStore?.isFriend?.(uid)),
        isBlocked: Boolean(RelationshipStore?.isBlocked?.(uid)),
        member: member
            ? {
                guildId: gid,
                nick: member.nick ?? null,
                roles: member.roles ?? [],
                joinedAt: member.joinedAt ?? null
            }
            : null
    };
}

/**
 * Reads structured messages from MessageStore (optionally fetching from API if cache is insufficient).
 */
export async function readMessages(channelId?: string, limit = 20, before?: string, fetchFromApi = false) {
    const cid = resolveChannelId(channelId);
    const max = Math.min(Math.max(Number(limit || 20), 1), 100);

    const existing = MessageStore?.getMessages?.(cid)?._array ?? [];
    if (fetchFromApi || before || existing.length < Math.min(max, 10)) {
        try {
            await MessageActions.fetchMessages({ channelId: cid, limit: max, before });
        } catch {
            // Fall back to whatever is already cached in MessageStore
        }
    }

    const messages = MessageStore?.getMessages?.(cid)?._array ?? [];
    const slice = before
        ? messages.filter(m => m.id < before).slice(-max)
        : messages.slice(-max);

    return {
        channelId: cid,
        count: slice.length,
        messages: slice.map(serializeMessage)
    };
}

/**
 * Sends a message to a channel (defaults to current channel), optionally replying to a message ID.
 * Uses waitForChannelReady=false for background channels and guards with a timeout so it won't hang after account switches.
 */
export async function sendMessage(
    content: string,
    channelId?: string,
    replyToMessageId?: string,
    mentionRepliedUser = false,
    timeoutMs = 8000
) {
    const text = String(content || "");
    if (!text) throw new Error("content is required");
    const cid = resolveChannelId(channelId);
    const channel = ChannelStore?.getChannel?.(cid);
    const isCurrentChannel = SelectedChannelStore?.getChannelId?.() === cid;
    const beforeLastId = MessageStore?.getLastMessage?.(cid)?.id ?? null;

    const options: Record<string, any> = {};
    if (replyToMessageId) {
        options.messageReference = {
            channel_id: cid,
            message_id: replyToMessageId,
            ...(channel?.guild_id ? { guild_id: channel.guild_id } : {})
        };
        options.allowedMentions = {
            parse: ["users", "roles", "everyone"],
            replied_user: Boolean(mentionRepliedUser)
        };
    }

    const sendPromise = sendDiscordMessage(cid, { content: text }, isCurrentChannel, options);
    const safeTimeout = Math.min(Math.max(Number(timeoutMs || 8000), 1000), 20000);
    let timedOut = false;

    await Promise.race([
        sendPromise,
        new Promise<void>(resolve => setTimeout(() => {
            timedOut = true;
            resolve();
        }, safeTimeout))
    ]);

    const last = MessageStore?.getLastMessage?.(cid);
    const meId = UserStore?.getCurrentUser?.()?.id;
    const sentMsg = (MessageStore?.getMessages?.(cid)?._array ?? [])
        .slice(-10)
        .reverse()
        .find(m => m.id !== beforeLastId && (!meId || m.author?.id === meId) && (m.content ?? "") === text);

    return {
        sent: timedOut ? "pending_or_sent" : true,
        timedOut,
        channelId: cid,
        sentMessageId: sentMsg?.id ?? null,
        latestMessage: last ? serializeMessage(last) : null
    };
}

/**
 * High-level bot command helper: optional per-channel pacing, sends a message, waits for a fresh reply
 * (matching content, embeds, and Components V2 text), flags cooldown (⏳) or captcha, and optionally clicks a button.
 */
export async function sendAndWaitReply(
    content: string,
    channelId?: string,
    fromAuthorId?: string,
    contains?: string,
    timeoutMs = 12000,
    confirmButton?: string,
    minIntervalMs = 0,
    replyToMessageId?: string,
    mentionRepliedUser = false
) {
    const text = String(content || "");
    if (!text) throw new Error("content is required");
    const cid = resolveChannelId(channelId);
    const timeout = Math.min(Math.max(Number(timeoutMs || 12000), 1000), 30000);
    const minInterval = Math.min(Math.max(Number(minIntervalMs || 0), 0), 30000);
    const needle = contains ? contains.toLowerCase() : null;
    const meId = UserStore?.getCurrentUser?.()?.id ?? null;
    const authorFilter = fromAuthorId ? String(fromAuthorId).trim() : null;
    const beforeLastId = MessageStore?.getLastMessage?.(cid)?.id ?? null;

    const isNewerSnowflake = (candidateId: string, refId: string | null): boolean => {
        if (!refId) return true;
        try {
            return BigInt(candidateId) > BigInt(refId);
        } catch {
            return candidateId > refId;
        }
    };

    let pacedWaitMs = 0;
    if (minInterval > 0) {
        const lastAt = lastCommandAtByChannel.get(cid) ?? 0;
        const elapsed = Date.now() - lastAt;
        if (elapsed < minInterval) {
            pacedWaitMs = minInterval - elapsed;
            await new Promise(r => setTimeout(r, pacedWaitMs));
        }
    }

    let sentMessageId: string | null = null;
    let cooldownDetected = false;
    let captchaDetected = false;
    let matchedReply: any = null;
    let done = false;

    const matchReply = (ev: any): boolean => {
        const msg = ev?.message;
        if (!msg || msg.channel_id !== cid) return false;
        if (meId && msg.author?.id === meId) {
            if (!sentMessageId && (msg.content ?? "") === text && isNewerSnowflake(msg.id, beforeLastId)) {
                sentMessageId = msg.id;
            }
            return false;
        }
        if (!isNewerSnowflake(msg.id, beforeLastId)) return false;
        if (sentMessageId && !isNewerSnowflake(msg.id, sentMessageId)) return false;
        if (authorFilter && msg.author?.id !== authorFilter) return false;
        const hay = buildSearchHaystack(msg);
        if (CAPTCHA_RE.test(hay)) {
            captchaDetected = true;
            return true;
        }
        if (needle && !hay.toLowerCase().includes(needle)) return false;
        return true;
    };

    const replyPromise = new Promise<any>(resolve => {
        const cleanup = () => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            FluxDispatcher.unsubscribe("MESSAGE_CREATE", onMessage);
            FluxDispatcher.unsubscribe("MESSAGE_UPDATE", onMessage);
            FluxDispatcher.unsubscribe("MESSAGE_REACTION_ADD", onReaction);
        };

        const onReaction = (ev: any) => {
            if (ev?.channelId !== cid) return;
            const emojiName = ev?.emoji?.name ?? "";
            if (emojiName === "⏳" && (!sentMessageId || ev.messageId === sentMessageId)) {
                cooldownDetected = true;
                cleanup();
                resolve(null);
            }
        };

        const onMessage = (ev: any) => {
            if (!matchReply(ev)) return;
            const msg = ev.message;
            cleanup();
            const storeMsg = MessageStore?.getMessage?.(cid, msg.id);
            matchedReply = storeMsg ? serializeMessage(storeMsg) : {
                id: msg.id,
                channelId: msg.channel_id,
                author: serializeUser(msg.author),
                content: msg.content ?? "",
                componentText: extractComponentTextFromRaw(msg.components),
                renderedText: buildSearchHaystack(msg)
            };
            resolve(matchedReply);
        };

        const timer = setTimeout(() => {
            cleanup();
            resolve(null);
        }, timeout);

        FluxDispatcher.subscribe("MESSAGE_CREATE", onMessage);
        FluxDispatcher.subscribe("MESSAGE_UPDATE", onMessage);
        FluxDispatcher.subscribe("MESSAGE_REACTION_ADD", onReaction);
    });

    lastCommandAtByChannel.set(cid, Date.now());
    const sendRes = await sendMessage(text, cid, replyToMessageId, mentionRepliedUser, Math.min(timeout, 8000));
    if (!sentMessageId && sendRes.sentMessageId) sentMessageId = sendRes.sentMessageId;

    const reply = await replyPromise;
    const result: Record<string, any> = {
        sent: sendRes.sent,
        channelId: cid,
        sentMessageId,
        pacedWaitMs,
        cooldownDetected,
        captchaDetected,
        timedOut: !reply && !cooldownDetected,
        reply
    };

    if (confirmButton && reply?.id && !cooldownDetected && !captchaDetected) {
        await new Promise(r => setTimeout(r, 250));
        const followUpPromise = waitForMessage(cid, authorFilter || reply.author?.id || undefined, undefined, Math.min(timeout, 10000));
        try {
            result.confirmed = clickMessageButton(reply.id, confirmButton, cid);
            if (result.confirmed?.clicked) {
                const fu = await followUpPromise;
                result.followUp = fu;
            }
        } catch (err: any) {
            result.confirmed = { clicked: false, error: err?.message ?? String(err) };
        }
    }

    return result;
}

/**
 * Edits an existing message authored by the current user.
 */
export async function editMessage(messageId: string, content: string, channelId?: string) {
    const cid = resolveChannelId(channelId);
    if (!messageId) throw new Error("message_id is required");
    await MessageActions.editMessage(cid, messageId, { content: String(content || "") });
    const updated = MessageStore?.getMessage?.(cid, messageId);
    return { edited: true, channelId: cid, messageId, message: updated ? serializeMessage(updated) : null };
}

/**
 * Deletes a message by ID.
 */
export async function deleteMessage(messageId: string, channelId?: string) {
    const cid = resolveChannelId(channelId);
    if (!messageId) throw new Error("message_id is required");
    await MessageActions.deleteMessage(cid, messageId);
    return { deleted: true, channelId: cid, messageId };
}

/**
 * Adds or removes an emoji reaction on a message.
 */
export async function reactMessage(messageId: string, emoji: string, remove = false, channelId?: string) {
    const cid = resolveChannelId(channelId);
    if (!messageId) throw new Error("message_id is required");
    if (!emoji) throw new Error("emoji is required");

    const encoded = normalizeEmojiForApi(emoji);
    const url = `/channels/${cid}/messages/${messageId}/reactions/${encoded}/@me`;
    if (remove) {
        await RestAPI.del({ url });
    } else {
        await RestAPI.put({ url });
    }
    return { ok: true, channelId: cid, messageId, emoji, action: remove ? "removed" : "added" };
}

/**
 * Marks a channel as read.
 */
export function markAsRead(channelId?: string) {
    const cid = resolveChannelId(channelId);
    const ackMod = findByProps("ack", "bulkAck") as any;
    if (!ackMod?.ack) throw new Error("Channel ack API unavailable");
    ackMod.ack(cid);
    return { ok: true, channelId: cid };
}

/**
 * Searches messages in a guild or channel using Discord's native search endpoint.
 */
export async function searchMessages(
    query: string,
    guildId?: string,
    channelId?: string,
    authorId?: string,
    limit = 15
) {
    const q = String(query || "").trim();
    if (!q) throw new Error("query is required");
    const max = Math.min(Math.max(Number(limit || 15), 1), 25);

    const gid = guildId?.trim() || SelectedGuildStore?.getGuildId?.();
    const cid = channelId?.trim();
    const url = gid
        ? `/guilds/${gid}/messages/search`
        : cid
            ? `/channels/${cid}/messages/search`
            : null;
    if (!url) throw new Error("guild_id or channel_id is required");

    const params: Record<string, string | number> = { content: q };
    if (cid && gid) params.channel_id = cid;
    if (authorId) params.author_id = authorId;

    const res = await RestAPI.get({ url, query: params });
    const groups: any[][] = res?.body?.messages ?? [];
    const hits = groups
        .map(group => group.find(m => m.hit) ?? group[0])
        .filter(Boolean)
        .slice(0, max)
        .map((m: any) => ({
            id: m.id,
            channelId: m.channel_id,
            author: serializeUser(m.author),
            content: m.content ?? "",
            timestamp: m.timestamp ?? ""
        }));

    return {
        totalResults: res?.body?.total_results ?? hits.length,
        count: hits.length,
        messages: hits
    };
}

/**
 * Waits for a matching MESSAGE_CREATE or MESSAGE_UPDATE event via FluxDispatcher.
 */
export function waitForMessage(
    channelId?: string,
    fromAuthorId?: string,
    contains?: string,
    timeoutMs = 10000
) {
    const cid = resolveChannelId(channelId);
    const timeout = Math.min(Math.max(Number(timeoutMs || 10000), 500), 30000);
    const needle = contains ? contains.toLowerCase() : null;

    return new Promise(resolve => {
        let done = false;
        const cleanup = () => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            FluxDispatcher.unsubscribe("MESSAGE_CREATE", onMessage);
            FluxDispatcher.unsubscribe("MESSAGE_UPDATE", onMessage);
        };

        const onMessage = (ev: any) => {
            const msg = ev?.message;
            if (!msg || msg.channel_id !== cid) return;
            if (fromAuthorId && msg.author?.id !== fromAuthorId) return;
            if (needle) {
                const hay = buildSearchHaystack(msg).toLowerCase();
                if (!hay.includes(needle)) return;
            }
            cleanup();
            const storeMsg = MessageStore?.getMessage?.(cid, msg.id);
            resolve({
                matched: true,
                eventType: ev.type,
                message: storeMsg ? serializeMessage(storeMsg) : {
                    id: msg.id,
                    channelId: msg.channel_id,
                    author: serializeUser(msg.author),
                    content: msg.content ?? "",
                    componentText: extractComponentTextFromRaw(msg.components),
                    renderedText: buildSearchHaystack(msg)
                }
            });
        };

        const timer = setTimeout(() => {
            cleanup();
            resolve({ matched: false, timedOut: true, channelId: cid });
        }, timeout);

        FluxDispatcher.subscribe("MESSAGE_CREATE", onMessage);
        FluxDispatcher.subscribe("MESSAGE_UPDATE", onMessage);
    });
}

/**
 * Clicks a button inside a rendered message by label substring or 0-based index.
 */
export function clickMessageButton(messageId: string, button: string | number, channelId?: string) {
    const el = findMessageElement(messageId, channelId);
    if (!el) throw new Error(`Message ${messageId} not found in current view (open the channel first)`);

    const buttons = [...el.querySelectorAll<HTMLButtonElement>("button")].filter(b => {
        const text = b.innerText.trim() || b.getAttribute("aria-label") || "";
        return text.length > 0 || b.closest("[class*=accessories]") != null;
    });

    let target: HTMLButtonElement | undefined;
    if (typeof button === "number") {
        target = buttons[button];
    } else {
        const want = String(button).trim().toLowerCase();
        target = buttons.find(b => (b.innerText.trim() || b.getAttribute("aria-label") || "").toLowerCase() === want)
            ?? buttons.find(b => (b.innerText.trim() || b.getAttribute("aria-label") || "").toLowerCase().includes(want));
    }

    if (!target) {
        return {
            error: "Button not found",
            available: buttons.map((b, i) => ({ index: i, label: b.innerText.trim() || b.getAttribute("aria-label") || "" }))
        };
    }
    if (target.disabled) {
        return { error: "Button is disabled", label: target.innerText.trim() || target.getAttribute("aria-label") || "" };
    }

    target.click();
    return {
        clicked: true,
        messageId,
        label: target.innerText.trim() || target.getAttribute("aria-label") || ""
    };
}

/**
 * Opens a select menu on a rendered message and picks one or more option labels.
 */
export async function selectMessageMenu(messageId: string, optionLabels: string[], menuIndex = 0, channelId?: string) {
    const el = findMessageElement(messageId, channelId);
    if (!el) throw new Error(`Message ${messageId} not found in current view (open the channel first)`);

    const triggers = [...el.querySelectorAll<HTMLElement>("[role=button][aria-haspopup=listbox], [role=combobox]")];
    const trigger = triggers[menuIndex];
    if (!trigger) throw new Error(`Select menu at index ${menuIndex} not found on message ${messageId}`);

    trigger.click();
    await new Promise(r => setTimeout(r, 250));

    const options = [...document.querySelectorAll<HTMLElement>("[role=option]")];
    const selected: string[] = [];
    for (const wantRaw of optionLabels) {
        const want = String(wantRaw).trim().toLowerCase();
        const match = options.find(o => o.innerText.trim().toLowerCase() === want)
            ?? options.find(o => o.innerText.trim().toLowerCase().includes(want));
        if (match) {
            match.click();
            selected.push(match.innerText.trim());
        }
    }

    return {
        messageId,
        selected,
        available: options.map(o => o.innerText.trim())
    };
}

/**
 * Fills text inputs in the currently open Discord modal and clicks its submit button.
 */
export function submitModal(fields: Record<string, string>, submitButtonLabel?: string) {
    const modal = document.querySelector<HTMLElement>("[role=dialog]");
    if (!modal) throw new Error("No open modal dialog found");

    const inputs = [...modal.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>("input:not([type=hidden]), textarea")];
    const filled: string[] = [];

    for (const [key, val] of Object.entries(fields ?? {})) {
        const k = key.toLowerCase();
        const byIndex = /^\d+$/.test(key) ? inputs[Number(key)] : undefined;
        const target = byIndex ?? inputs.find(inp => {
            const label = inp.getAttribute("aria-label") || inp.placeholder || inp.name || "";
            const parentLabel = inp.closest("label")?.innerText || "";
            return label.toLowerCase().includes(k) || parentLabel.toLowerCase().includes(k);
        });
        if (target) {
            setNativeInputValue(target, String(val));
            filled.push(key);
        }
    }

    const buttons = [...modal.querySelectorAll<HTMLButtonElement>("button")];
    const submitBtn = submitButtonLabel
        ? buttons.find(b => b.innerText.trim().toLowerCase().includes(submitButtonLabel.toLowerCase()))
        : buttons.find(b => b.type === "submit") ?? buttons[buttons.length - 1];

    if (submitBtn && !submitBtn.disabled) {
        submitBtn.click();
    }

    return {
        filled,
        submitted: Boolean(submitBtn && !submitBtn.disabled),
        submitButton: submitBtn?.innerText.trim() ?? null
    };
}

/**
 * Lists available Vencord slash commands and Discord application commands in the current context.
 */
export function listSlashCommands(channelId?: string, filter?: string) {
    const cid = resolveChannelId(channelId);
    const channel = ChannelStore?.getChannel?.(cid);
    const needle = String(filter || "").trim().toLowerCase();

    const vcList = Object.values(vencordCommands ?? {}).map(cmd => ({
        source: "vencord",
        name: cmd.name,
        description: cmd.description,
        options: (cmd.options ?? []).map(o => ({ name: o.name, description: o.description, required: Boolean(o.required) }))
    }));

    const discordCmds: any[] = [];
    try {
        const idx = ApplicationCommandIndexStore as any;
        const ctx = channel?.guild_id
            ? idx?.getContextState?.({ type: "guild", guildId: channel.guild_id })
            : idx?.getContextState?.({ type: "channel", channel });
        const list = ctx?.result?.sections?.flatMap?.((s: any) => s.commands ?? []) ?? [];
        for (const c of list) {
            discordCmds.push({
                source: "discord",
                id: c.id,
                applicationId: c.applicationId,
                name: c.name,
                description: c.description ?? "",
                options: (c.options ?? []).map((o: any) => ({ name: o.name, description: o.description ?? "", required: Boolean(o.required) }))
            });
        }
    } catch {
        // ApplicationCommandIndexStore shape can vary across builds
    }

    const all = [...vcList, ...discordCmds];
    return needle
        ? all.filter(c => c.name.toLowerCase().includes(needle) || c.description.toLowerCase().includes(needle))
        : all;
}

/**
 * Executes a registered Vencord slash command directly by name.
 */
export async function runVencordCommand(commandName: string, args: Record<string, string | number | boolean> = {}, channelId?: string) {
    const cid = resolveChannelId(channelId);
    const channel = ChannelStore?.getChannel?.(cid);
    const guild = channel?.guild_id ? GuildStore?.getGuild?.(channel.guild_id) : undefined;
    const cmd = vencordCommands[commandName.replace(/^\//, "")];
    if (!cmd) {
        return { error: "Vencord command not found", available: Object.keys(vencordCommands) };
    }

    const opts = Object.entries(args).map(([k, v]) => ({
        name: k,
        value: v,
        type: typeof v === "boolean" ? 5 : typeof v === "number" ? 4 : 3
    }));

    const result = await cmd.execute(opts as any, { channel, guild } as any);
    return { executed: cmd.name, result: result ?? null };
}

/**
 * Gets current voice state and participants in the active voice channel or a specified guild.
 */
export function getVoiceState(guildId?: string) {
    const currentChannelId = SelectedChannelStore?.getVoiceChannelId?.() ?? null;
    const currentChannel = currentChannelId ? ChannelStore?.getChannel?.(currentChannelId) : null;
    const gid = guildId?.trim() || currentChannel?.guild_id || SelectedGuildStore?.getGuildId?.();

    const voiceStates = gid ? (VoiceStateStore as any)?.getVoiceStates?.(gid) ?? {} : {};
    const participants = Object.values(voiceStates)
        .filter((vs: any) => vs?.channelId && (!currentChannelId || guildId || vs.channelId === currentChannelId))
        .map((vs: any) => ({
            user: serializeUser(UserStore?.getUser?.(vs.userId)),
            channelId: vs.channelId,
            channelName: ChannelStore?.getChannel?.(vs.channelId)?.name ?? null,
            selfMute: Boolean(vs.selfMute),
            selfDeaf: Boolean(vs.selfDeaf),
            mute: Boolean(vs.mute),
            deaf: Boolean(vs.deaf),
            selfVideo: Boolean(vs.selfVideo),
            selfStream: Boolean(vs.selfStream)
        }));

    return {
        connected: Boolean(currentChannelId),
        channelId: currentChannelId,
        channelName: currentChannel?.name ?? null,
        guildId: currentChannel?.guild_id ?? null,
        selfMute: Boolean(MediaEngineStore?.isSelfMute?.()),
        selfDeaf: Boolean(MediaEngineStore?.isSelfDeaf?.()),
        participants
    };
}

/**
 * Joins a voice channel by ID, or disconnects when channelId is null/empty.
 */
export function setVoiceChannel(channelId: string | null) {
    const voiceMod = findByProps("selectVoiceChannel") as any;
    if (!voiceMod?.selectVoiceChannel) throw new Error("selectVoiceChannel API unavailable");
    voiceMod.selectVoiceChannel(channelId || null);
    return { connected: Boolean(channelId), channelId: channelId || null };
}

/**
 * Sets self-mute and/or self-deaf audio states.
 */
export function setAudioState(mute?: boolean, deaf?: boolean) {
    const audioMod = findByProps("toggleSelfMute", "toggleSelfDeaf") as any;
    if (!audioMod) throw new Error("Audio toggle API unavailable");

    if (typeof mute === "boolean" && Boolean(MediaEngineStore?.isSelfMute?.()) !== mute) {
        audioMod.toggleSelfMute();
    }
    if (typeof deaf === "boolean" && Boolean(MediaEngineStore?.isSelfDeaf?.()) !== deaf) {
        audioMod.toggleSelfDeaf();
    }

    return {
        selfMute: Boolean(MediaEngineStore?.isSelfMute?.()),
        selfDeaf: Boolean(MediaEngineStore?.isSelfDeaf?.())
    };
}

/**
 * Updates Discord online status and/or custom status text.
 */
export async function setStatus(status?: "online" | "idle" | "dnd" | "invisible", customText?: string | null) {
    const creator = UserSettingsActionCreators?.PreloadedUserSettingsActionCreators as any;
    if (!creator?.updateAsync) throw new Error("PreloadedUserSettingsActionCreators unavailable");

    await creator.updateAsync(
        "status",
        (s: any) => {
            if (status) {
                s.status = { value: status };
            }
            if (customText !== undefined) {
                s.customStatus = customText
                    ? { text: customText, emojiId: "0", emojiName: "", expiresAtMs: "0" }
                    : undefined;
            }
        },
        0
    );

    return {
        status: status ?? SelfPresenceStore?.getStatus?.() ?? null,
        customText: customText ?? null
    };
}

/**
 * Returns Vencord runtime info, build flags, plugin counts, and pending patches count.
 */
export function getVencordInfo() {
    const allPlugins = Object.values(plugins);
    const enabledCount = allPlugins.filter(p => isPluginEnabled(p.name)).length;
    const pendingPatches = patches.filter(p => !p.all && p.predicate?.() !== false);

    return {
        bridgeVersion: BRIDGE_VERSION,
        gitHash: gitHash || null,
        flags: {
            isDev: Boolean(IS_DEV),
            isWeb: Boolean(IS_WEB),
            isVesktop: Boolean(IS_VESKTOP),
            isDiscordDesktop: Boolean(IS_DISCORD_DESKTOP)
        },
        plugins: {
            total: allPlugins.length,
            enabled: enabledCount
        },
        pendingPatchesCount: pendingPatches.length,
        useQuickCss: Boolean(Settings.useQuickCss),
        enabledThemes: Settings.enabledThemes ?? [],
        themeLinks: Settings.themeLinks ?? []
    };
}

/**
 * Lists Vencord plugins with status, metadata, and setting keys.
 */
export function listPlugins(filter?: string, enabledOnly = false, hasSettingsOnly = false) {
    const needle = String(filter || "").trim().toLowerCase();
    return Object.values(plugins)
        .filter(p => {
            if (enabledOnly && !isPluginEnabled(p.name)) return false;
            if (hasSettingsOnly && !p.settings) return false;
            if (needle) {
                return p.name.toLowerCase().includes(needle)
                    || (p.description?.toLowerCase().includes(needle) ?? false);
            }
            return true;
        })
        .map(p => ({
            name: p.name,
            description: p.description,
            enabled: isPluginEnabled(p.name),
            started: Boolean(p.started),
            required: Boolean(p.required),
            requiresRestart: pluginRequiresRestart(p),
            dependencies: p.dependencies ?? [],
            hasSettings: Boolean(p.settings),
            settingsKeys: p.settings ? Object.keys(p.settings.def) : []
        }))
        .sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Gets detailed metadata and all settings (schema + current values) for a Vencord plugin.
 */
export function getPlugin(pluginName: string) {
    const p = plugins[pluginName] ?? Object.values(plugins).find(x => x.name.toLowerCase() === pluginName.toLowerCase());
    if (!p) throw new Error(`Plugin not found: ${pluginName}`);

    const settingsList = p.settings
        ? Object.entries(p.settings.def).map(([k, def]) =>
            serializeSettingDef(k, def, Settings.plugins[p.name]?.[k])
        )
        : [];

    return {
        name: p.name,
        description: p.description,
        enabled: isPluginEnabled(p.name),
        started: Boolean(p.started),
        required: Boolean(p.required),
        isDependency: Boolean(p.isDependency),
        requiresRestart: pluginRequiresRestart(p),
        dependencies: p.dependencies ?? [],
        patchesCount: p.patches?.length ?? 0,
        settings: settingsList
    };
}

/**
 * Enables or disables a Vencord plugin, starting/stopping it live when no restart is required.
 */
export function setPluginEnabled(pluginName: string, enabled: boolean) {
    const p = plugins[pluginName] ?? Object.values(plugins).find(x => x.name.toLowerCase() === pluginName.toLowerCase());
    if (!p) throw new Error(`Plugin not found: ${pluginName}`);
    if (p.required && !enabled) throw new Error(`Plugin ${p.name} is required and cannot be disabled`);

    const restartRequired = pluginRequiresRestart(p);
    let depRestartRequired = false;

    if (enabled) {
        const depRes = startDependenciesRecursive(p);
        depRestartRequired = depRes.restartNeeded;
        Settings.plugins[p.name].enabled = true;
        if (!restartRequired) {
            startPlugin(p);
        }
    } else {
        Settings.plugins[p.name].enabled = false;
        if (!restartRequired) {
            stopPlugin(p);
        }
    }

    return {
        name: p.name,
        enabled: isPluginEnabled(p.name),
        started: Boolean(p.started),
        restartRequired: restartRequired || depRestartRequired
    };
}

/**
 * Updates a single setting on a Vencord plugin.
 */
export function setPluginSetting(pluginName: string, key: string, value: unknown) {
    const p = plugins[pluginName] ?? Object.values(plugins).find(x => x.name.toLowerCase() === pluginName.toLowerCase());
    if (!p) throw new Error(`Plugin not found: ${pluginName}`);
    if (!p.settings || !(key in p.settings.def)) {
        throw new Error(`Setting "${key}" not found on plugin ${p.name}`);
    }

    const def = p.settings.def[key];
    Settings.plugins[p.name][key] = value;
    return {
        plugin: p.name,
        key,
        value: Settings.plugins[p.name][key],
        restartRequired: "restartNeeded" in def ? Boolean(def.restartNeeded) : false
    };
}

/**
 * Returns non-sensitive top-level Vencord settings.
 */
export function getVencordSettings() {
    const out: Record<string, unknown> = {};
    for (const key of SAFE_VENCORD_SETTINGS) {
        out[key] = (Settings as any)[key];
    }
    return out;
}

/**
 * Updates a safe top-level Vencord setting.
 */
export function setVencordSetting(key: string, value: unknown) {
    if (!SAFE_VENCORD_SETTINGS.has(key)) {
        throw new Error(`Setting "${key}" is not writable via MCP. Allowed: ${[...SAFE_VENCORD_SETTINGS].join(", ")}`);
    }
    (Settings as any)[key] = value;
    return { key, value: (Settings as any)[key] };
}

/**
 * Gets the current QuickCSS content and enabled state.
 */
export async function getQuickCss() {
    const css = await VencordNative.quickCss.get();
    return { enabled: Boolean(Settings.useQuickCss), css };
}

/**
 * Sets QuickCSS content live and optionally enables/disables QuickCSS.
 */
export async function setQuickCss(css: string, enable?: boolean) {
    await VencordNative.quickCss.set(String(css ?? ""));
    if (typeof enable === "boolean") {
        Settings.useQuickCss = enable;
    }
    return { enabled: Boolean(Settings.useQuickCss), length: String(css ?? "").length };
}

/**
 * Lists local themes and online theme links.
 */
export async function listThemes() {
    let localThemes: any[] = [];
    try {
        localThemes = await VencordNative.themes.getThemesList();
    } catch {
        // Web/unsupported target
    }
    const enabledSet = new Set(Settings.enabledThemes ?? []);
    return {
        localThemes: localThemes.map(t => ({
            fileName: t.fileName,
            name: t.name ?? t.fileName,
            author: t.author ?? null,
            description: t.description ?? null,
            enabled: enabledSet.has(t.fileName)
        })),
        themeLinks: Settings.themeLinks ?? []
    };
}

/**
 * Enables or disables a local theme file or updates online themeLinks.
 */
export function setThemeEnabled(fileName: string, enabled: boolean) {
    const current = new Set(Settings.enabledThemes ?? []);
    if (enabled) current.add(fileName);
    else current.delete(fileName);
    Settings.enabledThemes = [...current];
    return { enabledThemes: Settings.enabledThemes };
}

/**
 * Replaces the list of online theme CSS URLs.
 */
export function setThemeLinks(links: string[]) {
    Settings.themeLinks = links.map(l => String(l).trim()).filter(Boolean);
    return { themeLinks: Settings.themeLinks };
}

/**
 * Opens a Vencord or Discord user settings tab in the UI.
 */
export function openVencordSettings(tab = "vencord_main_panel") {
    SettingsRouter.openUserSettings(tab);
    return { opened: tab };
}

/**
 * Inspects pending/unapplied webpack patches, optionally filtered by plugin name.
 */
export function getPatchStatus(pluginFilter?: string) {
    const needle = String(pluginFilter || "").trim().toLowerCase();
    const pending = patches
        .filter(p => !p.all && p.predicate?.() !== false)
        .filter(p => !needle || p.plugin.toLowerCase().includes(needle))
        .map(p => ({ plugin: p.plugin, find: String(p.find) }));

    return {
        pendingCount: pending.length,
        pending
    };
}

/**
 * Displays a toast notification in Discord.
 */
export function showToast(text: string, variant: "info" | "success" | "failure" = "info") {
    showDiscordToast({ text: String(text || ""), variant } as any);
    return { shown: true, text, variant };
}

/**
 * Reloads the renderer window or performs a full app relaunch.
 */
export function relaunchClient(hard = false) {
    setTimeout(() => {
        if (hard) relaunch();
        else location.reload();
    }, 100);
    return { scheduled: true, mode: hard ? "relaunch" : "reload" };
}
