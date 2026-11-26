import { test, describe, beforeEach, afterEach, mock } from "node:test";
import assert from "node:assert";
import { rmSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { createConversationHistory } from "./conversation-history.js";
import { makeFlusher } from "./stream-flusher.js";
import type { Config, HistoryMessage } from "./config.js";

// Mock Discord.js types
interface MockMessage {
  author: { id: string; bot: boolean };
  channelId: string;
  content: string;
  channel: MockTextChannel;
  mentions: MockMentions;
  reply: (content: string) => Promise<MockMessage>;
  edit: (content: string) => Promise<MockMessage>;
}

interface MockTextChannel {
  id: string;
  isTextBased: () => boolean;
  send: (content: string | { content: string }) => Promise<MockMessage>;
  sendTyping: () => Promise<void>;
}

interface MockMentions {
  has: (id: string) => boolean;
}

// Mock rate limiter
function createMockRateLimiter() {
  const requests = new Map<string, number[]>();
  return {
    check: (userId: string) => {
      const now = Date.now();
      const userRequests = requests.get(userId) ?? [];
      const validRequests = userRequests.filter((ts) => now - ts < 60_000);
      if (validRequests.length >= 30) return false;
      validRequests.push(now);
      requests.set(userId, validRequests);
      return true;
    },
    getResetTime: (userId: string) => {
      const now = Date.now();
      const userRequests = requests.get(userId) ?? [];
      const validRequests = userRequests.filter((ts) => now - ts < 60_000);
      if (validRequests.length === 0) return 0;
      return Math.max(0, validRequests[0] + 60_000 - now);
    },
  };
}

// Mock OpenAI session
function createMockSession() {
  return {
    status: "idle" as const,
    chat: mock.fn(async (params: {
      messages: HistoryMessage[];
      onChunk: (chunk: string) => void;
      onError: (error: Error) => void;
      onComplete: () => void;
    }) => {
      // Simulate streaming response
      for (const chunk of ["Hello", ", ", "world", "!"]) {
        params.onChunk(chunk);
      }
      params.onComplete();
    }),
    abort: mock.fn(),
  };
}

// Pooling logic extracted for testing
const POOL_WINDOW_MS = 15_000;

interface PoolEntry {
  messages: Array<{ content: string; authorId: string }>;
  timer: NodeJS.Timeout;
  channel: MockTextChannel;
}

function createPoolingSystem(
  history: ReturnType<typeof createConversationHistory>,
  rateLimiter: ReturnType<typeof createMockRateLimiter>,
  session: ReturnType<typeof createMockSession>
) {
  const pool = new Map<string, PoolEntry>();

  function addToPool(message: MockMessage): void {
    const key = `${message.author.id}:${message.channelId}`;
    const existing = pool.get(key);

    if (existing) {
      existing.messages.push({ content: message.content, authorId: message.author.id });
      clearTimeout(existing.timer);
      existing.timer = setTimeout(() => processPool(key), POOL_WINDOW_MS);
    } else {
      const timer = setTimeout(() => processPool(key), POOL_WINDOW_MS);
      pool.set(key, {
        messages: [{ content: message.content, authorId: message.author.id }],
        timer,
        channel: message.channel,
      });
    }
  }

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

    // Rate limit check
    if (!rateLimiter.check(userId)) {
      const resetMs = rateLimiter.getResetTime(userId);
      const resetSec = Math.ceil(resetMs / 1000);
      try {
        await channel.send({
          content: `<@${userId}> ⏱️ Rate limited. Try again in ${resetSec}s.`,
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

    // Send typing indicator
    await channel.sendTyping();

    let hasError = false;

    // Use the same shared serialized flusher as src/index.ts so this mirror
    // exercises the real single-message streaming logic.
    const mentions = messages.map((m) => `<@${m.authorId}>`).join(" ");
    const flusher = makeFlusher((content) => channel.send(`${mentions} ${content}`));

    session.chat({
      messages: conversationHistory,
      onChunk: (chunk) => {
        flusher.appendChunk(chunk);
      },
      onError: (error) => {
        hasError = true;
        flusher.fail(error);
      },
      onComplete: () => {
        if (hasError) return;
        history.add(userId, channelId, { role: "assistant", content: flusher.buffer });
        flusher.flush(true);
      },
    });
  }

  return { addToPool, processPool, pool };
}

const TEST_DB_DIR = join(tmpdir(), "bot-template-pooling-test");

function cleanupTestDb(): void {
  if (existsSync(TEST_DB_DIR)) {
    rmSync(TEST_DB_DIR, { recursive: true });
  }
}

function createTestConfig(overrides: Partial<{
  openaiMaxTokens: number | undefined;
  maxMessages: number;
}> = {}): Config {
  return {
    token: "test-token",
    ownerId: undefined,
    guildId: undefined,
    channelId: "channel1",
    openaiBaseUrl: "https://api.openai.com/v1",
    openaiApiKey: "test-key",
    openaiModel: "gpt-4o-mini",
    openaiMaxTokens: overrides.openaiMaxTokens ?? 4096,
    openaiTemperature: undefined,
    openaiSystemPrompt: undefined,
    rateLimitRpm: 30,
    maxMessages: overrides.maxMessages ?? 20,
  };
}

function createTestDbPath(): string {
  return join(TEST_DB_DIR, `${randomUUID()}.db`);
}

function createMockChannel(id: string): MockTextChannel {
  const sentMessages: MockMessage[] = [];
  return {
    id,
    isTextBased: () => true,
    send: mock.fn(async (content: string | { content: string }) => {
      const text = typeof content === "string" ? content : content.content;
      const msg: MockMessage = {
        author: { id: "bot", bot: true },
        channelId: id,
        content: text,
        channel: {} as MockTextChannel,
        mentions: { has: () => false },
        reply: mock.fn(async () => msg),
        edit: mock.fn(async (c: string) => { msg.content = c; return msg; }),
      };
      sentMessages.push(msg);
      return msg;
    }),
    sendTyping: mock.fn(async () => {}),
    _sentMessages: sentMessages,
  };
}

function createMockMessage(
  authorId: string,
  channelId: string,
  content: string,
  channel: MockTextChannel
): MockMessage {
  return {
    author: { id: authorId, bot: false },
    channelId,
    content,
    channel,
    mentions: {
      has: (id: string) => id === "bot-id",
    },
    reply: mock.fn(async (c: string) => {
      const msg: MockMessage = {
        author: { id: "bot", bot: true },
        channelId,
        content: c,
        channel,
        mentions: { has: () => false },
        reply: mock.fn(async () => msg),
        edit: mock.fn(async (c2: string) => { msg.content = c2; return msg; }),
      };
      return msg;
    }),
    edit: mock.fn(async (c: string) => {
      const msg: MockMessage = {
        author: { id: "bot", bot: true },
        channelId,
        content: c,
        channel,
        mentions: { has: () => false },
        reply: mock.fn(async () => msg),
        edit: mock.fn(async () => msg),
      };
      return msg;
    }),
  };
}

describe("Pooling Logic", () => {
  beforeEach(() => {
    cleanupTestDb();
  });

  afterEach(() => {
    cleanupTestDb();
  });

  test("pools multiple messages from same user within window", async () => {
    const dbPath = createTestDbPath();
    const history = createConversationHistory(createTestConfig(), dbPath);
    const rateLimiter = createMockRateLimiter();
    const session = createMockSession();
    const { addToPool, pool } = createPoolingSystem(history, rateLimiter, session);

    const channel = createMockChannel("channel1");
    const userId = "user1";

    // Add first message
    const msg1 = createMockMessage(userId, "channel1", "Hello", channel);
    addToPool(msg1);

    // Add second message before timer fires
    const msg2 = createMockMessage(userId, "channel1", "How are you?", channel);
    addToPool(msg2);

    // Verify pool has both messages
    const key = `${userId}:channel1`;
    const entry = pool.get(key);
    assert.ok(entry);
    assert.strictEqual(entry.messages.length, 2);
    assert.strictEqual(entry.messages[0].content, "Hello");
    assert.strictEqual(entry.messages[1].content, "How are you?");

    // Wait for pool to process
    await new Promise((resolve) => setTimeout(resolve, POOL_WINDOW_MS + 100));

    // Verify history has both user messages and one assistant response
    const messages = history.get(userId, "channel1");
    assert.strictEqual(messages.length, 3); // 2 user + 1 assistant
    assert.strictEqual(messages[0].role, "user");
    assert.strictEqual(messages[0].content, "Hello");
    assert.strictEqual(messages[1].role, "user");
    assert.strictEqual(messages[1].content, "How are you?");
    assert.strictEqual(messages[2].role, "assistant");
    assert.ok(messages[2].content.includes("Hello, world!"));

    history.close();
  });

  test("separate pools per user:channel", async () => {
    const dbPath = createTestDbPath();
    const history = createConversationHistory(createTestConfig(), dbPath);
    const rateLimiter = createMockRateLimiter();
    const session = createMockSession();
    const { addToPool, pool } = createPoolingSystem(history, rateLimiter, session);

    const channel1 = createMockChannel("channel1");
    const channel2 = createMockChannel("channel2");

    // User1 in channel1
    addToPool(createMockMessage("user1", "channel1", "Msg 1", channel1));
    // User2 in channel1
    addToPool(createMockMessage("user2", "channel1", "Msg 2", channel1));
    // User1 in channel2
    addToPool(createMockMessage("user1", "channel2", "Msg 3", channel2));

    assert.strictEqual(pool.size, 3);

    // Wait for pools to process
    await new Promise((resolve) => setTimeout(resolve, POOL_WINDOW_MS + 100));

    // Each user:channel should have their own history
    const u1c1 = history.get("user1", "channel1");
    const u2c1 = history.get("user2", "channel1");
    const u1c2 = history.get("user1", "channel2");

    assert.strictEqual(u1c1.length, 2); // 1 user + 1 assistant
    assert.strictEqual(u2c1.length, 2);
    assert.strictEqual(u1c2.length, 2);

    history.close();
  });

  test("rate limiting applied per pooled batch", async () => {
    const dbPath = createTestDbPath();
    const history = createConversationHistory(createTestConfig(), dbPath);
    const rateLimiter = createMockRateLimiter();
    const session = createMockSession();
    const { addToPool, pool } = createPoolingSystem(history, rateLimiter, session);

    const channel = createMockChannel("channel1");
    const userId = "user1";

    // Exhaust rate limit (30 requests)
    for (let i = 0; i < 30; i++) {
      rateLimiter.check(userId);
    }

    // Add message to pool
    addToPool(createMockMessage(userId, "channel1", "Hello", channel));

    // Wait for pool to process
    await new Promise((resolve) => setTimeout(resolve, POOL_WINDOW_MS + 100));

    // Should be rate limited - no messages in history
    const messages = history.get(userId, "channel1");
    assert.strictEqual(messages.length, 0);

    // Channel should have received rate limit message
    const rateLimitMsg = channel._sentMessages.find((m) => m && typeof m.content === "string" && m.content.includes("Rate limited"));
    assert.ok(rateLimitMsg);

    history.close();
  });

  test("mentions user in pooled response", async () => {
    const dbPath = createTestDbPath();
    const history = createConversationHistory(createTestConfig(), dbPath);
    const rateLimiter = createMockRateLimiter();
    const session = createMockSession();
    const { addToPool, pool } = createPoolingSystem(history, rateLimiter, session);

    const channel = createMockChannel("channel1");
    const userId = "user1";

    addToPool(createMockMessage(userId, "channel1", "Hello", channel));

    await new Promise((resolve) => setTimeout(resolve, POOL_WINDOW_MS + 100));

    // Check that exactly one message is sent and it mentions the user
    // (mentions are on the first send; later edits carry the plain buffer,
    // same as src/index.ts before the fix).
    const sentMessages = channel._sentMessages;
    assert.strictEqual(channel.send.mock.callCount(), 1, "exactly one channel.send per pooled response");
    assert.strictEqual(sentMessages.length, 1, "exactly one bot message per pooled response");
    const firstSend = channel.send.mock.calls[0].arguments[0];
    const firstText = typeof firstSend === "string" ? firstSend : firstSend.content;
    assert.ok(firstText.includes(`<@${userId}>`), "first send mentions the user");
    assert.ok(sentMessages[0].content.includes("Hello, world!"), "message grows via edits to full buffer");

    history.close();
  });
});