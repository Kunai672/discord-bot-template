# bot-template v1 Implementation Plan

## Overview
Implement 6 changes as specified in the launch brief, with phased commits.

---

## Change 1: .gitignore - Add .env and data/

**Files to change:**
- `.gitignore` - Add `.env` and `data/` entries

**Verification:**
- `git status --ignored` shows `.env` ignored and `.env.example` still tracked

---

## Change 2: README.md - Fix clone URL

**Files to change:**
- `README.md` line ~15: Replace `git clone <your-repo-url>` with `git clone https://github.com/Kunai672/discord-bot-template`

**Verification:**
- `grep` README for the exact clone URL

---

## Change 3: README.md - Remove "Extending" section

**Files to change:**
- `README.md` - Delete entire "## Extending" section (~line 120 to next `##` or EOF)

**Verification:**
- `grep` README - no "Extending" heading present

---

## Change 4: Persistence - SQLite-backed ConversationHistory

**Files to change:**
- `package.json` - Update `engines.node` to `">=22.5"`
- `src/config.ts` - No changes needed (but verify)
- **NEW**: `src/history-db.ts` - SQLite-backed implementation of ConversationHistory interface
- `src/conversation-history.ts` - Replace with wrapper/delegation to history-db.ts, OR rewrite entirely
- `src/index.ts` - Import from new module (same interface)
- `.env.example` - Document DATA dir if relevant

**Interface to preserve (from conversation-history.ts):**
```typescript
export interface HistoryMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export class ConversationHistory {
  constructor(config: Config)
  add(userId: string, channelId: string, message: HistoryMessage): void
  get(userId: string, channelId: string): HistoryMessage[]
  clear(userId: string, channelId: string): void
}

export function createConversationHistory(config: Config): ConversationHistory
```

**SQLite schema:**
- Table: `messages`
- Columns: `id INTEGER PRIMARY KEY AUTOINCREMENT`, `key TEXT`, `role TEXT`, `content TEXT`, `ts INTEGER`
- Key format: `"userId:channelId"` (same as current)

**Implementation approach:**
- Use `node:sqlite` (DatabaseSync) - available in Node 22.5+
- Load-on-read with write-through caching, OR fully in-memory cache with periodic flush
- Keep same trimming logic (maxMessages, maxTokens)
- DB file at `data/bot.db` (directory `data/` gitignored)

**Verification:**
- `npm run build` exits 0
- Quick smoke test: `node -e` open data/bot.db with node:sqlite in /tmp, exercise add/get/clear

---

## Change 5: Memory - maxMessages env var

**Files to change:**
- `src/config.ts` - Add `maxMessages` to Config interface, read from `MAX_MESSAGES` env var (default 20)
- `src/conversation-history.ts` (or `src/history-db.ts`) - Use `config.maxMessages` instead of hardcoded 20
- `.env.example` - Document `MAX_MESSAGES` with default 20

**Verification:**
- `grep config.ts` for MAX_MESSAGES
- `.env.example` contains MAX_MESSAGES documentation

---

## Change 6: Owner gate + Pooling

### 6a: Owner gate - make optional
**Files to change:**
- `src/index.ts` - Change `isOwner` check to: `if (config.ownerId !== undefined && !isOwner(message.author.id)) return;`
- Keep `isOwner` helper function

### 6b: Pooling for dedicated channel only
**Files to change:**
- `src/index.ts` - Implement pooling logic:
  - Per-key pool `Map<"userId:channelId", { messages: HistoryMessage[], timer }>`
  - On each message in dedicated channel (`config.channelId && message.channelId === config.channelId`):
    - Add user message to history + pool
    - Reset 15s timer
    - When timer fires:
      - Take pooled user messages
      - Build ONE chat request with conversation history (`history.get`)
      - Send ONE `session.chat` call
      - Reply once to channel mentioning involved users (`<@id>`)
      - Streaming as today
      - On complete, add ONE assistant message to history
  - @mentions outside dedicated channel: unchanged immediate behavior
  - Keep existing per-user rate limiter applied per pooled request (per user)
  - Typing indicator once per pooled batch

**Verification:**
- Owner unset → bot answers non-owner mentions
- Pooling: two messages in dedicated channel within 15s → single reply mentioning both users

