/**
 * Streaming a chat turn, including evidence events and cancellation.
 *
 * `POST /api/chat/stream` answers NDJSON, so the useful unit is the event, not
 * the final string. Atlas reports what it grounded the answer on through
 * `atlas.evidence` and `atlas.no_evidence` events, which is the part a client
 * that only concatenates text throws away.
 *
 * A TURN HAPPENS INSIDE A THREAD, so every example here creates one first and
 * streams against its id. Earlier versions of this file called
 * `client.chat.stream({ message })` with no thread, which built a request the
 * gateway refuses with `422` -- it was wrong in the SDK and wrong here, and
 * the offline suite did not catch either because the test gateway accepted any
 * body it was given.
 */

import { deltaText, Eventium, StreamError, threadIdOf, type ChatEvent } from '@eventium/sdk';

export interface StreamResult {
  text: string;
  evidenceCount: number;
  grounded: boolean | undefined;
  completed: boolean;
}

export async function run(client: Eventium): Promise<StreamResult> {
  const answer: string[] = [];
  const evidence: Array<Record<string, unknown>> = [];
  let grounded: boolean | undefined;

  const thread = await client.chat.threads.create({ title: 'Helios enquiry' });

  const stream = await client.chat.stream({
    message: 'What do you know about project Helios?',
    // `threadIdOf` rather than `thread.id`: the gateway returns the id under
    // `id` on some responses and `thread_id` on others, and neither is
    // guaranteed by the published schema.
    threadId: threadIdOf(thread),
  });

  try {
    for await (const event of stream) {
      switch (event.type) {
        case 'request.accepted':
          console.log('accepted, request_id:', event.request_id);
          break;
        case 'atlas.evidence':
          evidence.push(event.data ?? {});
          grounded = true;
          break;
        case 'atlas.no_evidence':
          // An honest "I have nothing stored about this" is a real answer,
          // and is not an error.
          grounded = false;
          break;
        case 'response.delta':
          answer.push(deltaText(event));
          process.stdout.write(deltaText(event));
          break;
        case 'approval.required':
          // A governed action needs a decision before it runs. The stream
          // stays open; approval happens on the product surface.
          console.log('\n[approval required]', event.data?.approval);
          break;
        case 'done':
          console.log();
          break;
        default:
          break;
      }
    }
  } catch (error) {
    // A 200 status does not mean the turn finished. STREAM_TRUNCATED is
    // resumable; an upstream error may or may not be.
    if (error instanceof StreamError) {
      console.error('\nstream failed:', error.code, 'retryable:', error.retryable);
      if (error.code === 'STREAM_TRUNCATED') {
        console.error('resume with lastEventId =', stream.lastEventId);
      }
    }
    throw error;
  }

  return {
    text: answer.join(''),
    evidenceCount: evidence.length,
    grounded,
    completed: stream.completed,
  };
}

/**
 * Resume an interrupted stream instead of re-running the whole turn.
 *
 * `lastEventId` alone is not enough. `clientRequestId` is the turn's durable
 * execution identity: re-send the SAME value the interrupted turn used, or the
 * server dispatches a SECOND execution rather than re-attaching to the first.
 * That is a silent duplicate run, not a visible error -- it costs a metered
 * unit and produces a second answer nobody asked for. Keep the value from the
 * original call; do not mint a fresh one on reconnect.
 */
export async function resume(
  client: Eventium,
  params: {
    message: string;
    threadId: string;
    lastEventId: string;
    clientRequestId?: string;
  },
): Promise<string> {
  const stream = await client.chat.stream(params);
  return stream.text();
}

/** Cancel from the client side once enough text has arrived. */
export async function stopEarly(
  client: Eventium,
  params: { message: string; threadId?: string; maxChars?: number },
): Promise<string> {
  const threadId = params.threadId ?? threadIdOf(await client.chat.threads.create());
  const stream = await client.chat.stream({ message: params.message, threadId });
  let collected = '';
  for await (const event of stream) {
    collected += deltaText(event);
    if (collected.length >= (params.maxChars ?? 40)) break;
  }
  // completed is false here, and that is the honest reading of a partial
  // answer: it was not finished, it was stopped.
  console.log('completed:', stream.completed);
  return collected;
}

/** Abort from outside the loop, e.g. when a user navigates away. */
export async function withAbortSignal(
  client: Eventium,
  params: { message: string; threadId?: string; signal: AbortSignal },
): Promise<ChatEvent[]> {
  const threadId = params.threadId ?? threadIdOf(await client.chat.threads.create());
  const stream = await client.chat.stream({
    message: params.message,
    threadId,
    signal: params.signal,
  });
  return stream.collect();
}

export async function main(): Promise<void> {
  const client = new Eventium();
  await run(client);
}
