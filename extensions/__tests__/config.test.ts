import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtemp, readFile, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

let tempDir: string;
beforeEach(async () => {
  tempDir = await mkdtemp(join(tmpdir(), "pi-discord-remote-test-"));
  vi.stubEnv("PI_DISCORD_REMOTE_CONFIG_DIR", tempDir);
  vi.resetModules();
});
afterEach(async () => {
  vi.unstubAllEnvs();
  vi.resetModules();
  await rm(tempDir, { recursive: true, force: true });
});

// ─── defaultConfigTemplate ────────────────────────────────────────────────────

describe("defaultConfigTemplate", () => {
  it("returns valid JSON", async () => {
    const { defaultConfigTemplate } = await import("../config.js");
    const tpl = defaultConfigTemplate();
    const parsed = JSON.parse(tpl);
    expect(parsed).toBeDefined();
  });

  it("has the expected keys", async () => {
    const { defaultConfigTemplate } = await import("../config.js");
    const parsed = JSON.parse(defaultConfigTemplate());
    expect(parsed).toHaveProperty("token");
    expect(parsed).toHaveProperty("guildId");
    expect(parsed).toHaveProperty("categoryId");
    expect(parsed).toHaveProperty("allowedUserIds");
    expect(parsed).toHaveProperty("reactions");
    expect(parsed).toHaveProperty("toolResponses");
  });

  it("has sensible defaults", async () => {
    const { defaultConfigTemplate } = await import("../config.js");
    const parsed = JSON.parse(defaultConfigTemplate());
    expect(parsed.token).toBe("");
    expect(parsed.guildId).toBe("");
    expect(parsed.reactions).toBe(true);
    expect(parsed.toolResponses).toBe(false);
    expect(parsed.allowedUserIds).toEqual([]);
  });

  it("ends with a newline", async () => {
    const { defaultConfigTemplate } = await import("../config.js");
    expect(defaultConfigTemplate()).toMatch(/\n$/);
  });
});

// ─── saveConfig / loadConfig ──────────────────────────────────────────────────

