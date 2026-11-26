import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import type { Config } from "./config.js";

export interface HistoryMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

/** SQLite-backed conversation history store, keyed by "userId:channelId". */
export class ConversationHistory {
  private db: DatabaseSync;
  private readonly maxTokens: number;
  private readonly maxMessages: number;

  constructor(config: Config, dbPath?: string) {
    // Rough token estimation: ~4 chars per token
    this.maxTokens = config.openaiMaxTokens ?? 4096;
    this.maxMessages = config.maxMessages ?? 20;

    const resolvedDbPath = dbPath ?? "data/bot.db";
    mkdirSync(dirname(fileURLToPath(new URL(resolvedDbPath, import.meta.url))), { recursive: true });

    this.db = new DatabaseSync(resolvedDbPath);
    this.initSchema();
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        key TEXT NOT NULL,
        role TEXT NOT NULL,
        content TEXT NOT NULL,
        ts INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_messages_key_ts ON messages(key, ts);
    `);
  }

  /** Get the history key for a user/channel pair. */
  private getKey(userId: string, channelId: string): string {
    return `${userId}:${channelId}`;
  }

  /** Add a message to history. */
  add(userId: string, channelId: string, message: HistoryMessage): void {
    const key = this.getKey(userId, channelId);
    const ts = Date.now();

    this.db.prepare(
      "INSERT INTO messages (key, role, content, ts) VALUES (?, ?, ?, ?)"
    ).run(key, message.role, message.content, ts);

    this.trimHistory(key);
  }

  /** Get history for a user/channel pair. */
  get(userId: string, channelId: string): HistoryMessage[] {
    const key = this.getKey(userId, channelId);
    const rows = this.db.prepare(
      "SELECT role, content FROM messages WHERE key = ? ORDER BY ts ASC"
    ).all(key) as Array<{ role: string; content: string }>;

    return rows.map((row) => ({
      role: row.role as "system" | "user" | "assistant",
      content: row.content,
    }));
  }

  /** Clear history for a user/channel pair. */
  clear(userId: string, channelId: string): void {
    const key = this.getKey(userId, channelId);
    this.db.prepare("DELETE FROM messages WHERE key = ?").run(key);
  }

  /** Trim history to stay within token/message limits. */
  private trimHistory(key: string): void {
    // First, trim by message count - delete oldest messages beyond maxMessages
    const countResult = this.db.prepare(
      "SELECT COUNT(*) as cnt FROM messages WHERE key = ?"
    ).get(key) as { cnt: number };

    if (countResult.cnt > this.maxMessages) {
      const toDelete = countResult.cnt - this.maxMessages;
      this.db.prepare(
        "DELETE FROM messages WHERE key = ? AND id IN (SELECT id FROM messages WHERE key = ? ORDER BY ts ASC LIMIT ?)"
      ).run(key, key, toDelete);
    }

    // Then, trim by estimated token count (rough approximation)
    // We need to iterate from oldest and remove until under token limit
    let totalChars = 0;
    const rows = this.db.prepare(
      "SELECT id, content FROM messages WHERE key = ? ORDER BY ts ASC"
    ).all(key) as Array<{ id: number; content: string }>;

    for (const row of rows) {
      totalChars += row.content.length;
    }

    let estimatedTokens = totalChars / 4;

    for (const row of rows) {
      if (estimatedTokens <= this.maxTokens) break;
      if (rows.length <= 1) break; // Keep at least 1 message

      this.db.prepare("DELETE FROM messages WHERE id = ?").run(row.id);
      estimatedTokens -= row.content.length / 4;
    }
  }

  /** Close the database connection. */
  close(): void {
    this.db.close();
  }
}

/** Create a conversation history instance. */
export function createConversationHistory(config: Config, dbPath?: string): ConversationHistory {
  return new ConversationHistory(config, dbPath);
}