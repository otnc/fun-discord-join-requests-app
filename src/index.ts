import 'dotenv/config';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { Client } from 'discord.js-selfbot-youtsuho-v13';
import {
  ClientIdentity,
  DiscordAPIError,
  DiscordErrorCode,
  FormFieldType,
  JoinRequestsClient,
  JoinRequestStatus,
  type ClientProperties,
  type FormResponse,
  type GatewayJoinRequestPayload,
  type JoinRequest,
} from 'discord-join-requests';

// ---- Env ----
const TOKEN = process.env.TOKEN;
const GUILD_ID = process.env.GUILD_ID;
const CHANNEL_ID = process.env.CHANNEL_ID;

const splitCsv = (v: string | undefined): string[] =>
  (v ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

const MODERATOR_MEMBERS = splitCsv(process.env.MODERATOR_MEMBERS);
const MODERATOR_ROLES = splitCsv(process.env.MODERATOR_ROLES);

if (!TOKEN || !GUILD_ID || !CHANNEL_ID) {
  console.error(
    'Missing required environment variables: TOKEN, GUILD_ID, CHANNEL_ID.',
  );
  process.exit(1);
}

// ---- Storage ----
// Built file lives in app/dist/, source in app/src/ — both resolve requests/ at app/requests/.
const REQUESTS_DIR = path.resolve(import.meta.dirname, '..', 'requests');

interface StoredApplicant {
  id: string;
  username: string;
  global_name: string | null;
  discriminator?: string;
  avatar?: string | null;
}

interface StoredRequest {
  /**
   * Kept in the GUILD_JOIN_REQUEST_CREATE payload shape so files written by
   * discord-join-requests 0.0.x stay readable.
   */
  raw: GatewayJoinRequestPayload;
  /** Applicant user info fetched via discord.js-selfbot */
  applicant?: StoredApplicant;
  /** Message ID of the notification posted to CHANNEL_ID */
  notificationMessageId?: string;
  /** Outcome once a moderator replies y/n */
  outcome?: 'APPROVED' | 'REJECTED';
  outcomeAt?: string;
  outcomeBy?: string;
  rejectionReason?: string;
}

async function ensureDir(): Promise<void> {
  await fs.mkdir(REQUESTS_DIR, { recursive: true });
}

async function saveRequest(id: string, data: StoredRequest): Promise<void> {
  await fs.writeFile(
    path.join(REQUESTS_DIR, `${id}.json`),
    JSON.stringify(data, null, 2),
    'utf8',
  );
}

async function loadRequest(id: string): Promise<StoredRequest | null> {
  try {
    const txt = await fs.readFile(
      path.join(REQUESTS_DIR, `${id}.json`),
      'utf8',
    );
    return JSON.parse(txt) as StoredRequest;
  } catch {
    return null;
  }
}

async function loadMessageMap(): Promise<Map<string, string>> {
  const map = new Map<string, string>();
  const files = await fs.readdir(REQUESTS_DIR).catch(() => [] as string[]);
  for (const name of files) {
    if (!name.endsWith('.json')) continue;
    const id = name.slice(0, -5);
    const data = await loadRequest(id);
    if (data?.notificationMessageId && !data.outcome) {
      map.set(data.notificationMessageId, id);
    }
  }
  return map;
}

// ---- Sus users ----
const SUS_USERS_FILE = path.resolve(
  import.meta.dirname,
  '..',
  'sus-users.json',
);

async function loadSusUsers(): Promise<Set<string>> {
  try {
    const txt = await fs.readFile(SUS_USERS_FILE, 'utf8');
    const arr = JSON.parse(txt) as string[];
    return new Set(arr);
  } catch {
    return new Set();
  }
}

async function saveSusUsers(users: Set<string>): Promise<void> {
  await fs.writeFile(
    SUS_USERS_FILE,
    JSON.stringify([...users], null, 2),
    'utf8',
  );
}

async function addSusUser(userId: string): Promise<void> {
  const users = await loadSusUsers();
  if (!users.has(userId)) {
    users.add(userId);
    await saveSusUsers(users);
    console.log(`[sus] added ${userId} to sus-users.json`);
  }
}

async function isSusUser(userId: string): Promise<boolean> {
  const users = await loadSusUsers();
  return users.has(userId);
}

// ---- Message formatting ----
function formatAnswer(fr: FormResponse): string {
  if (fr.type === FormFieldType.Terms) {
    return '✔ Agreed';
  }
  const text = fr.answer?.trim();
  if (text) return text;
  return fr.type === FormFieldType.MultipleChoice
    ? '(no selection)'
    : '(no answer)';
}

function formatRequestMessage(
  request: JoinRequest,
  applicant: StoredApplicant | undefined,
): string {
  const lines: string[] = [];
  lines.push('**📝 新しい参加申請 / New Join Request**', '');

  const name = applicant
    ? applicant.global_name || applicant.username
    : `User ${request.userId}`;
  lines.push(`**User:** ${name} (\`${request.userId}\`)`);
  if (applicant?.username && applicant.username !== name) {
    lines.push(`**Username:** \`${applicant.username}\``);
  }
  lines.push(`**Request ID:** \`${request.id}\``);
  lines.push(
    `**Submitted:** <t:${Math.floor(request.createdAt.getTime() / 1000)}:R>`,
  );
  lines.push('');

  if (request.responses.length === 0) {
    lines.push('_No form responses._');
  } else {
    lines.push('**Answers:**');
    request.responses.forEach((fr, i) => {
      lines.push(`**Q${i + 1}.** ${fr.label}`);
      lines.push(`> ${formatAnswer(fr).split('\n').join('\n> ')}`);
    });
  }

  lines.push('', '⭕ で承認 / ❌ で拒否 (react ⭕ to approve, ❌ to reject)');

  return lines.join('\n');
}

function formatSusWarning(): string {
  return [
    '',
    '⚠️ **警告: このユーザーは過去に自動拒否されたことがあります。**',
    '> 生協学生委員会の関係者である可能性があります。承認には十分ご注意ください。',
  ].join('\n');
}

// ---- Client identity ----
const GREASY_CHARS = [' ', '(', ':', '-', '.', '/', ')', ';', '=', '?', '_'];
const GREASED_VERSIONS = ['8', '99', '24'];
const BRAND_ORDERS = [
  [0, 1, 2],
  [0, 2, 1],
  [1, 0, 2],
  [1, 2, 0],
  [2, 0, 1],
  [2, 1, 0],
];

/**
 * The `Sec-CH-UA` header Chrome sends for a major version. The fake brand and
 * the brand order follow Chromium's greasing in
 * components/embedder_support/user_agent_utils.cc; 131 gives exactly what
 * Chrome 131 sends.
 */
function secChUa(chromeMajorVersion: number): string {
  const major = chromeMajorVersion;
  const brands = [
    [
      `Not${GREASY_CHARS[major % 11]}A${GREASY_CHARS[(major + 1) % 11]}Brand`,
      GREASED_VERSIONS[major % 3],
    ],
    ['Chromium', String(major)],
    ['Google Chrome', String(major)],
  ];
  const ordered: string[][] = [];
  BRAND_ORDERS[major % 6].forEach((position, i) => {
    ordered[position] = brands[i];
  });
  return ordered
    .map(([brand, version]) => `"${brand}";v="${version}"`)
    .join(', ');
}

// ---- Main ----
async function main(): Promise<void> {
  await ensureDir();
  const messageMap = await loadMessageMap();
  console.log(`[startup] restored ${messageMap.size} pending notification(s)`);

  // The account's only Gateway session is discord.js-selfbot's. Two sessions
  // with different client identities on one token are a likely reason Discord
  // invalidated earlier tokens, so discord-join-requests only does REST here.
  //
  // The selfbot's bundled identity is a desktop client from an old build, so
  // both clients describe the current web client in Chrome instead. It is
  // resolved once per process, as a browser tab keeps its build until reloaded.
  const identity = new ClientIdentity();
  identity.on('debug', (message) => console.log('[identity]', message));
  const { properties, userAgent } = await identity.get();
  const chromeMajorVersion = Number.parseInt(properties.browser_version, 10);
  console.log(
    `[identity] Chrome ${chromeMajorVersion}, build ${properties.client_build_number}`,
  );

  const djs = new Client({
    http: {
      headers: {
        'User-Agent': userAgent,
        // The selfbot otherwise sends the client hints of Electron's Chromium 134
        'sec-ch-ua': secChUa(chromeMajorVersion),
      },
    },
  });
  // Replaced instead of passed to the constructor, which would merge it with
  // the desktop defaults and keep their desktop-only fields.
  djs.options.ws!.properties = { ...properties };
  // The selfbot sends this object as its IDENTIFY properties and its
  // X-Super-Properties, so jr's REST requests describe the same client.
  const jr = new JoinRequestsClient({
    properties: djs.options.ws!.properties as Partial<ClientProperties>,
  });
  jr.rest.setToken(TOKEN!);

  djs.on('raw', (packet: { t?: string | null; d: unknown }) => {
    if (packet.t) jr.handleDispatch(packet.t, packet.d);
  });

  // Join-request events arrive only after opcode 14 subscribes to the guild.
  // A new or resumed session forgets the subscription, so send it each time.
  const subscribeGuild = () => {
    djs.ws.broadcast({
      op: 14,
      d: {
        guild_id: GUILD_ID,
        typing: true,
        activities: true,
        threads: true,
        channels: { [CHANNEL_ID!]: [[0, 99]] },
      },
    });
    console.log(`[djs] subscribed to guild ${GUILD_ID}`);
  };
  djs.on('shardReady', subscribeGuild);
  djs.on('shardResume', subscribeGuild);

  djs.once('ready', async () => {
    console.log(`[djs] logged in as ${djs.user?.tag ?? '(unknown)'}`);

    // ---- Check pending messages for reactions added while offline ----
    if (messageMap.size > 0) {
      console.log(
        `[startup] checking ${messageMap.size} pending message(s) for offline reactions...`,
      );
      try {
        const channel = await djs.channels.fetch(CHANNEL_ID!);
        if (channel?.isText()) {
          const textChannel = channel;
          for (const [msgId, requestId] of [...messageMap]) {
            try {
              const msg = await textChannel.messages.fetch(msgId);
              // Ensure reaction buttons are present (re-add if missing after crash)
              await msg.react('⭕').catch(() => {});
              await msg.react('❌').catch(() => {});
              // Check for moderator reactions added while offline
              for (const [, rxn] of msg.reactions.cache) {
                const emojiName = rxn.emoji.name;
                const approve = emojiName === '⭕';
                const doReject = emojiName === '❌';
                if (!approve && !doReject) continue;
                const reactors = await rxn.users.fetch();
                const guild = djs.guilds.cache.get(GUILD_ID!);
                let actor: { id: string } | undefined;
                for (const [, u] of reactors) {
                  if (u.id === djs.user?.id) continue;
                  if (
                    MODERATOR_MEMBERS.length > 0 ||
                    MODERATOR_ROLES.length > 0
                  ) {
                    if (MODERATOR_MEMBERS.includes(u.id)) {
                      actor = u;
                      break;
                    }
                    if (MODERATOR_ROLES.length > 0 && guild) {
                      const member = await guild.members
                        .fetch(u.id)
                        .catch(() => null);
                      if (
                        member &&
                        MODERATOR_ROLES.some((r) => member.roles.cache.has(r))
                      ) {
                        actor = u;
                        break;
                      }
                    }
                  } else {
                    actor = u;
                    break;
                  }
                }
                if (!actor) continue;
                const stored = await loadRequest(requestId);
                if (!stored || stored.outcome) break;
                const { guild_id, user_id } = stored.raw.request;
                console.log(
                  `[startup] processing offline reaction ${emojiName} on ${requestId} by ${actor.id}`,
                );
                try {
                  if (approve) {
                    await jr.joinRequests.approve(guild_id, user_id);
                    stored.outcome = 'APPROVED';
                  } else {
                    await jr.joinRequests.reject(guild_id, user_id);
                    stored.outcome = 'REJECTED';
                  }
                  stored.outcomeAt = new Date().toISOString();
                  stored.outcomeBy = actor.id;
                  await saveRequest(requestId, stored);
                  messageMap.delete(msgId);
                  await textChannel
                    .send({
                      content: `${approve ? '✅ Approved' : '❌ Rejected'} — ${stored.applicant?.username ?? user_id}`,
                      reply: { messageReference: msgId },
                      allowedMentions: { parse: [], repliedUser: false },
                    })
                    .catch(() => {});
                } catch (e) {
                  console.error('[startup] offline reaction action failed:', e);
                }
                break;
              }
            } catch (e) {
              console.warn(
                `[startup] could not process message ${msgId}:`,
                (e as Error).message,
              );
            }
          }
        }
      } catch (e) {
        console.warn('[startup] reaction check failed:', (e as Error).message);
      }
    }
  });
  djs.on('shardDisconnect', (event, shardId) =>
    console.warn(`[djs] shard ${shardId} disconnected:`, event.code),
  );
  jr.on('debug', (message) => console.log('[jr:debug]', message));
  jr.on('error', (e) => console.error('[jr] error:', e));

  // ---- Debug: log all dispatch events fed into jr ----
  jr.on('raw', (event, data) => {
    console.log(`[jr:raw] ${event}`);
    if (event.includes('JOIN_REQUEST')) {
      console.log(`[jr:raw:data]`, JSON.stringify(data, null, 2));
    }
  });

  // ---- Handle join request (CREATE or UPDATE with SUBMITTED status) ----
  const handleJoinRequest = async (request: JoinRequest) => {
    if (request.guildId !== GUILD_ID) return;
    if (!request.pending) return;

    console.log(`[joinRequest] ${request.id} from user ${request.userId}`);

    const stored: StoredRequest = {
      raw: {
        guild_id: request.guildId,
        status: request.status,
        request: request.raw,
      },
    };
    await saveRequest(request.id, stored).catch((e) =>
      console.error('[joinRequest] save failed:', e),
    );

    // Extract user info from the gateway payload (no need to fetch separately)
    if (request.user) {
      stored.applicant = {
        id: request.user.id,
        username: request.user.username,
        global_name: request.user.globalName,
        discriminator: request.user.raw.discriminator,
        avatar: request.user.avatar,
      };
    } else {
      // Fallback: try fetching via discord.js-selfbot
      try {
        const user = await djs.users.fetch(request.userId);
        stored.applicant = {
          id: user.id,
          username: user.username,
          global_name: user.globalName ?? null,
          discriminator: user.discriminator,
          avatar: user.avatar,
        };
      } catch (e) {
        console.warn('[joinRequest] user fetch failed:', (e as Error).message);
      }
    }

    try {
      const channel = await djs.channels.fetch(CHANNEL_ID!);
      if (!channel || !channel.isText()) {
        throw new Error(
          `Channel ${CHANNEL_ID} is not text-based or not accessible.`,
        );
      }

      const sus = await isSusUser(request.userId);
      const content =
        formatRequestMessage(request, stored.applicant) +
        (sus ? formatSusWarning() : '');

      const notif = await channel.send({
        content,
        allowedMentions: { parse: [] },
      });

      stored.notificationMessageId = notif.id;
      messageMap.set(notif.id, request.id);
      await saveRequest(request.id, stored);
      console.log(`[joinRequest] posted notification ${notif.id}`);

      // Add reaction buttons for approve/reject
      await notif
        .react('⭕')
        .catch((e: Error) =>
          console.warn('[joinRequest] react ⭕ failed:', e.message),
        );
      await notif
        .react('❌')
        .catch((e: Error) =>
          console.warn('[joinRequest] react ❌ failed:', e.message),
        );

      // ---- Auto-reject: Q5 (index 4) の回答が「はい」(0番目の選択肢) なら自動拒否 ----
      const q5 = request.responses[4];
      if (
        q5?.type === FormFieldType.MultipleChoice &&
        q5.answer !== null &&
        q5.answer === q5.choices[0]
      ) {
        const reason = '[自動拒否されました]';
        console.log(`[auto-reject] ${request.id} — Q5 answered "はい"`);
        try {
          await request.reject(reason);
          stored.outcome = 'REJECTED';
          stored.rejectionReason = reason;
          stored.outcomeAt = new Date().toISOString();
          stored.outcomeBy = 'auto';
          await saveRequest(request.id, stored);
          messageMap.delete(notif.id);
          await addSusUser(request.userId);

          await channel.send({
            content: `🤖 **自動拒否** — ${stored.applicant?.username ?? request.userId}\n> 理由: ${reason}`,
            reply: { messageReference: notif.id },
            allowedMentions: { parse: [], repliedUser: false },
          });
          console.log(`[auto-reject] rejected ${request.id}`);
        } catch (e) {
          console.error('[auto-reject] failed:', e);
        }
      }
    } catch (e) {
      console.error('[joinRequest] post failed:', e);
    }
  };

  jr.on('joinRequestCreate', handleJoinRequest);
  jr.on('joinRequestUpdate', handleJoinRequest);

  // ---- Reaction ⭕/❌: approve/reject via jr ----
  djs.on('messageReactionAdd', async (rawReaction, user) => {
    if (user.id === djs.user?.id) return;
    if (rawReaction.message.guildId !== GUILD_ID) return;
    if (rawReaction.message.channelId !== CHANNEL_ID) return;

    const msgId = rawReaction.message.id;
    const requestId = messageMap.get(msgId);
    if (!requestId) return;

    // Resolve partial reaction
    const reaction = rawReaction.partial
      ? await rawReaction.fetch().catch(() => null)
      : rawReaction;
    if (!reaction) return;

    const emojiName = reaction.emoji.name;
    const approve = emojiName === '⭕';
    const doReject = emojiName === '❌';
    if (!approve && !doReject) return;

    const stored = await loadRequest(requestId);
    if (!stored || stored.outcome) return;

    if (MODERATOR_MEMBERS.length > 0 || MODERATOR_ROLES.length > 0) {
      const memberAllowed = MODERATOR_MEMBERS.includes(user.id);
      let roleAllowed = false;
      if (MODERATOR_ROLES.length > 0) {
        try {
          const guild = djs.guilds.cache.get(GUILD_ID!);
          const member = await guild?.members.fetch(user.id);
          roleAllowed = MODERATOR_ROLES.some(
            (r) => member?.roles.cache.has(r) ?? false,
          );
        } catch {
          /* ignore */
        }
      }
      if (!memberAllowed && !roleAllowed) {
        console.log(`[reaction] ignoring non-moderator ${user.id}`);
        return;
      }
    }

    const { guild_id, user_id } = stored.raw.request;
    console.log(
      `[reaction] ${approve ? 'approving' : 'rejecting'} request ${requestId} by ${user.id}`,
    );

    const channel = await djs.channels.fetch(CHANNEL_ID!).catch(() => null);
    try {
      if (approve) {
        await jr.joinRequests.approve(guild_id, user_id);
        stored.outcome = 'APPROVED';
        console.log(`[reaction] approved ${requestId}`);
      } else {
        await jr.joinRequests.reject(guild_id, user_id);
        stored.outcome = 'REJECTED';
        console.log(`[reaction] rejected ${requestId}`);
      }
      stored.outcomeAt = new Date().toISOString();
      stored.outcomeBy = user.id;
      await saveRequest(requestId, stored);
      messageMap.delete(msgId);

      if (channel?.isText()) {
        await channel
          .send({
            content: `${approve ? '✅ Approved' : '❌ Rejected'} — ${stored.applicant?.username ?? user_id}`,
            reply: { messageReference: msgId },
            allowedMentions: { parse: [], repliedUser: false },
          })
          .catch(() => {});
      }
    } catch (e) {
      console.error('[reaction] action failed:', e);
      if (channel?.isText()) {
        await channel
          .send({
            content: `⚠️ Failed: ${(e as Error).message}`,
            reply: { messageReference: msgId },
            allowedMentions: { parse: [], repliedUser: false },
          })
          .catch(() => {});
      }
    }
  });

  await djs.login(TOKEN!);

  // ---- Startup diagnostic: check REST API access & pending requests ----
  try {
    const pending = await jr.joinRequests.fetch(GUILD_ID!, {
      status: JoinRequestStatus.Submitted,
      limit: 5,
    });
    console.log(
      `[startup] REST check OK — ${pending.length} pending request(s) found via API`,
    );
    for (const r of pending) {
      console.log(`  - request ${r.id} from user ${r.userId} (${r.status})`);
    }
  } catch (e) {
    console.error(`[startup] REST check FAILED — ${(e as Error).message}`);
    if (e instanceof DiscordAPIError) {
      if (e.code === DiscordErrorCode.UnknownGuildMemberVerificationForm) {
        console.error('[startup] Join requests are not enabled on this guild.');
      } else if (e.status === 403) {
        console.error(
          '[startup] The token lacks KICK_MEMBERS permission in this guild.',
        );
      }
    }
  }

  const shutdown = () => {
    console.log('\n[shutdown] closing...');
    jr.destroy();
    djs.destroy();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((err) => {
  console.error('[fatal]', err);
  process.exit(1);
});
