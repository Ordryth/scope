import { useRef, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/router';
import { useMutation } from '@tanstack/react-query';
import { Head, State } from '../../components/ui';
import { dollars, request, submitJob } from '../../lib/api';
import { useConnections, type Connection } from '../../lib/connections';

type Example = { deploymentId: string; image: string; pools: { gpu: string; vram: number; instance?: string }[] };
type Quote = { reservedCostUsd: string; attempts: number; estimates: { option: string; estimatedSeconds: number; estimatedCostUsd: number; cloudCostUsd: string; scopeFeeUsd: string }[] };

function ExampleRun({ account }: { account: Connection }) {
  const router = useRouter();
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
      <p>AWS bills account <strong>{account.account}</strong> in <strong>{account.region}</strong>. Preparing the example checks its approved image and regional quota.</p>
      {!review.data && <button disabled={review.isPending} onClick={() => review.mutate()}>{review.isPending ? 'Checking runner…' : 'Prepare example and estimate'}</button>}
      {review.isError && <p className="notice" role="alert">{review.error.message} <Link className="link" href="/setup/cloud#aws">AWS setup and troubleshooting</Link></p>}
      {review.data && <>
        <p><strong>Compatible hardware</strong> · {review.data.example.pools.map(p => [p.instance, p.gpu.toUpperCase(), p.vram + ' GB'].filter(Boolean).join(' / ')).join(', ')} · On-demand</p>
        <details><summary>Approved model image</summary><code className="image-digest">{review.data.example.image}</code></details>
        <p><strong>Estimated job cost {dollars(review.data.quote.estimatedCostUsd)}</strong> at the {review.data.quote.estimatedSeconds}s planning runtime, including {dollars(review.data.quote.cloudCostUsd)} compute and {dollars(review.data.quote.scopeFeeUsd)} SCOPE fee.</p>
        <p>The workspace reserves {dollars(review.data.reserve)} for up to {review.data.attempts} attempts of 120s each. The job records actual execution time. AWS infrastructure and idle time can add separate charges.</p>
        {start.data ? <Link className="link" href={'/jobs/' + start.data.id}>View submitted job</Link> :
          <button className="primary" disabled={start.isPending} onClick={() => {
            if (sending.current) return;
            sending.current = true;
            start.mutate();
          }}>{start.isPending ? 'Submitting…' : 'Start billable GPU job'}</button>}
        {start.isError && <p className="notice" role="alert">{start.error.message} <Link className="link" href="/jobs">Check recent jobs</Link> before trying again.</p>}
      </>}
    </section>
  );
}

export default function FirstJob() {
  const connections = useConnections();
  const [selected, select] = useState('');
  return <article className="cli-guide">
    <Head title="Run your first GPU job" sub="Write 42 to GPU memory on one NVIDIA A10G and read it back. The job saves the result and GPU name in result.json." />
    <State q={connections}>{catalog => {
      const accounts = catalog.connections.filter(c => c.provider === 'aws' && c.status === 'verified');
      const account = accounts.find(c => c.id === selected) ?? (accounts.length === 1 ? accounts[0] : undefined);
      return <>
        <section>
          <h2>Choose a verified AWS connection</h2>
          {accounts.length ? <label>Billing connection<select value={account?.id ?? ''} onChange={e => select(e.target.value)}>
            <option value="">Select an account</option>
            {accounts.map(c => <option key={c.id} value={c.id}>{c.name} · {c.region} · {c.account}</option>)}
          </select></label> : <p>Connect and verify an AWS runner with an A10G pool to use this example.</p>}
          <p><Link className="link" href="/settings/cloud-connections">Manage connections</Link> · <Link className="link" href="/setup/cloud#aws">Set up the AWS example</Link></p>
        </section>
        {account && <ExampleRun key={account.id} account={account} />}
      </>;
    }}</State>
  </article>;
}
