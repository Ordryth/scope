import { useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { dollars, labels, request, key } from '../lib/api';
import type { useRunSettings } from './run-settings';
type Estimate = {
  provider: string;
  region: string;
  gpuType: string;
  estimatedCostUsd: number;
  estimatedSeconds: number;
  basis?: string;
  isSpot: boolean;
  eligible?: boolean;
  price?: number;
  cloudCostUsd?: string;
  scopeFeeUsd?: string;
  instanceType?: string;
  option?: string;
  interruptionRate?: number | null;
  coldStartSeconds?: number | null;
};
type Quote = {
  estimates: Estimate[];
  recommendation:
    | null
    | string
    | { provider: string; region: string; instanceType: string; reason?: string };
};
export function RunPreview({
  id,
  input,
  settings,
  bound,
  connectionId,
}: {
  id: string;
  input: string;
  settings: ReturnType<typeof useRunSettings>;
  bound: boolean;
  connectionId?: string;
}) {
  const mode = settings.purchase;
  const [stableInput, setStableInput] = useState(input);
  useEffect(() => {
    const timer = setTimeout(() => setStableInput(input), 350);
    return () => clearTimeout(timer);
  }, [input]);
  const quote = useQuery({
    queryKey: ['estimate', id, input, settings.options, connectionId],
    enabled: settings.valid && input === stableInput && (!bound || !!connectionId),
    queryFn: ({ signal }) =>
      request<Quote>(
        '/jobs/estimate',
        'POST',
        {
          deploymentId: id,
          ...(connectionId ? { connectionId } : {}),
          input: JSON.parse(input),
          options: settings.options,
        },
        key(),
        signal,
      ),
  });
  const rec = quote.data?.recommendation;
  const rows =
    quote.data?.estimates.filter(
      (r) =>
        r.eligible !== false &&
        (mode === 'auto' || r.isSpot === (mode === 'spotOnly')) &&
        (typeof rec === 'object' && rec
          ? r.provider === rec.provider &&
            r.region === rec.region &&
            r.instanceType === rec.instanceType
          : typeof rec === 'string'
            ? r.option ===
              (settings.options.mode === 'cheapest' || settings.options.mode === 'fastest'
                ? settings.options.mode
                : rec)
            : false),
    ) || [];
  return (
    <div className="run-preview">
      {settings.controls}
      {!settings.valid ? null : bound && !connectionId ? (
        <small>Account-specific estimate unavailable. Submitting can incur cloud charges.</small>
      ) : input !== stableInput || quote.isFetching ? (
        <small role="status">Requesting estimate…</small>
      ) : quote.isError ? (
        <small role="status">
          Estimate unavailable. {quote.error.message}{' '}
          <button type="button" onClick={() => quote.refetch()}>
            retry
          </button>
          .
        </small>
      ) : rows.length ? (
        <div>
          <strong>Estimated placement</strong>
          {rows.map((r, i) => (
            <p key={i}>
              {labels[r.provider] || r.provider} · {r.region} · {r.isSpot ? 'Spot' : 'On-demand'} ·{' '}
              {r.basis ? 'Up to ' : ''}
              {dollars(r.estimatedCostUsd)} for {r.basis ? 'a timeout of ' : 'about '}
              {r.estimatedSeconds}s
              {r.coldStartSeconds != null &&
                r.coldStartSeconds > 0 &&
                ' · startup estimate ' + r.coldStartSeconds + 's'}
              {r.interruptionRate != null &&
                ' · observed interruptions ' + (r.interruptionRate * 100).toFixed(1) + '%'}
            </p>
          ))}
          {typeof rec === 'object' && rec?.reason && <small>{rec.reason}</small>}
          <small>SCOPE estimate. Final placement and provider charges can vary.</small>
        </div>
      ) : (
        <small>No eligible quote is available for this input and purchase option.</small>
      )}
      {settings.valid &&
        (!bound || !!connectionId) &&
        input === stableInput &&
        !!quote.data?.estimates.length && (
          <details>
            <summary>Compare returned estimates</summary>
            <div className="table-scroll">
              <table>
                <thead>
                  <tr>
                    <th>Provider / region</th>
                    <th>GPU</th>
                    <th>Option</th>
                    <th>Runtime</th>
                    <th>Cloud</th>
                    <th>Fee</th>
                    <th>Total</th>
                  </tr>
                </thead>
                <tbody>
                  {quote.data.estimates.map((r, i) => (
                    <tr key={i}>
                      <td>
                        {labels[r.provider] || r.provider} · {r.region}
                      </td>
                      <td>
                        {r.gpuType} {r.instanceType}
                      </td>
                      <td>
                        {[
                          r.option,
                          r.isSpot ? 'Spot' : 'On-demand',
                          r.eligible === false && 'Ineligible',
                        ]
                          .filter(Boolean)
                          .join(' · ')}
                      </td>
                      <td>
                        {r.basis ? 'Up to ' : ''}
                        {r.estimatedSeconds}s
                      </td>
                      <td>{dollars(r.cloudCostUsd)}</td>
                      <td>{dollars(r.scopeFeeUsd)}</td>
                      <td>{dollars(r.estimatedCostUsd)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </details>
        )}
    </div>
  );
}
