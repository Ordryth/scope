import { useState } from 'react';
import { labels, providers } from '../lib/api';

export type Purchase = 'auto' | 'onDemand' | 'spotOnly';
const numericFields = {
  maxCostUsd: ['Maximum estimated job cost (USD)', 0, Infinity, false],
  maxPricePerHour: ['Maximum hourly price (USD)', 0, Infinity, false],
  maxWaitSeconds: ['Maximum placement wait (seconds)', 0, 86400, true],
  withinSeconds: ['Batch deadline (seconds from submission)', 1, 604800, true],
  maxInterruptions: ['Maximum interruptions', 1, 100, true],
  checkpointInterval: ['Checkpoint interval (seconds)', 5, 3600, true],
  priority: ['Queue priority (1 is highest)', 1, 100, true],
} as const;
type NumericField = keyof typeof numericFields;
type Field = NumericField | 'mode' | 'region' | 'webhook';

export function useRunSettings(bound: boolean, provider?: string) {
  const [purchase, setPurchase] = useState<Purchase>('auto');
  const [fields, setFields] = useState<Partial<Record<Field, string>>>({});
  const [allowedProviders, setProviders] = useState<string[]>([]);
  const paired = bound && !!provider && provider !== 'aws';
  const effectivePurchase = paired ? 'onDemand' : purchase;
  const mode =
    bound || (effectivePurchase === 'onDemand' && fields.mode === 'spot') ? '' : fields.mode || '';
  const spot = effectivePurchase !== 'onDemand';
  const options: Record<string, unknown> = {};
  if (effectivePurchase === 'onDemand') options.allowSpot = false;
  if (effectivePurchase === 'spotOnly')
    Object.assign(options, { allowSpot: true, spotOnly: true, onDemandFallback: false });
  if (mode) options.mode = mode;
  if (!bound && allowedProviders.length) options.allowedProviders = allowedProviders;
  const regions = fields.region
    ?.split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (!bound && regions?.length) options.allowedRegions = regions;
  const submitFields: { priority?: number; webhookUrl?: string } = {};
  let error = '';
  if (!bound && regions?.some((region) => region.length > 100))
    error = 'Region names must be at most 100 characters.';
  const webhook = fields.webhook?.trim();
  if (webhook) {
    try {
      if (!['https:', 'http:'].includes(new URL(webhook).protocol)) throw Error();
      submitFields.webhookUrl = webhook;
    } catch {
      error = 'Enter an HTTP or HTTPS webhook URL.';
    }
  }
  const visible = (Object.keys(numericFields) as NumericField[]).filter((name) => {
    if (name === 'withinSeconds') return mode === 'batch';
    if (name === 'maxWaitSeconds') return !bound;
    if (name === 'checkpointInterval' || name === 'maxInterruptions') return !bound && spot;
    return true;
  });
  for (const name of visible) {
    if (!fields[name]?.trim()) continue;
    const value = Number(fields[name]);
    const [label, min, max, integer] = numericFields[name];
    if (
      !Number.isFinite(value) ||
      value < min ||
      value > max ||
      (integer && !Number.isInteger(value))
    ) {
      error =
        label +
        ' must be ' +
        (integer ? 'a whole number' : 'a number') +
        (max === Infinity ? ' of at least ' + min : ' between ' + min + ' and ' + max) +
        '.';
    } else if (name === 'priority') submitFields.priority = value;
    else options[name] = value;
  }
  const update = (name: Field, value: string) => setFields((old) => ({ ...old, [name]: value }));
  const controls = (
    <>
      <label>
        GPU purchase option
        <select
          value={effectivePurchase}
          disabled={paired}
          onChange={(e) => setPurchase(e.target.value as Purchase)}
        >
          <option value="auto">Automatic (Spot or on-demand)</option>
          <option value="onDemand">On-demand only</option>
          <option value="spotOnly">Spot only (wait for capacity)</option>
        </select>
      </label>
      {paired && <small>This paired runner uses its on-demand GPU pool.</small>}
      <details className="run-settings">
        <summary>Scheduling, budget and webhook</summary>
        {!bound && (
          <>
            <label>
              Placement strategy
              <select value={mode} onChange={(e) => update('mode', e.target.value)}>
                <option value="">Balanced</option>
                <option value="fastest">Fastest</option>
                <option value="cheapest">Cheapest</option>
                <option value="batch">Flexible batch</option>
                {spot && <option value="spot">Prefer spot</option>}
              </select>
            </label>
            <fieldset>
              <legend>Allowed providers</legend>
              <small>Leave empty to use any configured provider.</small>
              {providers.map((p) => (
                <label className="provider-choice" key={p}>
                  <input
                    type="checkbox"
                    checked={allowedProviders.includes(p)}
                    onChange={(e) =>
                      setProviders(
                        e.target.checked
                          ? [...allowedProviders, p]
                          : allowedProviders.filter((id) => id !== p),
                      )
                    }
                  />
                  {labels[p]}
                </label>
              ))}
            </fieldset>
            <label>
              Allowed regions (comma-separated)
              <input
                value={fields.region || ''}
                onChange={(e) => update('region', e.target.value)}
              />
            </label>
          </>
        )}
        {visible.map((name) => {
          const [label, min, max, integer] = numericFields[name];
          return (
            <label key={name}>
              {label}
              <input
                type="number"
                min={min}
                max={Number.isFinite(max) ? max : undefined}
                step={integer ? 1 : 'any'}
                value={fields[name] || ''}
                onChange={(e) => update(name, e.target.value)}
              />
            </label>
          );
        })}
        <label>
          Completion webhook URL
          <input
            type="url"
            value={fields.webhook || ''}
            onChange={(e) => update('webhook', e.target.value)}
          />
        </label>
      </details>
      {error && <small role="alert">{error}</small>}
    </>
  );
  return {
    controls,
    options,
    submitFields,
    purchase: effectivePurchase,
    valid: !error,
    reset(value: Purchase) {
      setFields({});
      setProviders([]);
      setPurchase(value);
    },
  };
}
