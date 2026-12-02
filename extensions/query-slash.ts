import { spawn } from "node:child_process";
import { isAbsolute, join } from "node:path";
import {
  ApplicationCommandType, Events, MessageFlags, Routes,
  type APIApplicationCommand, type Client, type Interaction, type InteractionEditReplyOptions, type REST,
} from "discord.js";

// 조회 응답은 Discord 본문으로 바로 보이므로 간결 출력(--brief/--detail 없음)을 쓴다.
// 미지정 역할 섬션과 Herdr 패널 식별자는 조회 응답에 싣지 않는다.
const queries = {
  usage: { description: "최신 사용량 조회", steps: [["usage", "--fresh", "--no-send"]] },
  role: { description: "역할 등록 및 추천 조회", steps: [["tier", "--no-send", "--brief"]] },
  agents: { description: "에이전트 현황 조회", steps: [["status", "--no-send", "--brief"]] },
  report: { description: "전체 상황 요약", steps: [["report-brief", "--no-send"]] },
} as const;
type QueryName = keyof typeof queries;
const queryNames = Object.keys(queries) as QueryName[];

// Discord's POST is an upsert, not create-if-absent. Always use fresh snapshots
// and serialize registration with other writers; never bulk overwrite.
export function planMissingGuildQueryCommands(
  existing: readonly { name: string; type: number }[],
): { name: QueryName; type: ApplicationCommandType.ChatInput; description: string }[] {
  return queryNames.filter(name => !existing.some(cmd => cmd.name === name && cmd.type === ApplicationCommandType.ChatInput))
    .map(name => ({ name, type: ApplicationCommandType.ChatInput, description: queries[name].description }));
}

// Caller must hold the registration lock; external command writers must be paused.
export async function registerGuildQueryCommand(
  rest: Pick<REST, "get" | "post">, applicationId: string, guildId: string, name: string,
  isCurrent: () => boolean,
): Promise<string | null> {
  if (!Object.hasOwn(queries, name)) throw new Error("Unknown query command");
  const route = Routes.applicationGuildCommands(applicationId, guildId);
  const global = await rest.get(Routes.applicationCommands(applicationId)) as APIApplicationCommand[];
  const guild = await rest.get(route) as APIApplicationCommand[];
  const missing = planMissingGuildQueryCommands([...global, ...guild]).find(command => command.name === name);
  if (!missing) return null;
  if (!isCurrent()) throw new Error("Discord connection changed");
  const created = await rest.post(route, { body: missing }) as APIApplicationCommand;
  if (created.name !== name || created.type !== missing.type || !/^\d{17,20}$/.test(created.id)) {
    throw new Error("Unexpected Discord command result");
  }
  return created.id;
}

const maxOutputBytes = 512 * 1024;
const duplicateWindowMs = 15 * 60_000;
const noMentions = { parse: [] as [] };
// Discord's per-message body limit.
const maxBodyChars = 2000;

// A query answer that outgrows one message is split on its blank-line blocks (one block per role or
// section) so nothing is dropped; a single oversized block is cut at the limit as a last resort.
export function splitMessageBodies(output: string): string[] {
  const chunks: string[] = [];
  let current = "";
  for (const block of output.split(/\n{2,}/)) {
    for (const part of block.match(new RegExp(`[\\s\\S]{1,${maxBodyChars}}`, "g")) ?? [block]) {
      const candidate = current ? `${current}\n\n${part}` : part;
      if (candidate.length <= maxBodyChars) {
        current = candidate;
        continue;
      }
      if (current) chunks.push(current);
      current = part;
    }
  }
  if (current) chunks.push(current);
  return chunks;
}

type NotifyRunner = (file: string, args: readonly string[], cwd: string, signal: AbortSignal) => Promise<string>;

const runNotify: NotifyRunner = (file, args, cwd, signal) => new Promise((resolve, reject) => {
  signal.throwIfAborted();
  // notify.sh is POSIX; use a process group so timeout also stops its subprocesses.
  const child = spawn(file, args, { cwd, shell: false, detached: true, stdio: ["ignore", "pipe", "ignore"] });
  const chunks: Buffer[] = [];
  let bytes = 0;
  const stop = () => {
    if (child.pid !== undefined) {
      try { process.kill(-child.pid, "SIGKILL"); } catch { /* already exited */ }
    }
    reject(new Error("notify stopped"));
  };
  signal.addEventListener("abort", stop, { once: true });
  child.stdout.on("data", (chunk: Buffer) => {
    bytes += chunk.length;
    if (bytes > maxOutputBytes) stop();
    else chunks.push(chunk);
  });
  child.once("error", reject);
  child.once("close", code => {
    signal.removeEventListener("abort", stop);
    if (code === 0) resolve(Buffer.concat(chunks).toString("utf8"));
    else reject(new Error("notify failed"));
  });
});

