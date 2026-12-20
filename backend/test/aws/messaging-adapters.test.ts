// backend/test/aws/messaging-adapters.test.ts: tests of the Amazon SES and SNS adapters
//
// Description:
// Exercises SesMailSender and SnsEventPublisher with fake SDK clients. Checks
// that the commands are sent with the caller's abort signal and that provider
// failures become infrastructure errors without the provider's message.
// Connects to neither AWS nor any real credentials.
//
// Author: id774 (More info: https://id774.net)
// Source Code: https://github.com/id774/spa-reference
// License: The GPL version 3, or LGPL version 3 (Dual License).
// Contact: idnanashi@gmail.com
//
// Running the tests:
//     Run the whole backend suite:
//         npm run test -w @spa-ref/backend
//
//     Run this file:
//         npm run test -w @spa-ref/backend -- test/aws/messaging-adapters.test.ts
//
// Test Cases:
//     - Commands sent with the caller's abort signal
//     - Translation of provider errors
//
// Requirements:
// - Node.js 24 or later
// - TypeScript 5.9.3
// - See backend/package.json for workspace dependencies
// - @aws-sdk/client-sesv2
// - @aws-sdk/client-sns
//
// Version History:
// v1.0 2026-12-20
//      Initial release.

import { SendEmailCommand, type SESv2Client } from '@aws-sdk/client-sesv2';
import { PublishCommand, type SNSClient } from '@aws-sdk/client-sns';
import { describe, expect, it } from 'vitest';
import { InfrastructureError } from '../../src/common/errors.js';
import { SesMailSender } from '../../src/infrastructure/aws/ses/ses-mail-sender.js';
import { SnsEventPublisher } from '../../src/infrastructure/aws/sns/sns-event-publisher.js';

interface SentCommand {
  command: unknown;
  signal: AbortSignal | undefined;
}

function fakeClient(failure?: Error) {
  const sent: SentCommand[] = [];
  const client = {
    send: async (command: unknown, options?: { abortSignal?: AbortSignal }) => {
      sent.push({ command, signal: options?.abortSignal });
      if (failure !== undefined) throw failure;
      return {};
    },
  };
  return { client, sent };
}

function providerError(name: string): Error {
  const error = new Error('provider detail');
  error.name = name;
  return error;
}

const mail = { to: 'approver@example.com', subject: 'Subject', text: 'Body' };
const event = { eventType: 'REQUEST_SUBMITTED', body: '{"eventId":"e-1"}' };

describe('SesMailSender', () => {
  it('sends the email with the caller abort signal', async () => {
    const { client, sent } = fakeClient();
    const signal = new AbortController().signal;
    await new SesMailSender(client as unknown as SESv2Client, 'noreply@example.com').send(mail, {
      signal,
    });
    expect(sent).toHaveLength(1);
    expect(sent[0]?.command).toBeInstanceOf(SendEmailCommand);
    expect(sent[0]?.signal).toBe(signal);
  });

  it('translates a provider error without its message', async () => {
    const failure = providerError('MessageRejected');
    const { client } = fakeClient(failure);
    const error = await new SesMailSender(client as unknown as SESv2Client, 'noreply@example.com')
      .send(mail, { signal: new AbortController().signal })
      .then(
        () => undefined,
        (reason: unknown) => reason,
      );
    expect(error).toBeInstanceOf(InfrastructureError);
    expect((error as Error).message).toBe('SES SendEmail failed: MessageRejected');
    expect((error as Error).cause).toBe(failure);
  });
});

describe('SnsEventPublisher', () => {
  it('publishes the event with the caller abort signal', async () => {
    const { client, sent } = fakeClient();
    const signal = new AbortController().signal;
    await new SnsEventPublisher(
      client as unknown as SNSClient,
      'arn:aws:sns:ap-northeast-1:111111111111:topic',
    ).publish(event, { signal });
    expect(sent).toHaveLength(1);
    expect(sent[0]?.command).toBeInstanceOf(PublishCommand);
    expect(sent[0]?.signal).toBe(signal);
  });

  it('translates a provider error without its message', async () => {
    const failure = providerError('AuthorizationErrorException');
    const { client } = fakeClient(failure);
    const error = await new SnsEventPublisher(
      client as unknown as SNSClient,
      'arn:aws:sns:ap-northeast-1:111111111111:topic',
    )
      .publish(event, { signal: new AbortController().signal })
      .then(
        () => undefined,
        (reason: unknown) => reason,
      );
    expect(error).toBeInstanceOf(InfrastructureError);
    expect((error as Error).message).toBe('SNS Publish failed: AuthorizationErrorException');
    expect((error as Error).cause).toBe(failure);
  });
});
