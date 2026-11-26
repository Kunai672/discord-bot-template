import { test, describe, mock } from "node:test";
import assert from "node:assert";
import { makeFlusher, EDIT_THROTTLE_MS } from "./stream-flusher.js";

// Fake discord.js-style message: edit() records calls and resolves async.
interface FakeMessage {
  content: string;
  edit: (content: string) => Promise<FakeMessage>;
}

function createFakeMessage(initial = ""): FakeMessage {
  const msg: FakeMessage = {
    content: initial,
    edit: mock.fn(async (content: string) => {
      // Resolve asynchronously, like a real Discord API call.
      await new Promise((resolve) => setImmediate(resolve));
      msg.content = content;
      return msg;
    }),
  };
  return msg;
}

// Fake session.chat that emits many chunks synchronously (fast stream),
// mirroring how src/index.ts wires the flusher.
interface FakeChatParams {
  messages: unknown[];
  onChunk: (chunk: string) => void;
  onError: (error: Error) => void;
  onComplete: () => void;
}

function createFakeSession(opts: { chunks: string[]; error?: Error }) {
  return {
    chat: mock.fn((params: FakeChatParams) => {
      for (const chunk of opts.chunks) {
        params.onChunk(chunk);
      }
      if (opts.error) {
        params.onError(opts.error);
      } else {
        params.onComplete();
      }
    }),
  };
}

// Wire a flusher exactly like the @mention path in handleMessage (src/index.ts).
function wireMentionPath(
  reply: (content: string) => Promise<FakeMessage>,
  session: ReturnType<typeof createFakeSession>,
  throttleMs?: number,
) {
  let hasError = false;
  const flusher = makeFlusher((content) => reply(content), throttleMs);
  session.chat({
    messages: [],
    onChunk: (chunk) => {
      flusher.appendChunk(chunk);
    },
    onError: (error) => {
      hasError = true;
      flusher.fail(error);
    },
    onComplete: () => {
      if (hasError) return;
      flusher.flush(true);
    },
  });
  return flusher;
}

describe("stream flusher (single message per response)", () => {
  test("regression: rapid chunks -> exactly ONE reply(), N edits, final content = full buffer", async () => {
    const replyMessage = createFakeMessage();
    // reply() resolves asynchronously so concurrent flushes would race on replyMessage.
    const reply = mock.fn(async (content: string) => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      replyMessage.content = content;
      return replyMessage;
    });
    const chunks = Array.from({ length: 50 }, (_, i) => `chunk${i} `);
    const session = createFakeSession({ chunks });
    const flusher = wireMentionPath(reply, session, 0);

    await flusher.idle();

    const expected = chunks.join("");
    assert.strictEqual(reply.mock.callCount(), 1, "exactly one reply() call, got " + reply.mock.callCount());
    assert.strictEqual(replyMessage.content, expected, "final message content equals the full buffer");
    // 50 chunk flushes + 1 forced flush: the first sends, the rest edit the same message.
    assert.strictEqual(replyMessage.edit.mock.callCount(), chunks.length);
    assert.strictEqual(flusher.replyMessage, replyMessage);
    assert.strictEqual(flusher.buffer, expected);
  });

  test("pooled path: rapid chunks -> exactly ONE channel.send() with mentions, edited in place", async () => {
    const sent: FakeMessage[] = [];
    const send = mock.fn(async (content: string) => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      const msg = createFakeMessage(content);
      sent.push(msg);
      return msg;
    });
    const mentions = "<@user1> <@user2>";
    const chunks = Array.from({ length: 30 }, (_, i) => `part${i};`);
    const session = createFakeSession({ chunks });

    let hasError = false;
    const flusher = makeFlusher((content) => send(`${mentions} ${content}`), 0);
    session.chat({
      messages: [],
      onChunk: (chunk) => {
        flusher.appendChunk(chunk);
      },
      onError: (error) => {
        hasError = true;
        flusher.fail(error);
      },
      onComplete: () => {
        if (hasError) return;
        flusher.flush(true);
      },
    });

    await flusher.idle();

    const expected = chunks.join("");
    assert.strictEqual(send.mock.callCount(), 1, "exactly one channel.send() call");
    assert.strictEqual(sent.length, 1, "exactly one message object created");
    // The first (and only) send carries the mentions, like the original code.
    assert.strictEqual(send.mock.calls[0].arguments[0], `${mentions} ${expected}`);
    assert.ok(sent[0].edit.mock.callCount() > 0, "subsequent chunks edit the same message");
    // Edits replace the content with the buffer (mentions only on first send,
    // same as before the fix); the final edit applies the full buffer.
    assert.strictEqual(sent[0].content, expected);
  });

  test("mid-stream error appends to the SAME message (still only one send)", async () => {
    const replyMessage = createFakeMessage();
    const reply = mock.fn(async (content: string) => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      replyMessage.content = content;
      return replyMessage;
    });
    const chunks = ["Hello", ", ", "world"];
    const session = createFakeSession({ chunks, error: new Error("boom") });
    const flusher = wireMentionPath(reply, session, 0);

    await flusher.idle();

    assert.strictEqual(reply.mock.callCount(), 1, "error path must not send a second message");
    assert.strictEqual(replyMessage.content, "Hello, world\n\n❌ Error: boom");
  });

  test("error before any chunk sends exactly one error message", async () => {
    const replyMessage = createFakeMessage();
    const reply = mock.fn(async (content: string) => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      replyMessage.content = content;
      return replyMessage;
    });
    const session = createFakeSession({ chunks: [], error: new Error("early failure") });
    const flusher = wireMentionPath(reply, session, 0);

    await flusher.idle();

    assert.strictEqual(reply.mock.callCount(), 1);
    assert.strictEqual(replyMessage.content, "❌ Error: early failure");
  });

  test("default 1500ms throttle still skips rapid edits; forced flush applies the full buffer", async () => {
    assert.strictEqual(EDIT_THROTTLE_MS, 1500);
    const replyMessage = createFakeMessage();
    const reply = mock.fn(async (content: string) => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      replyMessage.content = content;
      return replyMessage;
    });
    const chunks = Array.from({ length: 10 }, (_, i) => `x${i}`);
    const session = createFakeSession({ chunks });
    // default throttle (1500ms) - rapid chunks must not each edit
    const flusher = wireMentionPath(reply, session);

    await flusher.idle();

    const expected = chunks.join("");
    assert.strictEqual(reply.mock.callCount(), 1, "exactly one reply() call");
    // Only the first (unthrottled, lastEdit=0) flush sends and the final forced
    // flush edits; all rapid intermediate flushes are throttled away.
    assert.strictEqual(replyMessage.edit.mock.callCount(), 1);
    assert.strictEqual(replyMessage.content, expected, "forced flush applies the full buffer");
  });
});
