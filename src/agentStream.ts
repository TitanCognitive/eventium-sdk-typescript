/**
 * Server-Sent Events, for the Developer Agent Gateway only.
 *
 * `POST /api/dev/agent/turn` answers `text/event-stream`. `POST
 * /api/chat/stream` answers `application/x-ndjson`. **The two framings cannot
 * share a reader**, and this is the whole reason this file exists beside
 * `streaming.ts` rather than inside it:
 *
 * - An NDJSON reader fed SSE sees `data: {...}` lines, which are not JSON, and
 *   fails on every frame.
 * - An SSE reader fed NDJSON sees lines with no recognisable SSE field, which
 *   is why {@link AgentStreamState.parseFrame} raises on a frame containing no
 *   SSE field at all instead of ignoring it. A bare `{"type":"delta"}` line
 *   splits at its first colon into the field name `{"type"`, and the SSE spec
 *   says to ignore unknown fields — so obeying the spec literally would
 *   silently consume an entire NDJSON stream and yield nothing. Reporting it
 *   is strictly more useful than conforming here.
 *
 * `EventSource` is not an option, as for the chat stream: it only issues GET
 * and cannot send `X-Api-Key`.
 *
 * **`data:` only.** The gateway emits no `event:` and no `id:` field; the
 * event's kind lives inside the JSON payload as `type`. The `id` values that
 * appear *inside* payloads are not SSE event ids.
 *
 * **No resume.** Unlike the chat stream, this route does not accept
 * `Last-Event-ID`. There is no `id:` field to populate one from and no header
 * to send it back in, so an interrupted turn is **re-run, not resumed**. A
 * developer arriving from `ChatStream` will expect resume to transfer; it does
 * not, and `Idempotency-Key` on the request is what makes a retry safe
 * instead.
 *
 * This module deliberately does **not** model the payload into typed fields.
 * The published request and 200 both declare `required` with no properties, so
 * there is no schema, and inventing field names for an unschema'd body is the
 * same mistake as advertising a credential the server refuses.
 *
 * Mirrors `sdk/python/src/eventium/_sse.py`. The frame separators, the
 * terminal set and the no-SSE-field rule are the same in both by intent; if
 * one changes, the other is wrong.
 */

import { APIResponseValidationError, StreamError } from './errors.js';

/** Event `type` values that end a turn. */
export const TERMINAL_AGENT_EVENTS: ReadonlySet<string> = new Set(['turn_end', 'error']);

/** One decoded SSE frame. */
export interface AgentEvent {
  /** The payload's `type`, or `undefined` when the payload is not an object. */
  readonly type?: string;
  /** The decoded `data:` payload, forwarded unchanged. */
  readonly data: unknown;
  /** The raw concatenated `data:` text, before JSON decoding. */
  readonly raw: string;
}

/** Whether this event ends the turn. */
export function isTerminal(event: AgentEvent): boolean {
  return event.type !== undefined && TERMINAL_AGENT_EVENTS.has(event.type);
}

/**
 * Best-effort text of an event, for callers that just want to print a turn.
 *
 * Returns `''` rather than guessing when the payload carries no obvious text
 * field — an empty string is honest about having found nothing, whereas
 * `JSON.stringify` of the whole payload would look like content.
 */
export function agentEventText(event: AgentEvent): string {
  const data = event.data;
  if (typeof data === 'string') return data;
  if (typeof data !== 'object' || data === null) return '';
  const record = data as Record<string, unknown>;
  for (const key of ['text', 'delta', 'content']) {
    const value = record[key];
    if (typeof value === 'string') return value;
  }
  return '';
}

/** Frame separators. The spec allows either, and a proxy may rewrite one. */
const SEPARATORS = ['\r\n\r\n', '\n\n', '\r\r'] as const;

/** Parsing and termination bookkeeping. */
class AgentStreamState {
  sawTerminal = false;
  private buffer = '';

  /** Accumulate `chunk` and return every complete frame in it.
   *
   * Buffering is required because a chunk boundary can land anywhere,
   * including mid-payload; splitting each chunk independently would corrupt
   * exactly the large frames that get split.
   */
  feed(chunk: string): AgentEvent[] {
    this.buffer += chunk;
    const events: AgentEvent[] = [];
    for (;;) {
      let cut = -1;
      let width = 0;
      for (const separator of SEPARATORS) {
        const found = this.buffer.indexOf(separator);
        if (found >= 0 && (cut < 0 || found < cut)) {
          cut = found;
          width = separator.length;
        }
      }
      if (cut < 0) break;
      const frame = this.buffer.slice(0, cut);
      this.buffer = this.buffer.slice(cut + width);
      const event = this.parseFrame(frame);
      if (event !== undefined) events.push(event);
    }
    return events;
  }

  /** Flush a trailing frame that arrived without its final blank line. */
  finish(): AgentEvent[] {
    const rest = this.buffer;
    this.buffer = '';
    if (rest.trim() === '') return [];
    const event = this.parseFrame(rest);
    return event === undefined ? [] : [event];
  }

