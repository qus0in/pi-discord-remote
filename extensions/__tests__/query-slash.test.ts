import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ApplicationCommandType, Events, MessageFlags, Routes, type Client } from "discord.js";
import { describe, expect, it, vi } from "vitest";
import { createQuerySlash, planMissingGuildQueryCommands, registerGuildQueryCommand, splitMessageBodies } from "../query-slash.js";

const root = "/synthetic/harness";
const ownership = { guildId: "guild", commandIds: { usage: "usage-id", role: "role-id", agents: "agents-id", report: "report-id" } };
const access = { guildId: "guild", channelId: "active", allowedUserIds: ["operator"] };
const runner = () => vi.fn(async (_file: string, args: readonly string[], _cwd: string, _signal: AbortSignal) => args[0] ?? "");
function interaction(commandName: keyof typeof ownership.commandIds = "usage", overrides: Record<string, unknown> = {}) {
  return {
    id: "interaction", guildId: "guild", channelId: "active", user: { id: "operator", bot: false },
    commandName, commandGuildId: "guild", commandId: ownership.commandIds[commandName], options: { data: [] }, isChatInputCommand: () => true,
    deferReply: vi.fn(async () => {}), editReply: vi.fn(async (_reply: unknown) => {}),
    followUp: vi.fn(async (_reply: unknown) => {}), ...overrides,
  };
}
function setup(options: Partial<Parameters<typeof createQuerySlash>[0]> = {}) {
  const run = runner();
  const controller = createQuerySlash({ trustedHarnessRoot: root, access: () => access, ownership, run, ...options });
  const client = new EventEmitter();
  controller.attach(client as Client);
  return { run, controller, client, emit: (i: ReturnType<typeof interaction>) => client.emit(Events.InteractionCreate, i) };
}
const result = (i: ReturnType<typeof interaction>, content: string) =>
  vi.waitFor(() => expect(i.editReply).toHaveBeenCalledExactlyOnceWith({ content, allowedMentions: { parse: [] } }));

