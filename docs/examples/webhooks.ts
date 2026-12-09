/**
 * Registering a webhook endpoint, sending a test delivery, inspecting results.
 *
 * **Signature verification is not in this SDK**, and that is deliberate. The
 * published contract does not define the signing header, the algorithm or how
 * the secret is distributed, and a verifier written against a guess would
 * either reject valid deliveries or accept forged ones. See contract
 * dependency CD-6 in the support matrix.
 */

import { Eventium } from '@eventium/sdk';

export async function run(
  client: Eventium,
  params: { receiverUrl?: string } = {},
): Promise<{ registered: boolean; deliveries: number }> {
  const receiverUrl = params.receiverUrl ?? 'https://example.test/eventium-hook';

  const catalogue = await client.webhooks.eventTypes();
  const available = catalogue.map((entry) => entry.type).filter((t): t is string => Boolean(t));
  console.log('subscribable events:', available);

  // Subscribe to something that exists. Asking for an unknown event type is a
  // 400, and guessing a name is how an integration ships broken.
  let wanted = ['chat.completed', 'webhook.test'].filter((name) => available.includes(name));
  if (wanted.length === 0) wanted = available.slice(0, 1);
  if (wanted.length === 0) {
    console.log('the catalogue is empty; nothing to subscribe to');
    return { registered: false, deliveries: 0 };
  }

  const endpoint = await client.webhooks.endpoints.create({
    url: receiverUrl,
    events: wanted,
    description: 'SDK example endpoint',
  });
  const endpointId = endpoint.id ?? endpoint.endpoint_id;
  if (!endpointId) throw new Error('the gateway returned an endpoint with no id');
  console.log('registered endpoint:', endpointId, '->', endpoint.url);

  try {
    // A real signed delivery from the gateway, which is the only way to test a
    // receiver's verification against a genuine payload.
    const result = await client.webhooks.sendTest({
      eventType: 'webhook.test',
      data: { hello: 'world' },
      endpointId,
    });
    console.log('test queued:', result.queued);

    const deliveries = await client.webhooks.deliveries({ limit: 10 });
    for (const delivery of deliveries) {
      console.log(
        '  delivery',
        delivery.id,
        delivery.event_type,
        delivery.status,
        'http',
        delivery.response_status,
      );
    }

    // Deactivate rather than hard-delete: the soft form is reversible and the
    // contract offers no way back from the hard one.
    await client.webhooks.endpoints.update(endpointId, { active: false });
    return { registered: true, deliveries: deliveries.length };
  } finally {
    await client.webhooks.endpoints.delete(endpointId);
    console.log('cleaned up endpoint:', endpointId);
  }
}

export async function main(): Promise<void> {
  const client = new Eventium();
  console.log(await run(client, { receiverUrl: process.env.RECEIVER_URL }));
}
