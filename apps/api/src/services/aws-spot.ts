import { EC2Client, paginateDescribeSpotPriceHistory, type SpotPrice, type _InstanceType } from '@aws-sdk/client-ec2';
import { DescribeTasksCommand, ECSClient, type ECSClientConfig } from '@aws-sdk/client-ecs';
import type { JobDetail } from '@aws-sdk/client-batch';

async function history(client: EC2Client, types: string[], start: Date, end?: Date, zone?: string) {
  const rows: SpotPrice[] = [];
  for await (const page of paginateDescribeSpotPriceHistory({ client }, {
    InstanceTypes: types as _InstanceType[], ProductDescriptions: ['Linux/UNIX'],
    StartTime: start, EndTime: end, AvailabilityZone: zone,
  })) rows.push(...(page.SpotPriceHistory ?? []));
  return rows;
}

/** Highest current zonal USD price per instance-hour for regional planning. */
export async function regionalSpotPrices(client: EC2Client, types: string[]) {
  const result = new Map<string, number>();
  const now = new Date();
  for (let i = 0; i < types.length; i += 100) {
    const latest = new Map<string, { type: string; time: number; price: number }>();
    for (const row of await history(client, types.slice(i, i + 100), now)) {
      const type = row.InstanceType, time = row.Timestamp?.getTime(), price = Number(row.SpotPrice);
      if (!type || !row.AvailabilityZone || time === undefined || !Number.isFinite(price) || price <= 0) continue;
      const key = type + '/' + row.AvailabilityZone;
      if (time > (latest.get(key)?.time ?? -1)) latest.set(key, { type, price, time });
    }
    for (const row of latest.values()) result.set(row.type, Math.max(result.get(row.type) ?? 0, row.price));
  }
  return result;
}

export async function connectedSpotPrices(region: string, types: string[]) {
  const ec2 = new EC2Client({ region, maxAttempts: 2 });
  try { return await regionalSpotPrices(ec2, types); } finally { ec2.destroy(); }
}

/** Integrate rate changes across one metered attempt. Missing coverage cannot establish a charge. */
export function spotPriceIntegral(rows: SpotPrice[], start: number, end: number) {
  const points = rows.map(r => ({ time: r.Timestamp?.getTime(), price: Number(r.SpotPrice) }))
    .filter((r): r is { time: number; price: number } => r.time !== undefined && Number.isFinite(r.price) && r.price > 0)
    .sort((a, b) => a.time - b.time);
  let rate = points.filter(r => r.time <= start).at(-1)?.price;
  if (rate === undefined || end <= start) return;
  let cursor = start, total = 0;
  for (const point of points) {
    if (point.time <= start || point.time >= end) continue;
    total += (point.time - cursor) * rate;
    rate = point.price;
    cursor = point.time;
  }
  return total + (end - cursor) * rate;
}

export async function meteredSpotRate(region: string, credentials: ECSClientConfig['credentials'], detail: JobDetail, instance: string, cardsPerHost: number) {
  // AZ names can map to different physical zones in different AWS accounts.
  const options = { region, credentials, maxAttempts: 2 };
  const ecs = new ECSClient(options);
  const ec2 = new EC2Client(options);
  try {
    let total = 0, duration = 0;
    for (const attempt of detail.attempts?.length ? detail.attempts : [detail]) {
      if (!attempt.startedAt || !attempt.stoppedAt || attempt.stoppedAt <= attempt.startedAt) continue;
      const task = attempt.container?.taskArn;
      const cluster = task?.match(/:task\/([^/]+)\/[^/]+$/)?.[1];
      if (!task || !cluster) return;
      const tasks = await ecs.send(new DescribeTasksCommand({ cluster, tasks: [task] }));
      const zone = tasks.tasks?.[0]?.availabilityZone;
      if (!zone) return;
      const rows = await history(ec2, [instance], new Date(attempt.startedAt), new Date(attempt.stoppedAt), zone);
      const value = spotPriceIntegral(rows, attempt.startedAt, attempt.stoppedAt);
      if (value === undefined) return;
      total += value;
      duration += attempt.stoppedAt - attempt.startedAt;
    }
    if (duration) return Math.round(total / duration * 1e6 / cardsPerHost);
  } finally { ecs.destroy(); ec2.destroy(); }
}
