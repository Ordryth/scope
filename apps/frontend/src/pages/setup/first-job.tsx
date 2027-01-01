import { useRef, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/router';
import { useMutation } from '@tanstack/react-query';
import { Head, State } from '../../components/ui';
import { dollars, labels, request, submitJob } from '../../lib/api';
import { useConnections, type Connection } from '../../lib/connections';

type Example = { deploymentId: string; image: string; pools: { gpu: string; cards?: number; vram: number; instance?: string }[] };
type Quote = { reservedCostUsd: string; attempts: number; estimates: { option: string; estimatedSeconds: number; estimatedCostUsd: number }[] };

function ExampleRun({ account }: { account: Connection }) {
  const router = useRouter();
  const provider = labels[account.provider];
  const sending = useRef(false);
  const review = useMutation({
    mutationFn: async () => {
      const example = await request<Example>('/cloud-connections/' + account.id + '/first-job', 'POST', {});
      const body = { deploymentId: example.deploymentId, connectionId: account.id, input: {}, options: { mode: 'balanced', allowSpot: false } };
      const result = await request<Quote>('/jobs/estimate', 'POST', body);
      const quote = result.estimates.find(q => q.option === 'balanced');
      if (!quote) throw Error('No on-demand estimate is available for this account.');
      return { example, body, quote, reserve: result.reservedCostUsd, attempts: result.attempts };
    },
  });
  const start = useMutation({
    mutationFn: async () => {
      if (!review.data) throw Error('Review the estimate first.');
      return submitJob('first-job', review.data.body);
    },
    onSuccess: job => { void router.push('/jobs/' + encodeURIComponent(job.id)); },
    onError: () => { sending.current = false; },
  });
  return (
    <section>
      <h2>Review the run</h2>
      <p>{provider} bills the cloud account for <strong>{account.name}</strong> in <strong>{account.region}</strong>. Preparing the example checks the runner and estimates compute charges.</p>
      {!review.data && <button disabled={review.isPending} onClick={() => review.mutate()}>{review.isPending ? 'Checking runner…' : 'Prepare example and estimate'}</button>}
      {review.isError && <p className="notice" role="alert">{review.error.message} <Link className="link" href={'/setup/cloud#' + account.provider}>{provider} setup and troubleshooting</Link></p>}
      {review.data && <>
        <p><strong>Compatible hardware</strong> · {review.data.example.pools.map(p => [p.instance, (p.cards ?? 1) + ' × ' + p.gpu.toUpperCase(), p.vram + ' GB'].filter(Boolean).join(' / ')).join(', ')} · On-demand</p>
        <details><summary>Approved model image</summary><code className="image-digest">{review.data.example.image}</code></details>
        <p><strong>Estimated {provider} compute cost {dollars(review.data.quote.estimatedCostUsd)}</strong> for {account.provider === 'aws' ? 'about' : 'up to'} {review.data.quote.estimatedSeconds}s. SCOPE is free.</p>
        <p>This run counts up to {dollars(review.data.reserve)} toward your workspace’s cloud spending limit for {review.data.attempts} {review.data.attempts === 1 ? 'attempt' : 'attempts'} of up to 120s each. {provider} may also charge for idle time, storage and networking.</p>
        {start.data ? <Link className="link" href={'/jobs/' + start.data.id}>View submitted job</Link> :
          <button className="primary" disabled={start.isPending} onClick={() => {
            if (sending.current) return;
            sending.current = true;
            start.mutate();
          }}>{start.isPending ? 'Submitting…' : 'Run on ' + provider}</button>}
        {start.isError && <p className="notice" role="alert">{start.error.message} <Link className="link" href="/jobs">Check recent jobs</Link> before trying again.</p>}
      </>}
    </section>
  );
}

export default function FirstJob() {
  const connections = useConnections();
  const [selected, select] = useState('');
  return <article className="cli-guide">
    <Head title="Run your first GPU job" sub="Write 42 to GPU memory on each assigned NVIDIA GPU and read it back. The job saves the result and GPU name in result.json." />
    <State q={connections}>{catalog => {
      const accounts = catalog.connections.filter(c => c.status === 'verified');
      const account = accounts.find(c => c.id === selected) ?? (accounts.length === 1 ? accounts[0] : undefined);
      return <>
        <section>
          <h2>Choose a verified connection</h2>
          {accounts.length ? <label>Cloud connection<select value={account?.id ?? ''} onChange={e => select(e.target.value)}>
            <option value="">Select an account</option>
            {accounts.map(c => <option key={c.id} value={c.id}>{labels[c.provider]} · {c.name} · {c.region}</option>)}
          </select></label> : <p>Connect and verify a GPU runner to use this example.</p>}
          <p><Link className="link" href="/settings/cloud-connections">Manage connections</Link> · <Link className="link" href="/setup/cloud">Provider setup guides</Link></p>
        </section>
        {account && <ExampleRun key={account.id} account={account} />}
      </>;
    }}</State>
  </article>;
}
