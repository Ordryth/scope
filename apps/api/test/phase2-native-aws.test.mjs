import { EC2Client, RunInstancesCommand } from '@aws-sdk/client-ec2';
import { expect, test, vi } from 'vitest';
import { awsNotebooks } from '../dist/services/aws-notebooks.js';

test('EC2 uses the same persisted client token and deadline on create retries', async () => {
  const send = vi.spyOn(EC2Client.prototype, 'send').mockResolvedValue({ Instances: [{ InstanceId: 'i-abcd' }] });
  const session = '3aa08bf3-b0bc-47ba-b55a-11e94da4ab6e';
  const deadline = new Date('2027-01-01T00:30:00Z');
  const connection = { region: 'us-east-1', roleArn: 'arn:aws:iam::111111111111:role/scope-fixture',
    externalId: 'workspace', launchTemplateId: 'lt-abcd', launchTemplateVersion: '1', deadlineShutdown: true };
  try {
    await awsNotebooks.launch(connection, session, 'g5.xlarge', deadline);
    await awsNotebooks.launch(connection, session, 'g5.xlarge', deadline);
    const [first, second] = send.mock.calls.map(([command]) => {
      expect(command).toBeInstanceOf(RunInstancesCommand);
      return command.input;
    });
    expect(first).toEqual(second);
    expect(first.ClientToken).toBe(session);
    expect(first.TagSpecifications[0].Tags).toContainEqual({ Key: 'scope-expiry', Value: String(deadline.getTime() / 1000) });
  } finally {
    send.mockRestore();
  }
});
