import { Client, Events, GatewayIntentBits, Message, TextChannel } from "discord.js";
import { config } from "./config.js";
import { createOpenAISession } from "./openai-session.js";
import { createConversationHistory } from "./conversation-history.js";
import { createRateLimiter } from "./rate-limiter.js";

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
  ],
});

const session = createOpenAISession(config);
const history = createConversationHistory(config);
const rateLimiter = createRateLimiter(config);

function isOwner(userId: string): boolean {
  return config.ownerId !== undefined && userId === config.ownerId;
}

function shouldRespondToMessage(message: Message): boolean {
  if (message.author.bot) return false;
  if (message.author.id === client.user?.id) return false;

  // Respond to @mentions
  if (message.mentions.has(client.user?.id ?? "")) return true;

  // Respond to all messages in dedicated channel
  if (config.channelId && message.channelId === config.channelId) return true;

  return false;
}

// Pooling for dedicated channel: key = "userId:channelId"
interface PoolEntry {
  messages: Array<{ content: string; authorId: string }>;
  timer: NodeJS.Timeout;
  channel: TextChannel;
}
const pool = new Map<string, PoolEntry>();

const POOL_WINDOW_MS = 15_000;

async function processPool(key: string): Promise<void> {
  const entry = pool.get(key);
  if (!entry || entry.messages.length === 0) {
    pool.delete(key);
    return;
  }

  pool.delete(key);

  const { messages, channel } = entry;
  const firstMsg = messages[0];
  const userId = firstMsg.authorId;
  const channelId = channel.id;

  // Rate limit check (once per pooled batch, per user)
  if (!rateLimiter.check(userId)) {
    const resetMs = rateLimiter.getResetTime(userId);
    const resetSec = Math.ceil(resetMs / 1000);
    try {
      await channel.send({
        content: `<@${userId}> ⏱️ Rate limited. Try again in ${resetSec}s.`,
        allowedMentions: { users: [userId] },
      });
    } catch {
      // Ignore
    }
    return;
  }

  // Add all pooled user messages to history
  for (const msg of messages) {
    history.add(userId, channelId, { role: "user", content: msg.content });
  }

  // Get conversation history
  const conversationHistory = history.get(userId, channelId);

  // Send typing indicator once per batch
  await channel.sendTyping();

  let buffer = "";
  let lastEdit = 0;
  let replyMessage: Message | null = null;
  let hasError = false;

  const EDIT_THROTTLE_MS = 1500;

  const flush = async (force = false): Promise<void> => {
    const now = Date.now();
    if (!force && now - lastEdit < EDIT_THROTTLE_MS) return;
    if (!buffer) return;

    try {
      if (replyMessage) {
        await replyMessage.edit(buffer);
      } else {
        // Mention the user(s) in the first reply
        const mentions = messages.map((m) => `<@${m.authorId}>`).join(" ");
        replyMessage = await channel.send(`${mentions} ${buffer}`);
      }
      lastEdit = now;
    } catch {
      // Ignore edit errors
    }
  };

  session.chat({
    messages: conversationHistory,
    onChunk: (chunk) => {
      buffer += chunk;
      void flush();
    },
    onError: async (error) => {
      hasError = true;
      const errorMsg = `❌ Error: ${error.message}`;
      try {
        if (replyMessage) {
          await replyMessage.edit(buffer + "\n\n" + errorMsg);
        } else {
          const mentions = messages.map((m) => `<@${m.authorId}>`).join(" ");
          await channel.send(`${mentions} ${errorMsg}`);
        }
      } catch {
        // Ignore
      }
    },
    onComplete: async () => {
      if (hasError) return;
      // Add single assistant response to history
      history.add(userId, channelId, { role: "assistant", content: buffer });
      await flush(true);
    },
  });
}

function addToPool(message: Message): void {
  const key = `${message.author.id}:${message.channelId}`;
  const existing = pool.get(key);

  if (existing) {
    // Add message to existing pool, reset timer
    existing.messages.push({ content: message.content, authorId: message.author.id });
    clearTimeout(existing.timer);
    existing.timer = setTimeout(() => processPool(key), POOL_WINDOW_MS);
  } else {
    // Create new pool entry - channel is guaranteed to be TextChannel in dedicated channel
    const channel = message.channel as TextChannel;
    const timer = setTimeout(() => processPool(key), POOL_WINDOW_MS);
    pool.set(key, {
      messages: [{ content: message.content, authorId: message.author.id }],
      timer,
      channel,
    });
  }
}

async function handleMessage(message: Message): Promise<void> {
  // Owner gate: bypass only when DISCORD_OWNER_ID is unset
  if (config.ownerId !== undefined && !isOwner(message.author.id)) return;
  if (!shouldRespondToMessage(message)) return;

  // Strip mention from content
  let content = message.content;
  const isMention = message.mentions.has(client.user?.id ?? "");
  if (isMention) {
    content = content.replace(new RegExp(`<@!?${client.user!.id}>\\s*`), "").trim();
  }

  if (!content) return;

  const isDedicatedChannel = config.channelId && message.channelId === config.channelId;

  if (isDedicatedChannel) {
    // Pool messages in dedicated channel
    addToPool(message);
    return;
  }

  // Immediate handling for @mentions outside dedicated channel
  // Rate limit check
  if (!rateLimiter.check(message.author.id)) {
    const resetMs = rateLimiter.getResetTime(message.author.id);
    const resetSec = Math.ceil(resetMs / 1000);
    await message.reply({
      content: `⏱️ Rate limited. Try again in ${resetSec}s.`,
      allowedMentions: { repliedUser: false },
    });
    return;
  }

  // Send typing indicator (only for text-based channels)
  if ("sendTyping" in message.channel) {
    await message.channel.sendTyping();
  }

  // Add user message to history
  history.add(message.author.id, message.channelId, { role: "user", content });

  // Get conversation history
  const conversationHistory = history.get(message.author.id, message.channelId);

  let buffer = "";
  let lastEdit = 0;
  let replyMessage: Message | null = null;
  let hasError = false;

  const EDIT_THROTTLE_MS = 1500;

  const flush = async (force = false): Promise<void> => {
    const now = Date.now();
    if (!force && now - lastEdit < EDIT_THROTTLE_MS) return;
    if (!buffer) return;

    try {
      if (replyMessage) {
        await replyMessage.edit(buffer);
      } else {
        replyMessage = await message.reply(buffer);
      }
      lastEdit = now;
    } catch {
      // Ignore edit errors
    }
  };

  session.chat({
    messages: conversationHistory,
    onChunk: (chunk) => {
      buffer += chunk;
      void flush();
    },
    onError: async (error) => {
      hasError = true;
      const errorMsg = `❌ Error: ${error.message}`;
      try {
        if (replyMessage) {
          await replyMessage.edit(buffer + "\n\n" + errorMsg);
        } else {
          await message.reply(errorMsg);
        }
      } catch {
        // Ignore
      }
    },
    onComplete: async () => {
      if (hasError) return;
      // Add assistant response to history
      history.add(message.author.id, message.channelId, { role: "assistant", content: buffer });
      await flush(true);
    },
  });
}

client.on(Events.MessageCreate, handleMessage);

client.once(Events.ClientReady, (readyClient) => {
  console.log(`Logged in as ${readyClient.user.tag}`);
  console.log(`Rate limit: ${config.rateLimitRpm} requests/minute per user`);
  if (config.channelId) {
    console.log(`Dedicated channel: ${config.channelId}`);
    console.log(`Pooling window: ${POOL_WINDOW_MS}ms`);
  }
});

await client.login(config.token);