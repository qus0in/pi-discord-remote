import { describe, it, expect } from "vitest";
import { readFile, stat } from "node:fs/promises";
import discordRemote, { API_KEY } from "../index.js";
import { STATE_FILE, writeActiveChannelState } from "../config.js";

function makePi() {
  const handlers: Record<string, (...a: any[]) => any> = {};
  const pi: any = new Proxy(
    { on: (n: string, h: any) => void (handlers[n] = h) },
    { get: (t: any, k: string) => t[k] ?? (() => {}) },
  );
  return { pi, handlers };
}

describe("global API", () => {
  it("registers on load, reports not_connected, unregisters on shutdown", async () => {
    const { pi, handlers } = makePi();
    discordRemote(pi);
    const api = (globalThis as any)[API_KEY];
    expect(api).toBeTruthy();
    expect(api.activeChannelId()).toBeNull();
    expect(await api.send({ content: "hi" })).toEqual({ ok: false, error: "not_connected" });
    await handlers.session_shutdown({ reason: "quit" });
    expect((globalThis as any)[API_KEY]).toBeUndefined();
  });

  it("a reloaded instance re-registers and old shutdown does not remove it", async () => {
    const a = makePi();
    discordRemote(a.pi);
    const b = makePi();
    discordRemote(b.pi);
    await a.handlers.session_shutdown({ reason: "reload" });
    expect((globalThis as any)[API_KEY]).toBeTruthy();
    await b.handlers.session_shutdown({ reason: "quit" });
    expect((globalThis as any)[API_KEY]).toBeUndefined();
  });
});

describe("state.json", () => {
  it("stores channel id with mode 600 and no token", async () => {
    process.env.DISCORD_TOKEN = "SECRET_TOKEN_VALUE";
    await writeActiveChannelState("12345678901234567");
    const raw = await readFile(STATE_FILE, "utf-8");
    const parsed = JSON.parse(raw);
    expect(parsed.activeChannelId).toBe("12345678901234567");
    expect(typeof parsed.updatedAt).toBe("string");
    expect(raw).not.toContain("SECRET_TOKEN_VALUE");
    expect(raw.toLowerCase()).not.toContain("token");
    expect((await stat(STATE_FILE)).mode & 0o777).toBe(0o600);
    await writeActiveChannelState(null);
    expect(JSON.parse(await readFile(STATE_FILE, "utf-8")).activeChannelId).toBeNull();
    delete process.env.DISCORD_TOKEN;
  });
});

describe("reload shutdown", () => {
  it("does not overwrite state.json with null", async () => {
    await writeActiveChannelState("12345678901234567");
    const { pi, handlers } = makePi();
    discordRemote(pi);
    await handlers.session_shutdown({ reason: "reload" });
    expect(JSON.parse(await readFile(STATE_FILE, "utf-8")).activeChannelId).toBe("12345678901234567");
    await handlers.session_shutdown({ reason: "quit" });
  });
});