type Access = {
  guildId: string;
  channelId: string | null;
  allowedUserIds?: readonly string[];
  // Opt-in only (config queries.allowAllUsers): skip the allow-list above. Every other check still applies.
  allowAllUsers?: boolean;
};

// Config-derived ownership of the guild registrations. Static on purpose: it stays
// checkable while the Discord client is not ready, so a dropped interaction can still
// be answered instead of looking like an outage. Never inferred from the command name.
type Ownership = {
  guildId: string;
  commandIds: Readonly<Partial<Record<QueryName, string>>>;
};

type QueryOptions = {
  // Supplied by the local operator/integration, never by the interaction or session cwd.
  trustedHarnessRoot: string;
  access: () => Access | null;
  ownership: Ownership;
  // Re-reads the latest config for the owner snapshot. Only consulted when the snapshot does not
  // own the command, so registering a command and adding its id to the config takes effect without
  // a reconnect. Must never widen permissions: guild and command id both have to match.
  refreshOwnership?: () => Promise<Ownership | null>;
  timeoutMs?: number;
  run?: NotifyRunner;
};

// Ownership is the registered id in our guild. Never inferred from the command name: a command
// registered elsewhere stays ignored instead of being answered.
function owns(o: Ownership, interaction: { commandName: string; commandGuildId: string | null; commandId: string }): boolean {
  return !!o.guildId && o.guildId === interaction.commandGuildId && o.commandIds[interaction.commandName as QueryName] === interaction.commandId;
}

// Every refusal is a fixed sentence: no user, guild, channel or token values.
// An owned command always answers — an ephemeral acknowledgement inside Discord's 3s window,
// then exactly one private refusal or the query result. Silence is reserved for commands we do not own,
// so an unanswered command always means the handler is not running, never a hidden access check.
function refusalReason(access: Access | null, interaction: {
  guildId: string | null;
  channelId: string | null;
  user: { id: string; bot: boolean };
  options: { data: readonly unknown[] };
}): string | null {
  if (!access) return "Discord 세션이 연결되지 않았습니다.";
  if (access.guildId !== interaction.guildId) return "세션이 연결된 서버에서만 사용할 수 있습니다.";
  if (!access.channelId) return "세션에 연결된 채널이 없습니다.";
  if (access.channelId !== interaction.channelId) return "세션에 연결된 채널에서만 사용할 수 있습니다.";
  if (interaction.user.bot) return "이 명령을 사용할 권한이 없습니다.";
  if (access.allowAllUsers !== true && access.allowedUserIds?.includes(interaction.user.id) !== true) {
    return "이 명령을 사용할 권한이 없습니다.";
  }
  if (interaction.options.data.length !== 0) return "이 명령은 옵션 없이 실행해야 합니다.";
  return null;
}