describe("saveConfig + loadConfig", () => {
  it("refuses the real config directory in tests", async () => {
    vi.stubEnv("PI_DISCORD_REMOTE_CONFIG_DIR", "");
    await expect(import("../config.js")).rejects.toThrow("require an isolated");
  });

  it("saveConfig writes valid JSON", async () => {
    const { saveConfig, CONFIG_FILE } = await import("../config.js");

    const cfg = {
      token: "test-token-123",
      guildId: "guild-456",
      categoryId: "cat-789",
      allowedUserIds: ["user1", "user2"],
      reactions: false,
      toolResponses: true,
    };

    await saveConfig(cfg);

    const raw = await readFile(CONFIG_FILE, "utf-8");
    const parsed = JSON.parse(raw);
    expect(parsed.token).toBe("test-token-123");
    expect(parsed.guildId).toBe("guild-456");
    expect(parsed.categoryId).toBe("cat-789");
    expect(parsed.allowedUserIds).toEqual(["user1", "user2"]);
    expect(parsed.reactions).toBe(false);
    expect(parsed.toolResponses).toBe(true);

    // Clean up
    await rm(CONFIG_FILE, { force: true }).catch(() => {});
  });

  it("loadConfig returns null when no config file and no env vars", async () => {
    const { loadConfig, CONFIG_FILE } = await import("../config.js");

    const origToken = process.env.DISCORD_TOKEN;
    const origGuild = process.env.DISCORD_GUILD_ID;
    delete process.env.DISCORD_TOKEN;
    delete process.env.DISCORD_GUILD_ID;

    // Backup existing config if present
    let backup: string | null = null;
    try {
      await rename(CONFIG_FILE, CONFIG_FILE + ".bak-test");
      backup = CONFIG_FILE + ".bak-test";
    } catch {
      // didn't exist
    }

    try {
      const result = await loadConfig();
      expect(result).toBeNull();
    } finally {
      if (backup) await rename(backup, CONFIG_FILE).catch(() => {});
      if (origToken !== undefined) process.env.DISCORD_TOKEN = origToken;
      if (origGuild !== undefined) process.env.DISCORD_GUILD_ID = origGuild;
    }
  });

  it("loadConfig falls back to env vars when no file exists", async () => {
    const { loadConfig, CONFIG_FILE } = await import("../config.js");

    const origToken = process.env.DISCORD_TOKEN;
    const origGuild = process.env.DISCORD_GUILD_ID;
    const origCategory = process.env.DISCORD_CATEGORY_ID;

    process.env.DISCORD_TOKEN = "env-token";
    process.env.DISCORD_GUILD_ID = "env-guild";
    process.env.DISCORD_CATEGORY_ID = "env-category";

    // Backup existing config if present
    let backup: string | null = null;
    try {
      await rename(CONFIG_FILE, CONFIG_FILE + ".bak-test2");
      backup = CONFIG_FILE + ".bak-test2";
    } catch {
      // didn't exist
    }

    try {
      const result = await loadConfig();
      expect(result).not.toBeNull();
      expect(result!.token).toBe("env-token");
      expect(result!.guildId).toBe("env-guild");
      expect(result!.categoryId).toBe("env-category");
      expect(result!.reactions).toBe(true);
      expect(result!.toolResponses).toBe(false);
    } finally {
      if (backup) await rename(backup, CONFIG_FILE).catch(() => {});
      if (origToken !== undefined) process.env.DISCORD_TOKEN = origToken;
      else delete process.env.DISCORD_TOKEN;
      if (origGuild !== undefined) process.env.DISCORD_GUILD_ID = origGuild;
      else delete process.env.DISCORD_GUILD_ID;
      if (origCategory !== undefined) process.env.DISCORD_CATEGORY_ID = origCategory;
      else delete process.env.DISCORD_CATEGORY_ID;
    }
  });

  it("DISCORD_TOKEN env var overrides file token", async () => {
    const { loadConfig, saveConfig, CONFIG_FILE } = await import("../config.js");

    const origToken = process.env.DISCORD_TOKEN;
    process.env.DISCORD_TOKEN = "override-token";

    try {
      await saveConfig({
        token: "file-token",
        guildId: "some-guild",
      });

      const result = await loadConfig();
      expect(result).not.toBeNull();
      expect(result!.token).toBe("override-token");
      expect(result!.guildId).toBe("some-guild");

      await rm(CONFIG_FILE, { force: true }).catch(() => {});
    } finally {
      if (origToken !== undefined) process.env.DISCORD_TOKEN = origToken;
      else delete process.env.DISCORD_TOKEN;
    }
  });

  it("loadConfig reads a previously saved config", async () => {
    const { loadConfig, saveConfig, CONFIG_FILE } = await import("../config.js");

    const origToken = process.env.DISCORD_TOKEN;
    delete process.env.DISCORD_TOKEN;

    try {
      await saveConfig({
        token: "round-trip-token",
        guildId: "round-trip-guild",
        allowedUserIds: ["a", "b"],
        reactions: false,
        toolResponses: true,
      });

      const result = await loadConfig();
      expect(result).not.toBeNull();
      expect(result!.token).toBe("round-trip-token");
      expect(result!.guildId).toBe("round-trip-guild");
      expect(result!.allowedUserIds).toEqual(["a", "b"]);
      expect(result!.reactions).toBe(false);
      expect(result!.toolResponses).toBe(true);

      await rm(CONFIG_FILE, { force: true }).catch(() => {});
    } finally {
      if (origToken !== undefined) process.env.DISCORD_TOKEN = origToken;
    }
  });
});

describe("config permissions", () => {
  it("saveConfig writes mode 600 and loadConfig tightens wider modes", async () => {
    const { saveConfig, loadConfig, CONFIG_FILE } = await import("../config.js");
    const { stat, chmod } = await import("node:fs/promises");
    await saveConfig({ token: "t", guildId: "g" });
    expect((await stat(CONFIG_FILE)).mode & 0o777).toBe(0o600);
    await chmod(CONFIG_FILE, 0o644);
    await loadConfig();
    expect((await stat(CONFIG_FILE)).mode & 0o777).toBe(0o600);
  });
});
