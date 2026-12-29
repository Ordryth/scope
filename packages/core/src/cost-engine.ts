/** Published markup on provider costs. */
export const marginPercent = 25;

function dollars(micros: bigint): string {
  return `${micros / 1000000n}.${String(micros % 1000000n).padStart(6, '0')}`;
}

function round(numerator: bigint, denominator: bigint) {
  return (numerator + denominator / 2n) / denominator;
}

/** Bill aggregate GPU milliseconds in whole seconds and round charges to microdollars. */
export function calculateCost(gpuMs: bigint, hourlyCents: number) {
  if (gpuMs < 0n || !Number.isSafeInteger(hourlyCents) || hourlyCents < 0) throw new RangeError('Invalid billing inputs');
  return calculateCostMicros(gpuMs, hourlyCents * 10000);
}

/** Meter a published GPU-hour tariff in USD millionths. */
export function calculateCostMicros(gpuMs: bigint, micros: number) {
  if (gpuMs < 0n || !Number.isSafeInteger(micros) || micros < 0) throw new RangeError('Invalid billing inputs');
  const seconds = (gpuMs + 999n) / 1000n;
  if (seconds > BigInt(Number.MAX_SAFE_INTEGER)) throw new RangeError('GPU duration exceeds supported range');
  const hourlyMicros = BigInt(micros);
  const cloud = round(seconds * hourlyMicros, 3600n);
  const multiplier = BigInt(100 + marginPercent);
  const total = round(seconds * hourlyMicros * multiplier, 360000n);
  return {
    gpuSeconds: Number(seconds), gpuMinutes: Number(seconds) / 60,
    ratePerSecond: dollars(round(hourlyMicros * multiplier, 360000n)),
    cloudCostUsd: dollars(cloud), scopeFeeUsd: dollars(total - cloud), totalCostUsd: dollars(total),
  };
}
