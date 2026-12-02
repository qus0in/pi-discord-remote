/**
 * Config management for pi-discord-remote.
 * Config is persisted to ~/.pi/agent/pi-discord-remote/config.json.
 */

import { readFile, writeFile, mkdir, chmod, rename, stat } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { join, resolve } from "node:path";
import { homedir } from "node:os";

const defaultConfigDir = join(homedir(), ".pi", "agent", "pi-discord-remote");
const override = process.env.PI_DISCORD_REMOTE_CONFIG_DIR;
export const CONFIG_DIR = override ? resolve(override) : defaultConfigDir;
if (process.env.VITEST && (!override || CONFIG_DIR === defaultConfigDir)) {
  throw new Error("Discord config tests require an isolated PI_DISCORD_REMOTE_CONFIG_DIR");
}
export const CONFIG_FILE = join(CONFIG_DIR, "config.json");
export const STATE_FILE = join(CONFIG_DIR, "state.json");

export interface Config {
  token: string;
  /** Discord guild (server) ID — required for auto-channel creation */
  guildId: string;
  /** Optional category ID to put new channels under */
  categoryId?: string;
  /** Fallback channel ID when not creating a new channel (legacy) */
  channelId?: string;
  /** Optional allow-list of Discord user IDs. Empty = allow everyone. */
  allowedUserIds?: string[];
  /** Opt-in read-only Discord slash queries. IDs must belong to this bot and guild. */
  queries?: {
    harnessRoot: string;
    commandIds: Partial<Record<"usage" | "role" | "agents", string>>;
    /** Opt-in: the three read-only queries ignore `allowedUserIds` (guild, active channel, non-bot and command-ID checks still apply). Default false. */
    allowAllUsers?: boolean;
  };
  /** React with emoji while processing (default: true) */
  reactions?: boolean;
  /** Also send tool responses (output/results) after each tool call (default: false) */
  toolResponses?: boolean;
}

export async function loadConfig(): Promise<Config | null> {
  try {
    const cfg = JSON.parse(await readFile(CONFIG_FILE, "utf-8")) as Config;
    // Tighten overly permissive permissions (anything beyond owner read/write)
    try {
      const mode = (await stat(CONFIG_FILE)).mode & 0o777;
      if (mode & 0o177) await chmod(CONFIG_FILE, 0o600);
    } catch {
      // best effort
    }
    // Allow DISCORD_TOKEN env var to override the config token
    if (process.env.DISCORD_TOKEN) {
      cfg.token = process.env.DISCORD_TOKEN;
    }
    return cfg;
  } catch {
    // Fall back to env var only (useful for CI / headless setups)
    if (process.env.DISCORD_TOKEN && process.env.DISCORD_GUILD_ID) {
      return {
        token: process.env.DISCORD_TOKEN,
        guildId: process.env.DISCORD_GUILD_ID,
        categoryId: process.env.DISCORD_CATEGORY_ID,
        reactions: true,
        toolResponses: false,
      };
    }
    return null;
  }
}

export async function saveConfig(cfg: Config): Promise<void> {
  await mkdir(CONFIG_DIR, { recursive: true });
  const tmp = `${CONFIG_FILE}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  await writeFile(tmp, JSON.stringify(cfg, null, 2) + "\n", { mode: 0o600 });
  await chmod(tmp, 0o600);
  await rename(tmp, CONFIG_FILE);
}

/** Default config template shown in the editor when no config exists. */
export function defaultConfigTemplate(): string {
  return (
    JSON.stringify(
      {
        token: "",
        guildId: "",
        categoryId: "",
        allowedUserIds: [],
        reactions: true,
        // Set to true to also post tool outputs/results after each tool call
        toolResponses: false,
      },
      null,
      2,
    ) + "\n"
  );
}

/**
 * Persist the active channel for other extensions/CLIs. Never contains secrets.
 * Written atomically with file mode 600.
 */
export async function writeActiveChannelState(activeChannelId: string | null): Promise<void> {
  await mkdir(CONFIG_DIR, { recursive: true });
  const tmp = `${STATE_FILE}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  const body = JSON.stringify({ activeChannelId, updatedAt: new Date().toISOString() }, null, 2) + "\n";
  await writeFile(tmp, body, { mode: 0o600 });
  await chmod(tmp, 0o600);
  await rename(tmp, STATE_FILE);
}
