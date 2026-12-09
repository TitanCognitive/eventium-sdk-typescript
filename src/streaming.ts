/**
 * NDJSON event streams.
 *
 * `POST /api/chat/stream` answers `application/x-ndjson`: one
 * `eventium.chat.event.v1` object per line, in `sequence` order, ending with a
 * `done` event. It is **not** Server-Sent Events, so there is no `data:`
 * prefix and no SSE framing — a client written against `EventSource` reads the
 * whole body as one unparseable blob. (`EventSource` could not be used anyway:
 * it only issues GET requests and cannot send an `X-Api-Key` header.)
 *
 * Two properties of this transport shape the design:
 *
 * - The HTTP status is 200 before the first event exists, so a failure arrives
 *   *inside* the stream as an `error` event. A client that only checks the
 *   status reports a failed turn as a success with no content.
 * - The gateway accepts `Last-Event-ID` on the request, so an interrupted
 *   stream can be resumed instead of re-running the whole turn.
 *   {@link ChatStream.lastEventId} is what you hand back to resume.
 */

import { APIResponseValidationError, StreamError } from './errors.js';
import { TERMINAL_CHAT_EVENTS, deltaText, type ChatEvent } from './types.js';

/** Parsing and termination bookkeeping. */
class StreamState {
  lastEventId?: string;
  lastSequence?: number;
  requestId?: string;
  sawTerminal = false;
  private buffer = '';

  constructor(private readonly strictSequence: boolean) {}

  /**
   * Accumulate `chunk` and return every complete event in it.
   *
   * Buffering is needed because a chunk boundary can land anywhere, including
   * mid-object; splitting each chunk on newlines independently would corrupt
   * exactly the large events that get split.
   *
   * Parsing deliberately does not *interpret* what it produces — a transport
   * may deliver the whole response in one chunk, so if termination and error
   * detection happened here, a consumer that stopped at the second of five
   * events would still be told the stream completed. {@link observe} runs per
   * event as it is yielded.
   */
  feed(chunk: string): ChatEvent[] {
    this.buffer += chunk;
    const events: ChatEvent[] = [];
    for (;;) {
      const newline = this.buffer.indexOf('\n');
      if (newline < 0) break;
      const line = this.buffer.slice(0, newline);
      this.buffer = this.buffer.slice(newline + 1);
      const event = this.parseLine(line);
      if (event) events.push(event);
    }
    return events;
  }

  /** Flush a final line that arrived without a trailing newline. */
  finish(): ChatEvent[] {
    const remainder = this.buffer;
    this.buffer = '';
    const event = this.parseLine(remainder);
    return event ? [event] : [];
  }

  private parseLine(line: string): ChatEvent | undefined {
    const text = line.trim();
    if (!text) return undefined;
    let payload: unknown;
    try {
      payload = JSON.parse(text);
    } catch (cause) {
      throw new APIResponseValidationError(
        `chat stream produced a line that is not JSON: ${String(cause)}`,
        text.slice(0, 500),
      );
    }
    if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
      throw new APIResponseValidationError(
        'chat stream produced a line that is not a JSON object',
        text.slice(0, 500),
      );
    }
    return payload as ChatEvent;
  }

  /** Record one event as consumed, and throw if it is a failure. */
  observe(event: ChatEvent): void {
    if (event.event_id) this.lastEventId = event.event_id;
    if (event.request_id && !this.requestId) this.requestId = event.request_id;
    if (typeof event.sequence === 'number') {
      if (
        this.strictSequence &&
        this.lastSequence !== undefined &&
        event.sequence <= this.lastSequence
      ) {
        throw new StreamError(
          `chat stream events arrived out of order: sequence ${event.sequence} ` +
            `followed ${this.lastSequence}`,
          { code: 'STREAM_OUT_OF_ORDER', requestId: this.requestId ?? '' },
        );
      }
      this.lastSequence = event.sequence;
    }
    if (event.type && TERMINAL_CHAT_EVENTS.has(event.type)) this.sawTerminal = true;
    if (event.type === 'error') {
      const data = event.data ?? {};
      throw new StreamError(
        typeof data.message === 'string' ? data.message : 'chat stream reported an error',
        {
          code: typeof data.code === 'string' ? data.code : 'STREAM_ERROR',
          requestId: event.request_id ?? this.requestId ?? '',
          details: data,
          retryable: data.retryable === true,
        },
      );
    }
  }

  assertComplete(): void {
    if (this.sawTerminal) return;
    throw new StreamError(
      'chat stream ended without a terminal event; the turn may be incomplete. ' +
        `Resume with lastEventId=${JSON.stringify(this.lastEventId ?? null)}`,
      { code: 'STREAM_TRUNCATED', requestId: this.requestId ?? '', retryable: true },
    );
  }
}

/**
 * An async-iterable stream of {@link ChatEvent}s.
 *
 * ```ts
 * const stream = await client.chat.stream({ message: 'Hello' });
 * for await (const event of stream) {
 *   process.stdout.write(event.type === 'response.delta' ? deltaText(event) : '');
 *   if (enoughAlready) break;   // cancels: the body is closed on exit
 * }
 * console.log(stream.completed);
 * ```
 *
 * Breaking out of the loop closes the response body, which is how a turn is
 * cancelled from the client side. {@link completed} then reports `false`, so a
 * partial read is never mistaken for a finished one.
 */
export class ChatStream implements AsyncIterable<ChatEvent> {
  private readonly state: StreamState;
  private closed = false;

  constructor(
    private readonly body: ReadableStream<Uint8Array>,
    private readonly onClose?: () => void,
    strictSequence = true,
  ) {
    this.state = new StreamState(strictSequence);
  }

  async *[Symbol.asyncIterator](): AsyncIterator<ChatEvent> {
    const reader = this.body.getReader();
    const decoder = new TextDecoder();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        for (const event of this.state.feed(decoder.decode(value, { stream: true }))) {
          this.state.observe(event);
          yield event;
        }
      }
      for (const event of this.state.feed(decoder.decode())) {
        this.state.observe(event);
        yield event;
      }
      for (const event of this.state.finish()) {
        this.state.observe(event);
        yield event;
      }
      this.state.assertComplete();
    } finally {
      // releaseLock before cancel: cancelling a locked stream throws, and
      // that error would mask whatever actually ended the iteration.
      reader.releaseLock();
      await this.close();
    }
  }

  /** The newest `event_id` seen; pass it as `lastEventId` to resume. */
  get lastEventId(): string | undefined {
    return this.state.lastEventId;
  }

  get requestId(): string | undefined {
    return this.state.requestId;
  }

  /** Whether a terminal event was observed. */
  get completed(): boolean {
    return this.state.sawTerminal;
  }

  /** Close the underlying body. Idempotent, and safe to call mid-iteration. */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    try {
      await this.body.cancel();
    } catch {
      // The body may already be closed or errored; nothing useful to do, and
      // throwing here would replace a real error with a cleanup one.
    }
    this.onClose?.();
  }

  /**
   * Consume the stream and return the concatenated assistant text.
   *
   * Still throws on an in-stream error or a truncated stream, so it is not a
   * way to ignore failures.
   */
  async text(): Promise<string> {
    let out = '';
    for await (const event of this) out += deltaText(event);
    return out;
  }

  /** Collect every event. Bounded by the stream itself, not by this method. */
  async collect(): Promise<ChatEvent[]> {
    const events: ChatEvent[] = [];
    for await (const event of this) events.push(event);
    return events;
  }
}