  observe(event: AgentEvent): void {
    if (isTerminal(event)) this.sawTerminal = true;
  }

  /**
   * A stream that stopped without a terminal event did not finish.
   *
   * The HTTP status is 200 before the first frame exists, so a failure arrives
   * *inside* the stream. A caller that only checks the status reports a failed
   * turn as a success with no content — which is why this throws rather than
   * returning quietly.
   */
  assertComplete(): void {
    if (!this.sawTerminal) {
      throw new StreamError(
        `the agent stream ended without a terminal event (expected one of: ${[
          ...TERMINAL_AGENT_EVENTS,
        ]
          .sort()
          .join(', ')}). The turn did not complete; the 200 status only means the stream opened.`,
      );
    }
  }

  private parseFrame(frame: string): AgentEvent | undefined {
    const dataLines: string[] = [];
    let sawSseField = false;

    for (const line of frame.split(/\r\n|\n|\r/)) {
      if (line === '') continue;
      // A line beginning with ':' is a comment, per spec. Heartbeats use it.
      if (line.startsWith(':')) {
        sawSseField = true;
        continue;
      }
      const colon = line.indexOf(':');
      const name = colon < 0 ? line : line.slice(0, colon);
      let value = colon < 0 ? '' : line.slice(colon + 1);
      // Exactly one leading space is stripped, per spec.
      if (value.startsWith(' ')) value = value.slice(1);

      if (name === 'data') {
        dataLines.push(value);
        sawSseField = true;
      } else if (name === 'event' || name === 'id' || name === 'retry') {
        // The gateway emits none of these today. Accepted so that a server
        // that starts emitting them does not break the client, and recorded
        // as an SSE field so the NDJSON detection below stays correct.
        sawSseField = true;
      }
      // Unknown fields are ignored, per spec — but they do NOT count as
      // having seen an SSE field, which is what makes the check below work.
    }

    if (!sawSseField) {
      throw new APIResponseValidationError(
        `the agent stream produced a frame whose line(s) contained no SSE field. ` +
          `If this came from an NDJSON endpoint, the wrong reader is in use: ` +
          `/api/chat/stream answers application/x-ndjson and needs ChatStream, ` +
          `while /api/dev/agent/turn answers text/event-stream and needs this one. ` +
          `Frame began: ${JSON.stringify(frame.slice(0, 120))}`,
      );
    }

    if (dataLines.length === 0) return undefined; // comment-only keepalive

    // Multiple data: lines in one frame concatenate with newlines, per spec.
    const raw = dataLines.join('\n');
    let data: unknown;
    try {
      data = JSON.parse(raw);
    } catch {
      // Forwarded as text rather than thrown: the payload has no published
      // schema, so a non-JSON data payload is unexpected but not provably
      // invalid, and discarding it would lose the only content there is.
      return { data: raw, raw, type: undefined };
    }
    const type =
      typeof data === 'object' && data !== null && typeof (data as Record<string, unknown>).type === 'string'
        ? ((data as Record<string, unknown>).type as string)
        : undefined;
    return { type, data, raw };
  }
}

/**
 * An async-iterable SSE stream of one governed agent turn.
 *
 * Not a {@link ChatStream}: different framing, no resume. See the module
 * docstring.
 */
export class AgentStream implements AsyncIterable<AgentEvent> {
  private readonly state: AgentStreamState;
  private closed = false;

  constructor(
    private readonly body: ReadableStream<Uint8Array>,
    private readonly onClose?: () => void,
    private readonly strictSequence = true,
  ) {
    this.state = new AgentStreamState();
  }

  async *[Symbol.asyncIterator](): AsyncIterator<AgentEvent> {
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
      if (this.strictSequence) this.state.assertComplete();
    } finally {
      // releaseLock before cancel: cancelling a locked stream throws, and that
      // error would mask whatever actually ended the iteration.
      reader.releaseLock();
      await this.close();
    }
  }

  /** Whether a terminal event was observed. */
  get completed(): boolean {
    return this.state.sawTerminal;
  }

  /**
   * There is no resume on this route, so there is no last event id.
   *
   * Present and always `undefined` on purpose: a developer moving from
   * `ChatStream` looks for this property, and finding it absent reads as an
   * oversight while finding it documented reads as the answer.
   */
  get lastEventId(): undefined {
    return undefined;
  }

  /** Collect the whole turn. Convenience for non-streaming callers. */
  async collect(): Promise<AgentEvent[]> {
    const events: AgentEvent[] = [];
    for await (const event of this) events.push(event);
    return events;
  }

  /** Concatenated text of every event that carried any. */
  async text(): Promise<string> {
    const parts: string[] = [];
    for await (const event of this) parts.push(agentEventText(event));
    return parts.join('');
  }

  /** Close the underlying body. Idempotent, and safe mid-iteration. */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    try {
      await this.body.cancel();
    } catch {
      // The body may already be closed or errored; throwing here would
      // replace a real error with a cleanup one.
    }
    this.onClose?.();
  }
}