describe("Discord query slash", () => {
  it.each([
    ["usage", [["usage", "--fresh", "--no-send"]], "usage"],
    ["role", [["tier", "--no-send", "--brief"]], "tier"],
    ["agents", [["status", "--no-send", "--brief"]], "status"],
    ["report", [["report-brief", "--no-send"]], "report-brief"],
  ] as const)("runs only fixed %s arguments after ephemeral acknowledgement", async (name, args, output) => {
    const { emit, run } = setup();
    const i = interaction(name);
    emit(i);
    await result(i, output);
    expect(i.deferReply).toHaveBeenCalledExactlyOnceWith({ flags: MessageFlags.Ephemeral });
    expect(i.deferReply).toHaveBeenCalledBefore(run);
    expect(run.mock.calls.map(([file, argv, cwd]) => [file, argv, cwd])).toEqual(
      args.map(argv => [`${root}/.pi/scripts/notify.sh`, argv, root]),
    );
  });

  it.each([
    { user: { id: "other", bot: false } },
    { user: { id: "operator", bot: true } },
  ])("denies unauthorized or malformed interactions: %j", async overrides => {
    const { emit, run } = setup();
    const i = interaction("usage", overrides);
    emit(i);
    await result(i, "이 명령을 사용할 권한이 없습니다.");
    expect(i.deferReply).toHaveBeenCalledExactlyOnceWith({ flags: MessageFlags.Ephemeral });
    expect(run).not.toHaveBeenCalled();
  });

  // A denial reason is the difference between an outage and a misconfiguration:
  // every owned command answered once, ephemerally, inside Discord's 3s acknowledgement window.
  it.each([
    ["채널 불일치", () => ({ ...access, channelId: "other" }), {}, "세션에 연결된 채널에서만 사용할 수 있습니다."],
    ["채널 미연결", () => ({ ...access, channelId: null }), {}, "세션에 연결된 채널이 없습니다."],
    ["서버 불일치", () => ({ ...access, guildId: "other" }), {}, "세션이 연결된 서버에서만 사용할 수 있습니다."],
    ["세션 미연결", () => null, {}, "Discord 세션이 연결되지 않았습니다."],
    ["옵션 포함", () => access, { options: { data: [{ name: "args", value: "fixture" }] } }, "이 명령은 옵션 없이 실행해야 합니다."],
  ])("answers one private reason instead of staying silent: %s", async (_label, accessFn, overrides, content) => {
    const { emit, run } = setup({ access: accessFn as () => typeof access });
    const i = interaction("usage", overrides);
    emit(i);
    await result(i, content);
    expect(i.deferReply).toHaveBeenCalledExactlyOnceWith({ flags: MessageFlags.Ephemeral });
    expect(run).not.toHaveBeenCalled();
  });

  it("keeps every refusal free of ids, tokens and usernames", async () => {
    const reasons: string[] = [];
    for (const accessFn of [() => null, () => ({ ...access, channelId: null }), () => ({ ...access, channelId: "other" }),
      () => ({ ...access, guildId: "other" }), () => ({ ...access, allowedUserIds: ["someone-else"] })]) {
      const { emit } = setup({ access: accessFn as () => typeof access });
      const i = interaction("usage");
      emit(i);
      await vi.waitFor(() => expect(i.editReply).toHaveBeenCalledTimes(1));
      const reply = i.editReply.mock.calls[0]?.[0] as { content: string };
      reasons.push(reply.content);
    }
    for (const reason of reasons) expect(reason).not.toMatch(/[0-9]$|[0-9]{2}|token|usage-id|guild|active/);
  });

  it("still ignores unowned commands even while the client is not ready", async () => {
    const { emit, run } = setup({ access: () => null });
    const refreshOwnership = vi.fn(async () => ownership);
    const { emit: emitWithRefresh } = setup({ access: () => null, refreshOwnership });
    const foreignId = interaction("usage", { commandId: "foreign-id" });
    const foreignGuild = interaction("usage", { commandGuildId: "other" });
    const foreignName = interaction("usage", { commandName: "deploy" });
    const dm = interaction("usage", { commandGuildId: null, guildId: null });
    emit(foreignId);
    emit(foreignGuild);
    emit(foreignName);
    emit(dm);
    const refreshedForeign = interaction("usage", { commandId: "foreign-id" });
    emitWithRefresh(refreshedForeign);
    await new Promise(resolve => setImmediate(resolve));
    for (const i of [foreignId, foreignGuild, foreignName, dm, refreshedForeign]) {
      expect(i.deferReply).not.toHaveBeenCalled();
      expect(i.editReply).not.toHaveBeenCalled();
    }
    // A re-read only happens for a known query name that the snapshot does not own.
    expect(refreshOwnership).toHaveBeenCalledTimes(1);
    expect(run).not.toHaveBeenCalled();
  });

  // Registering a command while the bot runs only changes the config file; the snapshot must not
  // swallow the interaction (that looked exactly like an outage: /report stayed silent).
  it("answers a command added to the config after the snapshot was taken", async () => {
    const staleOwnership = { guildId: "guild", commandIds: { usage: "usage-id", role: "role-id", agents: "agents-id" } };
    const refreshOwnership = vi.fn(async () => ownership);
    const { emit, run } = setup({ ownership: staleOwnership, refreshOwnership });
    const i = interaction("report");
    emit(i);
    await result(i, "report-brief");
    expect(refreshOwnership).toHaveBeenCalledTimes(1);
    expect(i.deferReply).toHaveBeenCalledExactlyOnceWith({ flags: MessageFlags.Ephemeral });
    expect(run).toHaveBeenCalledTimes(1);

    // The refreshed snapshot is kept: a second interaction needs no further config read.
    const again = interaction("report", { id: "again" });
    emit(again);
    await result(again, "report-brief");
    expect(refreshOwnership).toHaveBeenCalledTimes(1);
  });

  it("ignores a re-read snapshot from another guild or an unreadable config", async () => {
    const staleOwnership = { guildId: "guild", commandIds: { usage: "usage-id" } };
    const elsewhere = interaction("report");
    const unreadable = interaction("report", { id: "unreadable" });
    const { emit } = setup({ ownership: staleOwnership, refreshOwnership: vi.fn(async () => ({ guildId: "other", commandIds: ownership.commandIds })) });
    emit(elsewhere);
    await new Promise(resolve => setImmediate(resolve));
    expect(elsewhere.deferReply).not.toHaveBeenCalled();
    const failing = setup({ ownership: staleOwnership, refreshOwnership: vi.fn(async () => { throw new Error("private path"); }) });
    failing.emit(unreadable);
    await new Promise(resolve => setImmediate(resolve));
    expect(unreadable.deferReply).not.toHaveBeenCalled();
    expect(unreadable.editReply).not.toHaveBeenCalled();
  });

  it("answers one private failure instead of staying silent when the handler throws", async () => {
    // A throwing access check rejects handle() after the acknowledgement: without the guard the
    // interaction stays unanswered, which is indistinguishable from a dead extension.
    const { emit } = setup({ access: () => { throw new Error("private stderr"); } });
    const i = interaction("report");
    emit(i);
    await result(i, "조회에 실패했습니다.");
    expect(i.deferReply).toHaveBeenCalledExactlyOnceWith({ flags: MessageFlags.Ephemeral });
  });

  it("fails closed without an allow-list and ignores commands owned elsewhere", async () => {
    const { emit, run } = setup({ access: () => ({ ...access, allowedUserIds: undefined }) });
    const unrelated = interaction("usage", { commandGuildId: null });
    const denied = interaction();
    emit(unrelated);
    emit(denied);
    await result(denied, "이 명령을 사용할 권한이 없습니다.");
    expect(unrelated.deferReply).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
  });

  const openAccess = { ...access, allowedUserIds: undefined, allowAllUsers: true };
  const stranger = { user: { id: "stranger", bot: false } };

  it("serves any member only under the allowAllUsers opt-in, even without an allow-list", async () => {
    const { emit, run } = setup({ access: () => openAccess });
    const i = interaction("usage", stranger);
    emit(i);
    await result(i, "usage");
    expect(run).toHaveBeenCalledTimes(1);
  });

  it.each([
    { channelId: "other" }, { user: { id: "stranger", bot: true } },
    { options: { data: [{ name: "args", value: "fixture" }] } },
  ])("keeps guild, channel, bot and option checks under the allowAllUsers opt-in: %j", async overrides => {
    const { emit, run } = setup({ access: () => openAccess });
    const i = interaction("usage", { ...stranger, ...overrides });
    emit(i);
    await vi.waitFor(() => expect(i.editReply).toHaveBeenCalledTimes(1));
    expect(run).not.toHaveBeenCalled();
  });

  it("still ignores commands owned elsewhere under the allowAllUsers opt-in", async () => {
    const { emit, run } = setup({ access: () => openAccess });
    const foreign = interaction("usage", { ...stranger, commandId: "foreign-id" });
    const elsewhere = interaction("usage", { ...stranger, commandGuildId: "other" });
    emit(foreign);
    emit(elsewhere);
    await new Promise(resolve => setImmediate(resolve));
    expect(foreign.deferReply).not.toHaveBeenCalled();
    expect(elsewhere.deferReply).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
  });

  it.each([undefined, false])("stays fail-closed without an allow-list when allowAllUsers is %s", async allowAllUsers => {
    const { emit, run } = setup({ access: () => ({ ...access, allowedUserIds: undefined, allowAllUsers }) });
    const i = interaction();
    emit(i);
    await result(i, "이 명령을 사용할 권한이 없습니다.");
    expect(run).not.toHaveBeenCalled();
  });

  it("deduplicates delivery before acknowledgement and across reconnect", async () => {
    const { client, controller, emit, run } = setup();
    controller.attach(client as Client);
    const i = interaction();
    emit(i);
    emit(i);
    await result(i, "usage");
    const next = new EventEmitter();
    controller.attach(next as Client);
    expect(client.listenerCount(Events.InteractionCreate)).toBe(0);
    next.emit(Events.InteractionCreate, i);
    const fresh = interaction("agents", { id: "fresh" });
    next.emit(Events.InteractionCreate, fresh);
    await result(fresh, "status");
    expect(i.deferReply).toHaveBeenCalledTimes(1);
    expect(run).toHaveBeenCalledTimes(2);
    controller.detach();
    expect(next.listenerCount(Events.InteractionCreate)).toBe(0);
  });

  it("does not reveal an in-flight result after channel or client changes", async () => {
    let channelId = "active";
    let finish!: (value: string) => void;
    const run = runner().mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    const { emit } = setup({ run, access: () => ({ ...access, channelId }) });
    const i = interaction();
    emit(i);
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1));
    channelId = "switched";
    finish("private output");
    await result(i, "세션에 연결된 채널에서만 사용할 수 있습니다.");
  });

  it("never queries after Discord rejects the acknowledgement", async () => {
    const { emit, run } = setup();
    const i = interaction();
    i.deferReply.mockRejectedValueOnce(new Error("Missing Permissions"));
    emit(i);
    await new Promise(resolve => setImmediate(resolve));
    expect(run).not.toHaveBeenCalled();
    expect(i.editReply).not.toHaveBeenCalled();
  });

  it("hides internal failures and sends no partial /role result", async () => {
    const run = runner().mockRejectedValueOnce(new Error("private stderr"));
    const { emit } = setup({ run });
    const i = interaction("role");
    emit(i);
    await result(i, "조회에 실패했습니다.");
  });

  it("times out the whole query and never starts another step after a late result", async () => {
    let finish!: (value: string) => void;
    const run = runner().mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    const { emit } = setup({ run, timeoutMs: 20 });
    const i = interaction("role");
    emit(i);
    await result(i, "조회 시간이 초과되었습니다.");
    expect(run.mock.calls[0]?.[3].aborted).toBe(true);
    finish("late");
    await new Promise(resolve => setImmediate(resolve));
    expect(run).toHaveBeenCalledTimes(1);
    expect(i.editReply).toHaveBeenCalledTimes(1);
  });

  // The operator asked for the role inventory itself, not an attachment: long /role output is split
  // on its role blocks into private follow-ups so nothing is hidden behind a file.
  it("answers a long /role inventory in the body, split on role blocks and never attached", async () => {
    const blocks = Array.from({ length: 12 }, (_unused, index) => `## 역할 ${index}\n${"가".repeat(180)}`);
    const text = blocks.join("\n\n");
    expect(text.length).toBeGreaterThan(2000);
    const { emit } = setup({ run: runner().mockResolvedValue(text) });
    const i = interaction("role");
    emit(i);
    await vi.waitFor(() => expect(i.editReply).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(i.editReply.mock.calls.length + i.followUp.mock.calls.length).toBeGreaterThanOrEqual(2));
    const bodies = [
      (i.editReply.mock.calls[0]?.[0] as { content: string; files?: unknown }).content,
      ...i.followUp.mock.calls.map(([reply]) => (reply as { content: string }).content),
    ];
    // No content is dropped and no message exceeds Discord's body limit.
    expect(bodies.join("\n\n")).toBe(text);
    for (const body of bodies) expect(body.length).toBeLessThanOrEqual(2000);
    expect(i.editReply.mock.calls[0]?.[0]).toEqual({ content: bodies[0], allowedMentions: { parse: [] } });
    expect(i.followUp.mock.calls.map(([reply]) => reply)).toEqual(bodies.slice(1).map(content => ({
      content, allowedMentions: { parse: [] }, flags: MessageFlags.Ephemeral,
    })));
  });

  it("keeps short /role output and every other query reply shape unchanged", async () => {
    const { emit } = setup({ run: runner().mockResolvedValue("tier") });
    const i = interaction("role");
    emit(i);
    await result(i, "tier");
    expect(i.followUp).not.toHaveBeenCalled();
    expect(splitMessageBodies("tier")).toEqual(["tier"]);
  });

  it("attaches long output in the original reply without writing a file", async () => {
    const text = "가".repeat(2001);
    const { emit } = setup({ run: runner().mockResolvedValue(text) });
    const i = interaction("agents");
    emit(i);
    await vi.waitFor(() => expect(i.editReply).toHaveBeenCalledExactlyOnceWith({
      content: "전체 조회 결과를 첨부했습니다.", allowedMentions: { parse: [] },
      files: [{ attachment: Buffer.from(text), name: "agents.txt" }],
    }));
  });

  it("invokes only a synthetic executable via the real runner with fixed argv and ignored stderr", async () => {
    const dir = await mkdtemp(join(tmpdir(), "query slash "));
    try {
      const scripts = join(dir, ".pi", "scripts");
      await mkdir(scripts, { recursive: true });
      await writeFile(join(scripts, "notify.sh"), '#!/bin/sh\nprintf "%s\\n" "$PWD" "$@"\necho private >&2\n', { mode: 0o700 });
      const { emit } = setup({ trustedHarnessRoot: dir, run: undefined });
      const i = interaction();
      emit(i);
      await result(i, `${await realpath(dir)}\nusage\n--fresh\n--no-send`);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it.each(["usage", "role", "agents"])("POSTs just one missing guild command: %s", async name => {
    const resultId = "12345678901234567";
    const rest = { get: vi.fn().mockResolvedValue([]), post: vi.fn().mockResolvedValue({
      id: resultId, name, type: ApplicationCommandType.ChatInput,
    }) };
    const route = Routes.applicationGuildCommands("app", "guild");
    await expect(registerGuildQueryCommand(rest, "app", "guild", name, () => true)).resolves.toBe(resultId);
    expect(rest.get.mock.calls).toEqual([[Routes.applicationCommands("app")], [route]]);
    expect(rest.post).toHaveBeenCalledExactlyOnceWith(route, { body: {
      name, type: ApplicationCommandType.ChatInput, description: expect.any(String),
    } });
  });

  it.each([0, 1])("leaves existing commands untouched (scope %d)", async scope => {
    const get = vi.fn().mockResolvedValue([]);
    get.mockResolvedValueOnce(scope === 0 ? [{ name: "usage", type: ApplicationCommandType.ChatInput }] : []);
    get.mockResolvedValueOnce(scope === 1 ? [{ name: "usage", type: ApplicationCommandType.ChatInput }] : []);
    const post = vi.fn();
    await expect(registerGuildQueryCommand({ get, post }, "app", "guild", "usage", () => true)).resolves.toBeNull();
    expect(post).not.toHaveBeenCalled();
  });

  it("does not POST after connection changes or an invalid name", async () => {
    const rest = { get: vi.fn().mockResolvedValue([]), post: vi.fn() };
    await expect(registerGuildQueryCommand(rest, "app", "guild", "agents", () => false)).rejects.toThrow();
    await expect(registerGuildQueryCommand(rest, "app", "guild", "constructor", () => true)).rejects.toThrow();
    expect(rest.get).toHaveBeenCalledTimes(2);
    expect(rest.post).not.toHaveBeenCalled();
  });

  it("plans only missing guild chat input names without overwriting existing commands", () => {
    const existing = Object.freeze([
      Object.freeze({ name: "usage", type: ApplicationCommandType.ChatInput, description: "unrelated" }),
      Object.freeze({ name: "role", type: ApplicationCommandType.User }),
      Object.freeze({ name: "other", type: ApplicationCommandType.ChatInput }),
    ]);
    const plan = planMissingGuildQueryCommands(existing);
    expect(plan).toEqual([
      { name: "role", type: ApplicationCommandType.ChatInput, description: "역할 등록 및 추천 조회" },
      { name: "agents", type: ApplicationCommandType.ChatInput, description: "에이전트 현황 조회" },
      { name: "report", type: ApplicationCommandType.ChatInput, description: "전체 상황 요약" },
    ]);
    expect(planMissingGuildQueryCommands([...existing,
      { name: "role", type: ApplicationCommandType.ChatInput },
      { name: "agents", type: ApplicationCommandType.ChatInput },
      { name: "report", type: ApplicationCommandType.ChatInput },
    ])).toEqual([]);
  });
});
