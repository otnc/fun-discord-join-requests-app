import 'dotenv/config';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { Client, type TextBasedChannel } from 'discord.js-selfbot-youtsuho-v13';
import {
  FormResponse,
  GatewayJoinRequestCreatePayload,
  JoinRequest,
  JoinRequestsClient,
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
  /** Raw GUILD_JOIN_REQUEST_CREATE payload from Discord */
  raw: GatewayJoinRequestCreatePayload;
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
  if (fr.field_type === 'MULTIPLE_CHOICE') {
    // values array takes priority; fall back to response as index into choices
    if (fr.values && fr.values.length > 0) {
      return fr.values.join(', ');
    }
    if (typeof fr.response === 'number' && fr.choices) {
      return fr.choices[fr.response] ?? '(unknown choice)';
    }
    if (typeof fr.response === 'string' && fr.response.trim()) {
      return fr.response;
    }
    return '(no selection)';
  }
  if (fr.field_type === 'TERMS') {
    return '✔ Agreed';
  }
  const text = typeof fr.response === 'string' ? fr.response.trim() : '';
  return text || '(no answer)';
}

function formatRequestMessage(
  request: JoinRequest,
  applicant: StoredApplicant | undefined,
): string {
  const lines: string[] = [];
  lines.push('**📝 新しい参加申請 / New Join Request**', '');

  const name = applicant
    ? applicant.global_name || applicant.username
    : `User ${request.user_id}`;
  lines.push(`**User:** ${name} (\`${request.user_id}\`)`);
  if (applicant?.username && applicant.username !== name) {
    lines.push(`**Username:** \`${applicant.username}\``);
  }
  lines.push(`**Request ID:** \`${request.id}\``);
  lines.push(
    `**Submitted:** <t:${Math.floor(new Date(request.created_at).getTime() / 1000)}:R>`,
  );
  lines.push('');

  if (request.form_responses.length === 0) {
    lines.push('_No form responses._');
  } else {
    lines.push('**Answers:**');
    request.form_responses.forEach((fr, i) => {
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

// ---- Main ----
async function main(): Promise<void> {
  await ensureDir();
  const messageMap = await loadMessageMap();
  console.log(`[startup] restored ${messageMap.size} pending notification(s)`);

  // Gateway + messaging: discord.js-selfbot-youtsuho-v13
  const djs = new Client({});
  // Join-request specific: our library (separate gateway + REST for approve/reject)
  const jr = new JoinRequestsClient({ token: TOKEN! });

  djs.once('ready', () => {
    console.log(`[djs] logged in as ${djs.user?.tag ?? '(unknown)'}`);
  });

  jr.on('ready', async () => {
    console.log('[jr] join-request gateway ready');
    // Subscribe to the target guild so we receive GUILD_JOIN_REQUEST_CREATE
    jr.subscribeGuild(GUILD_ID!, CHANNEL_ID!);
    console.log(`[jr] subscribed to guild ${GUILD_ID}`);

    // ---- Check pending messages for reactions added while offline ----
    if (messageMap.size > 0) {
      console.log(
        `[startup] checking ${messageMap.size} pending message(s) for offline reactions...`,
      );
      try {
        const channel = await djs.channels.fetch(CHANNEL_ID!);
        if (channel?.isText()) {
          const textChannel = channel as TextBasedChannel;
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
                    await jr.approve(guild_id, user_id);
                    stored.outcome = 'APPROVED';
                  } else {
                    await jr.reject(guild_id, user_id);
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
  jr.on('disconnect', (c, r) => console.warn('[jr] disconnected:', c, r));
  jr.on('error', (e) => console.error('[jr] error:', e));

  // ---- Debug: log all dispatch events from our gateway ----
  jr.on('dispatch', (event, data) => {
    console.log(`[jr:dispatch] ${event}`);
    if (event.includes('JOIN_REQUEST')) {
      console.log(`[jr:dispatch:data]`, JSON.stringify(data, null, 2));
    }
  });

  // ---- Handle join request (CREATE or UPDATE with SUBMITTED status) ----
  const handleJoinRequest = async (
    payload: GatewayJoinRequestCreatePayload,
  ) => {
    if (payload.guild_id !== GUILD_ID) return;
    if (payload.status !== 'SUBMITTED') return;

    const { request } = payload;
    console.log(`[joinRequest] ${request.id} from user ${request.user_id}`);

    const stored: StoredRequest = { raw: payload };
    await saveRequest(request.id, stored).catch((e) =>
      console.error('[joinRequest] save failed:', e),
    );

    // Extract user info from the gateway payload (no need to fetch separately)
    if (request.user) {
      stored.applicant = {
        id: request.user.id,
        username: request.user.username,
        global_name: request.user.global_name ?? null,
        discriminator: request.user.discriminator,
        avatar: request.user.avatar,
      };
    } else {
      // Fallback: try fetching via discord.js-selfbot
      try {
        const user = await djs.users.fetch(request.user_id);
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

      const sus = await isSusUser(request.user_id);
      const content =
        formatRequestMessage(request, stored.applicant) +
        (sus ? formatSusWarning() : '');

      const notif = await (channel as TextBasedChannel).send({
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

      // ---- Auto-reject: Q5 (index 1) の回答が「はい」(0番目) なら自動拒否 ----
      const q5 = request.form_responses[4];
      if (q5?.field_type === 'MULTIPLE_CHOICE' && q5.response === 0) {
        const reason = '[自動拒否されました]';
        console.log(`[auto-reject] ${request.id} — Q5 answered "はい"`);
        try {
          await jr.reject(request.guild_id, request.user_id, reason);
          stored.outcome = 'REJECTED';
          stored.rejectionReason = reason;
          stored.outcomeAt = new Date().toISOString();
          stored.outcomeBy = 'auto';
          await saveRequest(request.id, stored);
          messageMap.delete(notif.id);
          await addSusUser(request.user_id);

          await (channel as TextBasedChannel).send({
            content: `🤖 **自動拒否** — ${stored.applicant?.username ?? request.user_id}\n> 理由: ${reason}`,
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

  jr.on('joinRequest', handleJoinRequest);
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
        await jr.approve(guild_id, user_id);
        stored.outcome = 'APPROVED';
        console.log(`[reaction] approved ${requestId}`);
      } else {
        await jr.reject(guild_id, user_id);
        stored.outcome = 'REJECTED';
        console.log(`[reaction] rejected ${requestId}`);
      }
      stored.outcomeAt = new Date().toISOString();
      stored.outcomeBy = user.id;
      await saveRequest(requestId, stored);
      messageMap.delete(msgId);

      if (channel?.isText()) {
        await (channel as TextBasedChannel)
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
        await (channel as TextBasedChannel)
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
  jr.connect();

  // ---- Startup diagnostic: check REST API access & pending requests ----
  try {
    const pending = await jr.getJoinRequests(GUILD_ID!, {
      status: 'SUBMITTED',
      limit: 5,
    });
    console.log(
      `[startup] REST check OK — ${pending.guild_join_requests.length} pending request(s) found via API`,
    );
    for (const r of pending.guild_join_requests) {
      console.log(`  - request ${r.id} from user ${r.user_id} (${r.status})`);
    }
  } catch (e) {
    console.error(`[startup] REST check FAILED — ${(e as Error).message}`);
    console.error(
      '[startup] The token may lack KICK_MEMBERS permission or join requests are not enabled on this guild.',
    );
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
