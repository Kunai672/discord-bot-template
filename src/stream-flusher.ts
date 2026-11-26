/**
 * Serialized streaming flusher.
 *
 * Guarantees exactly ONE message is sent per response: flushes run one at a
 * time on a promise chain, and `replyMessage` is assigned before any queued
 * flush can run, so rapid chunks can never each observe `replyMessage === null`
 * and send duplicate messages. All later chunks edit the one sent message.
 */

/** Minimal structural type satisfied by discord.js `Message`. */
export interface EditableMessage {
  edit(content: string): Promise<unknown>;
}

/** Default throttle between edits while streaming (ms). */
export const EDIT_THROTTLE_MS = 1500;

export interface StreamFlusher<M extends EditableMessage> {
  /** Append a streamed chunk and schedule a throttled flush. */
  appendChunk(chunk: string): void;
  /**
   * Schedule a flush of the buffer. Serialized: only one flush runs at a time.
   * `force` bypasses the edit throttle (used on completion).
   */
  flush(force?: boolean): void;
  /** Append an error notice to the SAME message (sends one if none exists yet). */
  fail(error: Error): void;
  /** Current accumulated buffer. */
  readonly buffer: string;
  /** The single sent message, once the first flush has resolved. */
  readonly replyMessage: M | null;
  /** Resolves once every queued flush has settled (await hook for tests). */
  idle(): Promise<void>;
}

/**
 * Create a serialized flusher.
 *
 * @param sendInitial sends the first message with the given content and
 *   resolves to the sent message (e.g. `message.reply` or a channel send).
 * @param throttleMs minimum ms between sends/edits unless forced (default 1500).
 */
export function makeFlusher<M extends EditableMessage>(
  sendInitial: (content: string) => Promise<M>,
  throttleMs: number = EDIT_THROTTLE_MS,
): StreamFlusher<M> {
  let buffer = "";
  let lastEdit = 0;
  let replyMessage: M | null = null;
  let chain: Promise<void> = Promise.resolve();

  const flush = (force = false): void => {
    chain = chain.then(async () => {
      const now = Date.now();
      if (!force && now - lastEdit < throttleMs) return;
      if (!buffer) return;
      try {
        if (replyMessage) {
          await replyMessage.edit(buffer);
        } else {
          replyMessage = await sendInitial(buffer);
        }
        lastEdit = now;
      } catch {
        // Swallow send/edit errors; the next chunk retries via the chain.
      }
    });
  };

  return {
    appendChunk(chunk: string): void {
      buffer += chunk;
      flush();
    },
    flush,
    fail(error: Error): void {
      const errorMsg = `❌ Error: ${error.message}`;
      chain = chain.then(async () => {
        try {
          if (replyMessage) {
            await replyMessage.edit(buffer + "\n\n" + errorMsg);
          } else {
            replyMessage = await sendInitial(errorMsg);
          }
        } catch {
          // Ignore
        }
      });
    },
    get buffer() {
      return buffer;
    },
    get replyMessage() {
      return replyMessage;
    },
    idle(): Promise<void> {
      return chain;
    },
  };
}
