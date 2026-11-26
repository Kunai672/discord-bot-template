import type { Config } from "./config.js";
import { ConversationHistory, createConversationHistory as createDbHistory } from "./history-db.js";

export interface HistoryMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

// Re-export the SQLite-backed implementation
export { ConversationHistory, createDbHistory as createConversationHistory };