---

## Verification Gates (G1, G2, G3)

### G1 (Build & Test)
- `npm run build` (tsc) exits 0
- `npm test` passes (extend/add tests for sqlite history and pooling logic with temp db in /tmp)
- `npm ls` unchanged (no new deps)

### G2 (Code)
- `.gitignore` contains `.env` and `data/`
- README has exact clone URL, no "Extending" heading
- `config.ts` has MAX_MESSAGES
- `node --check` via tsc build
- Smoke test: open data/bot.db with node:sqlite in /tmp, exercise add/get/clear

### G3 (Manual Checklist)
- Copy `.env.example` to `.env`, fill test values
- `npm run dev` boots without DISCORD_TOKEN errors only after env set
- Owner unset → bot answers non-owner mentions
- Pooling: two messages in dedicated channel within 15s → single reply mentioning both users

---

## Commit Strategy
1. Commit 1: `.gitignore` + `README.md` changes (items 1-3)
2. Commit 2: `package.json` engines + SQLite persistence (item 4)
3. Commit 3: `MAX_MESSAGES` config + history integration (item 5)
4. Commit 4: Owner gate + pooling logic (item 6)

---

## Follow-ups
- Add tests for SQLite history and pooling logic
- Verify no memory leaks in pooling timers
- Ensure rate limiter works correctly with pooled requests

---

# bot-template v2 Plan: single-message streaming replies

## Root cause
In `src/index.ts`, both `flush()` closures (the pooled `processPool` path ~line 93 and
the immediate `@mention` path in `handleMessage` ~line 214) are `async` and invoked per
chunk via `void flush()`. The throttle check plus the `lastEdit`/`replyMessage` updates
only happen AFTER the awaited `channel.send()`/`message.reply()` resolves, so rapid
chunks run concurrent flushes that all observe `replyMessage === null` and each send a
NEW message (`message.reply()` / `channel.send()`), producing multiple bot messages per
response instead of editing the one sent message.

## Fix (exact)
Serialize flushes on a promise chain so exactly ONE message is sent per response and all
later chunks edit it:
- New shared helper `makeFlusher(sendInitial, throttleMs = 1500)` in
  `src/stream-flusher.ts`. It owns `buffer`, `lastEdit`, `replyMessage` and a
  `chain: Promise<void>`; `flush(force?)` enqueues onto the chain, so `replyMessage` is
  assigned before any queued flush can run and no concurrent caller can observe null.
  `appendChunk(chunk)` appends + schedules a flush; `fail(error)` appends the error to
  the SAME message (also serialized); `idle()` exposes the chain for tests.
- Both call sites in `src/index.ts` use it with identical behavior: pooled path
  `sendInitial = (content) => channel.send(`${mentions} ${content}`)`, mention path
  `sendInitial = (content) => message.reply(content)`. `onChunk` -> `appendChunk`,
  `onComplete` -> `flush(true)`, `onError` -> `fail(error)`.
- No other behavior change: throttle stays 1500ms, pooling window, mentions, history
  handling all unchanged.

## Verification
- G1 (Build): `npm run build` (tsc) exits 0; `npm test` passes, including a NEW
  regression test in `src/stream-flusher.test.ts`: fake `session.chat` emits 50 chunks
  synchronously with a fake message whose `reply()` resolves asynchronously -> assert
  exactly ONE reply/send call, N edit calls on that same message, and final content
  equals the full buffer; plus pooled `channel.send` path, mid-stream error appended to
  the SAME message, and default-throttle behavior. The mirrored copy in
  `src/pooling.test.ts` now uses the shared helper too. Scratch only under /tmp, cleaned.
- G2 (Code): grep shows both flush sites in `src/index.ts` go through the serialized
  `makeFlusher` chain; `node --check` via the tsc build.
- G3 (Manual checklist for the captain): with a test endpoint, stream a long response -
  exactly one bot message appears and grows via edits; an error mid-stream appends the
  error to the SAME message.

## Follow-ups
- Consider exporting `handleMessage`/`processPool` from a side-effect-free module so
  integration tests can target the real wiring instead of the mirrored copy in
  `pooling.test.ts`.
- Consider recording stream errors in the persisted history entry.