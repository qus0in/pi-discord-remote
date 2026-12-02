import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Events, MessageFlags, Routes } from "discord.js";
import { expect, it, vi } from "vitest";
import discordRemote from "../index.js";

const fixture = vi.hoisted(() => ({
  guild: "12345678901234567", channel: "12345678901234568", app: "12345678901234569", command: "12345678901234570",
  clients: [] as import("node:events").EventEmitter[], load: vi.fn(), get: vi.fn(), post: vi.fn(), send: vi.fn(),
}));

vi.mock("../config.js", async original => ({ ...await original<typeof import("../config.js")>(),
  loadConfig: fixture.load, writeActiveChannelState: vi.fn(async () => {}),
}));
vi.mock("discord.js", async original => {
  const { EventEmitter } = await import("node:events");
  return {
    ...await original<typeof import("discord.js")>(),
    Client: class extends EventEmitter {
      private ready = false;
      readonly application = { id: fixture.app };
      readonly channels = { fetch: async () => ({ isTextBased: () => true, send: fixture.send }) };
      constructor() { super(); fixture.clients.push(this); }
      isReady() { return this.ready; }
      async login() { this.ready = true; this.emit("ready", this); }
      async destroy() { this.ready = false; }
    },
    REST: class {
      setToken() { return this; }
      get = fixture.get;
      post = fixture.post;
    },
  };
});

function slash(id: string, user = "operator") {
  return {
    id, guildId: fixture.guild, channelId: fixture.channel, user: { id: user, bot: false },
    commandName: "usage", commandId: fixture.command, commandGuildId: fixture.guild,
    options: { data: [] }, isChatInputCommand: () => true,
    deferReply: vi.fn(async () => {}), editReply: vi.fn(async () => {}),
  };
}

it("uses the same client for queries, registers only on demand, and replaces the listener on reconnect and stop", async () => {
  const root = await mkdtemp(join(tmpdir(), "discord-query-lifecycle-"));
  const scripts = join(root, ".pi", "scripts");
  const handlers = new Map<string, (event: { reason: string }) => Promise<void>>();
  const notify = vi.fn();
  let run!: (command: string, ctx: unknown) => Promise<void>;
  discordRemote(new Proxy({
    on: (event: string, handler: (event: { reason: string }) => Promise<void>) => handlers.set(event, handler),
    registerCommand: (_: string, spec: { handler: typeof run }) => { run = spec.handler; },
  }, { get: (target, key) => Reflect.get(target, key) ?? (() => {}) }) as unknown as Parameters<typeof discordRemote>[0]);
  const ctx = { cwd: "/untrusted/session", ui: { notify, setStatus() {} } };
  try {
    await mkdir(scripts, { recursive: true });
    await writeFile(join(scripts, "notify.sh"), '#!/bin/sh\nprintf "%s\\n" "$@"\n', { mode: 0o700 });
    fixture.load.mockResolvedValue({
      token: "fixture-token", guildId: fixture.guild, allowedUserIds: ["operator"],
      queries: { harnessRoot: root, commandIds: { usage: fixture.command } },
    });
    fixture.get.mockResolvedValueOnce({ type: 0, guild_id: fixture.guild }).mockResolvedValue([]);
    fixture.post.mockResolvedValue({ id: fixture.command, name: "usage", type: 1 });
    await run(`start ${fixture.channel}`, ctx);
    const first: EventEmitter = fixture.clients[0];
    expect(first.listenerCount(Events.MessageCreate)).toBe(1);
    expect(first.listenerCount(Events.InteractionCreate)).toBe(1);
    expect(fixture.post).not.toHaveBeenCalled();

    const interaction = slash("first");
    first.emit(Events.InteractionCreate, interaction);
    first.emit(Events.InteractionCreate, interaction);
    await vi.waitFor(() => expect(interaction.editReply).toHaveBeenCalledExactlyOnceWith({
      content: "usage\n--fresh\n--no-send", allowedMentions: { parse: [] },
    }));
    expect(interaction.deferReply).toHaveBeenCalledExactlyOnceWith({ flags: MessageFlags.Ephemeral });
    const outsider = slash("outsider", "stranger");
    first.emit(Events.InteractionCreate, outsider);
    await vi.waitFor(() => expect(outsider.editReply).toHaveBeenCalledExactlyOnceWith({
      content: "이 명령을 사용할 권한이 없습니다.", allowedMentions: { parse: [] },
    }));
    expect(fixture.send).not.toHaveBeenCalled();

    vi.useFakeTimers();
    first.emit("shardDisconnect");
    expect(first.listenerCount(Events.InteractionCreate)).toBe(0);
    await vi.advanceTimersByTimeAsync(3_000);
    vi.useRealTimers();
    expect(fixture.clients).toHaveLength(2);
    const next = fixture.clients[1];
    expect(next.listenerCount(Events.InteractionCreate)).toBe(1);
    expect(fixture.post).not.toHaveBeenCalled();
    next.emit(Events.InteractionCreate, interaction);
    const fresh = slash("fresh");
    next.emit(Events.InteractionCreate, fresh);
    await vi.waitFor(() => expect(fresh.editReply).toHaveBeenCalledTimes(1));
    expect(interaction.deferReply).toHaveBeenCalledTimes(1);

    await run("register-query usage", ctx);
    expect(fixture.post).toHaveBeenCalledExactlyOnceWith(Routes.applicationGuildCommands(fixture.app, fixture.guild), {
      body: { name: "usage", description: expect.any(String), type: 1 },
    });
    await run("stop", ctx);
    expect(next.listenerCount(Events.InteractionCreate)).toBe(0);
  } finally {
    vi.useRealTimers();
    await handlers.get("session_shutdown")?.({ reason: "quit" });
    await rm(root, { recursive: true, force: true });
  }
});

