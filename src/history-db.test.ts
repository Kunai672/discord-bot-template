import { test, describe, beforeEach, afterEach } from "node:test";
import assert from "node:assert";
import { rmSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { ConversationHistory, createConversationHistory } from "./history-db.js";
import type { Config } from "./config.js";

const TEST_DB_DIR = join(tmpdir(), "bot-template-test");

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
    channelId: undefined,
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

describe("ConversationHistory (SQLite)", () => {
  beforeEach(() => {
    cleanupTestDb();
  });

  afterEach(() => {
    cleanupTestDb();
  });

  test("add and get messages", () => {
    const dbPath = createTestDbPath();
    const history = createConversationHistory(createTestConfig(), dbPath);
    const userId = "user1";
    const channelId = "channel1";

    history.add(userId, channelId, { role: "user", content: "Hello" });
    history.add(userId, channelId, { role: "assistant", content: "Hi there!" });

    const messages = history.get(userId, channelId);
    assert.strictEqual(messages.length, 2);
    assert.strictEqual(messages[0].role, "user");
    assert.strictEqual(messages[0].content, "Hello");
    assert.strictEqual(messages[1].role, "assistant");
    assert.strictEqual(messages[1].content, "Hi there!");

    history.close();
  });

  test("clear history", () => {
    const dbPath = createTestDbPath();
    const history = createConversationHistory(createTestConfig(), dbPath);
    const userId = "user1";
    const channelId = "channel1";

    history.add(userId, channelId, { role: "user", content: "Hello" });
    history.clear(userId, channelId);

    const messages = history.get(userId, channelId);
    assert.strictEqual(messages.length, 0);

    history.close();
  });

  test("separate histories per user:channel", () => {
    const dbPath = createTestDbPath();
    const history = createConversationHistory(createTestConfig(), dbPath);

    history.add("user1", "channel1", { role: "user", content: "User1 msg" });
    history.add("user2", "channel1", { role: "user", content: "User2 msg" });
    history.add("user1", "channel2", { role: "user", content: "User1 ch2 msg" });

    const u1c1 = history.get("user1", "channel1");
    const u2c1 = history.get("user2", "channel1");
    const u1c2 = history.get("user1", "channel2");

    assert.strictEqual(u1c1.length, 1);
    assert.strictEqual(u1c1[0].content, "User1 msg");
    assert.strictEqual(u2c1.length, 1);
    assert.strictEqual(u2c1[0].content, "User2 msg");
    assert.strictEqual(u1c2.length, 1);
    assert.strictEqual(u1c2[0].content, "User1 ch2 msg");

    history.close();
  });

  test("trim by maxMessages", () => {
    const dbPath = createTestDbPath();
    const history = createConversationHistory(createTestConfig({ maxMessages: 3 }), dbPath);
    const userId = "user1";
    const channelId = "channel1";

    // Add 5 messages
    for (let i = 1; i <= 5; i++) {
      history.add(userId, channelId, { role: "user", content: `Message ${i}` });
    }

    const messages = history.get(userId, channelId);
    // Should keep only last 3
    assert.strictEqual(messages.length, 3);
    assert.strictEqual(messages[0].content, "Message 3");
    assert.strictEqual(messages[1].content, "Message 4");
    assert.strictEqual(messages[2].content, "Message 5");

    history.close();
  });

  test("trim by maxTokens (rough estimation)", () => {
    // maxTokens = 100 chars / 4 = 25 tokens
    // Each message ~50 chars = ~12 tokens
    // So max 2 messages should fit
    const dbPath = createTestDbPath();
    const history = createConversationHistory(createTestConfig({ openaiMaxTokens: 25 }), dbPath);
    const userId = "user1";
    const channelId = "channel1";

    // Add messages with ~50 chars each
    history.add(userId, channelId, { role: "user", content: "A".repeat(50) });
    history.add(userId, channelId, { role: "assistant", content: "B".repeat(50) });
    history.add(userId, channelId, { role: "user", content: "C".repeat(50) });

    const messages = history.get(userId, channelId);
    // Should trim to fit within token limit (keep at least 1)
    assert.ok(messages.length >= 1 && messages.length <= 2);

    history.close();
  });

  test("persists across instances", () => {
    const dbPath = createTestDbPath();
    // First instance adds messages
    const history1 = createConversationHistory(createTestConfig(), dbPath);
    history1.add("user1", "channel1", { role: "user", content: "Persistent" });
    history1.close();

    // Second instance reads messages
    const history2 = createConversationHistory(createTestConfig(), dbPath);
    const messages = history2.get("user1", "channel1");
    assert.strictEqual(messages.length, 1);
    assert.strictEqual(messages[0].content, "Persistent");
    history2.close();
  });

  test("handles system messages", () => {
    const dbPath = createTestDbPath();
    const history = createConversationHistory(createTestConfig(), dbPath);
    const userId = "user1";
    const channelId = "channel1";

    history.add(userId, channelId, { role: "system", content: "System prompt" });
    history.add(userId, channelId, { role: "user", content: "Hello" });

    const messages = history.get(userId, channelId);
    assert.strictEqual(messages.length, 2);
    assert.strictEqual(messages[0].role, "system");
    assert.strictEqual(messages[0].content, "System prompt");

    history.close();
  });
});