export function createQuerySlash({ trustedHarnessRoot, access, ownership: initialOwnership, refreshOwnership, timeoutMs = 25_000, run = runNotify }: QueryOptions) {
  if (!isAbsolute(trustedHarnessRoot)) throw new Error("Trusted harness root must be absolute");
  const file = join(trustedHarnessRoot, ".pi", "scripts", "notify.sh");
  const seen = new Map<string, number>();
  type Connection = Pick<Client, "on" | "off">;
  let current: Connection | undefined;
  let generation = 0;
  // Latest known owner snapshot: the config read at connect time, replaced by a fresh read when an
  // interaction arrives that the snapshot does not own. A stale snapshot would silently drop a newly
  // registered command, which looks exactly like an outage.
  let ownership = initialOwnership;

  async function resolveOwnership(interaction: { commandName: string; commandGuildId: string | null; commandId: string }): Promise<boolean> {
    if (owns(ownership, interaction)) return true;
    if (!refreshOwnership) return false;
    let fresh: Ownership | null;
    try {
      fresh = await refreshOwnership();
    } catch {
      return false;
    }
    if (!fresh) return false;
    // Only a snapshot for the guild this handler serves may replace ours; anything else is ignored.
    if (fresh.guildId !== ownership.guildId) return false;
    ownership = fresh;
    return owns(ownership, interaction);
  }

  async function handle(interaction: Interaction, attachedGeneration: number) {
    if (!interaction.isChatInputCommand() || !Object.hasOwn(queries, interaction.commandName)) return;
    const name = interaction.commandName as QueryName;
    const ownsCommand = () => owns(ownership, interaction);
    if (!ownsCommand() && !(await resolveOwnership(interaction))) return;
    if (interaction.deferred || interaction.replied) return;
    const now = Date.now();
    for (const [id, expiry] of seen) {
      if (expiry > now) break;
      seen.delete(id);
    }
    if (seen.has(interaction.id)) return;
    seen.set(interaction.id, now + duplicateWindowMs);

    // Acknowledge inside Discord's 3s window first; the reason or the result follows as one edit.
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    // From here on the interaction is acknowledged: a throw would strand it unanswered, which is
    // indistinguishable from a dead extension. Every path below ends with exactly one private edit.
    try {
      const stillAllowed = () => attachedGeneration === generation && ownsCommand() &&
        refusalReason(access(), interaction) === null;
      const refuse = async (reason: string) => {
        await interaction.editReply({ content: reason, allowedMentions: noMentions });
      };
      const first = refusalReason(access(), interaction);
      if (first) {
        await refuse(first);
        return;
      }

      const controller = new AbortController();
      let timer: ReturnType<typeof setTimeout> | undefined;
      let reply: InteractionEditReplyOptions;
      // Extra private messages sent after the edited reply (/role only).
      let followUps: string[] = [];
      try {
        const deadline = new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            controller.abort();
            reject(new Error("query timeout"));
          }, timeoutMs);
        });
        const collect = async () => {
          const parts: string[] = [];
          for (const args of queries[name].steps) {
            controller.signal.throwIfAborted();
            if (!stillAllowed()) throw new Error("access changed");
            const result = (await run(file, [...args], trustedHarnessRoot, controller.signal)).trim();
            if (!result) throw new Error("empty query output");
            parts.push(result);
          }
          return parts.join("\n\n");
        };
        const output = await Promise.race([deadline, collect()]);
        // /role answers in the body: an attached file hides the role inventory the operator asked for,
        // so it is split on role blocks and sent as private follow-ups instead.
        const bodies = name === "role" ? splitMessageBodies(output) : [];
        followUps = bodies.slice(1);
        reply = name === "role" ? { content: bodies[0] ?? "", allowedMentions: noMentions }
          : output.length <= maxBodyChars ? { content: output, allowedMentions: noMentions } : {
            content: "전체 조회 결과를 첨부했습니다.", allowedMentions: noMentions,
            files: [{ attachment: Buffer.from(output, "utf8"), name: `${name}.txt` }],
          };
      } catch {
        reply = { content: controller.signal.aborted ? "조회 시간이 초과되었습니다." : "조회에 실패했습니다.", allowedMentions: noMentions };
      } finally {
        clearTimeout(timer);
      }
      if (stillAllowed()) {
        await interaction.editReply(reply);
        for (const content of followUps) {
          // Access can change mid-flight: never deliver the rest of a result to a revoked caller.
          if (!stillAllowed()) return;
          await interaction.followUp({ content, allowedMentions: noMentions, flags: MessageFlags.Ephemeral });
        }
        return;
      }
      // Access changed mid-flight: one refusal, never the in-flight output.
      await refuse(refusalReason(access(), interaction) ?? "이 명령을 사용할 수 없습니다.");
    } catch {
      // The acknowledgement already succeeded, so the user is watching a pending reply. Replace it
      // with a fixed sentence; if Discord refuses that too there is nothing left to answer.
      await interaction.editReply({ content: "조회에 실패했습니다.", allowedMentions: noMentions }).catch(() => {});
    }
  }

  function onInteraction(interaction: Interaction) {
    // Never log raw Discord errors (they may contain the interaction webhook URL).
    void handle(interaction, generation).catch(() => {});
  }
  function detach() {
    if (!current) return;
    current.off(Events.InteractionCreate, onInteraction);
    current = undefined;
    generation++;
  }
  return {
    attach(client: Connection) {
      if (current === client) return;
      detach();
      current = client;
      client.on(Events.InteractionCreate, onInteraction);
    },
    detach,
  };
}
