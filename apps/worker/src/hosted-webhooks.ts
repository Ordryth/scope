import { createDatabase } from '@scope/db';
import { requiredEnv } from '@scope/shared';
import { deliverWebhooks } from './webhooks.js';
const database = createDatabase(requiredEnv('DATABASE_URL'));
let stop = false;
process.on('SIGTERM', () => {
  stop = true;
});
process.on('SIGINT', () => {
  stop = true;
});
try {
  while (!stop) {
    try {
      await deliverWebhooks(database.db);
    } catch {
      console.error('Webhook dispatch deferred');
    }
    if (!stop) await new Promise((resolve) => setTimeout(resolve, 1000));
  }
} finally {
  await database.close();
}