it("wires queries.allowAllUsers so members outside the allow-list are served while bots stay denied", async () => {
  const root = await mkdtemp(join(tmpdir(), "discord-query-open-"));
  const handlers = new Map<string, (event: { reason: string }) => Promise<void>>();
  let run!: (command: string, ctx: unknown) => Promise<void>;
  discordRemote(new Proxy({
    on: (event: string, handler: (event: { reason: string }) => Promise<void>) => handlers.set(event, handler),
    registerCommand: (_: string, spec: { handler: typeof run }) => { run = spec.handler; },
  }, { get: (target, key) => Reflect.get(target, key) ?? (() => {}) }) as unknown as Parameters<typeof discordRemote>[0]);
  const ctx = { cwd: "/untrusted/session", ui: { notify: vi.fn(), setStatus() {} } };
  try {
    await mkdir(join(root, ".pi", "scripts"), { recursive: true });
    await writeFile(join(root, ".pi", "scripts", "notify.sh"), '#!/bin/sh\nprintf "%s\\n" "$@"\n', { mode: 0o700 });
    fixture.load.mockResolvedValue({
      token: "fixture-token", guildId: fixture.guild, allowedUserIds: ["operator"],
      queries: { harnessRoot: root, commandIds: { usage: fixture.command }, allowAllUsers: true },
    });
    fixture.get.mockResolvedValueOnce({ type: 0, guild_id: fixture.guild }).mockResolvedValue([]);
    fixture.send.mockClear(); // shared module mock: counts carry over from the previous test's stop/shutdown
    await run(`start ${fixture.channel}`, ctx);
    const client: EventEmitter = fixture.clients.at(-1)!;
    const stranger = slash("stranger", "stranger");
    client.emit(Events.InteractionCreate, stranger);
    await vi.waitFor(() => expect(stranger.editReply).toHaveBeenCalledExactlyOnceWith({
      content: "usage\n--fresh\n--no-send", allowedMentions: { parse: [] },
    }));
    const bot = slash("bot", "stranger");
    bot.user.bot = true;
    client.emit(Events.InteractionCreate, bot);
    await vi.waitFor(() => expect(bot.editReply).toHaveBeenCalledExactlyOnceWith({
      content: "이 명령을 사용할 권한이 없습니다.", allowedMentions: { parse: [] },
    }));
    expect(fixture.send).not.toHaveBeenCalled();
    await run("stop", ctx);
  } finally {
    await handlers.get("session_shutdown")?.({ reason: "quit" });
    await rm(root, { recursive: true, force: true });
  }
});
