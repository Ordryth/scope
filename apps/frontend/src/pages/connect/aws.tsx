import Link from 'next/link';
import { useState, type FormEvent } from 'react';
import { ArrowUpRight } from 'lucide-react';
import { CopyCode } from '../../components/copy-code';
import { cache, request, useApi, type Identity } from '../../lib/api';
import styles from '../../styles/runpod.module.css';

type Connection = { id: string; account: string; region: string };
type Config = { enabled: boolean; regions: string[]; connection: Connection | null };
type Setup = { stackName: string; principalArn: string; externalId: string; consoleUrl: string; prefilled: boolean };
type Verified = { connection: Connection; quotas: { g: number; p: number } };

export default function ConnectAwsPage({ me }: { me?: Identity }) {
  const settings = useApi<Config>('/aws-notebooks/connection');
  const [region, setRegion] = useState('');
  const [setup, setSetup] = useState<Setup>();
  const [verified, setVerified] = useState<Verified>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const selected = region || settings.data?.connection?.region || settings.data?.regions[0] || '';

  async function submit(event: FormEvent<HTMLFormElement>, verify: boolean) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    setBusy(true);
    setError('');
    try {
      if (verify) {
        const result = await request<Verified>('/aws-notebooks/verify', 'POST', {
          region: selected, account: form.get('account'),
        });
        setVerified(result);
        await cache.invalidateQueries({ queryKey: ['/aws-notebooks/connection'] });
        await cache.invalidateQueries({ queryKey: ['/aws-notebooks/gpus'] });
      } else {
        setSetup(await request<Setup>('/aws-notebooks/setup', 'POST', { region: selected }));
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not connect AWS.');
    } finally {
      setBusy(false);
    }
  }

  if (me?.user?.role !== 'owner' && me?.user?.role !== 'admin')
    return <><h1>AWS connection</h1><p>Workspace owners and admins manage this connection.</p>
      <Link className="button" href="/marketplace">GPU marketplace</Link></>;

  return <>
    <div className="page-head">
      <div>
        <h1>Connect AWS</h1>
        <p>Deploy the notebook stack in the AWS account that will pay for your GPU sessions.</p>
      </div>
      <Link className="button" href="/runpod">GPU sessions</Link>
    </div>
    {settings.isPending && <p role="status">Checking AWS notebook configuration…</p>}
    {settings.isError && <p className="error" role="alert">{settings.error.message}</p>}
    {settings.data && !settings.data.enabled &&
      <p className="notice">Ask your SCOPE operator to configure the IAM principal for AWS notebook connections.</p>}
    {settings.data?.connection && !verified &&
      <p className="notice">Connected to AWS account {settings.data.connection.account} in {settings.data.connection.region}.</p>}
    {error && <p className="error" role="alert">{error}</p>}
    {settings.data?.enabled && <section className={`panel ${styles.setup}`}>
      <h2>Create the CloudFormation stack</h2>
      <form className={styles.form} onSubmit={event => void submit(event, false)}>
        <label>AWS region
          <select value={selected} disabled={busy} onChange={event => {
            setRegion(event.target.value);
            setSetup(undefined);
            setVerified(undefined);
            setError('');
          }}>
            {settings.data.regions.map(value => <option key={value}>{value}</option>)}
          </select>
        </label>
        <div><button type="submit" className="primary" disabled={busy}>Prepare AWS stack</button></div>
      </form>
      {setup && <div className={styles.form}>
        <p>Set <code>NotebookKeyName</code> to an existing EC2 key pair in this region for SSH and VS Code.</p>
        {setup.prefilled ? <p>Review the stack, acknowledge the IAM resources, and choose <strong>Create stack</strong>.</p> :
          <>
            <p>Download the template and use it in CloudFormation. Enter these values when prompted.</p>
            <a className="link" href="/cloudformation/scope-connect.yaml" download>Download CloudFormation template</a>
            <CopyCode code={setup.stackName} label="Copy stack name" />
            <CopyCode code={setup.principalArn} label="Copy ScopePrincipalArn" />
            <CopyCode code={setup.externalId} label="Copy ScopeExternalId" />
          </>}
        <a className="button" href={setup.consoleUrl} target="_blank" rel="noreferrer">
          Open CloudFormation <ArrowUpRight size={14} />
        </a>
        <form className={styles.form} onSubmit={event => void submit(event, true)}>
          <p>Wait for <strong>CREATE_COMPLETE</strong>, then verify the account.</p>
          <label>AWS account ID
            <input name="account" inputMode="numeric" autoComplete="off" pattern="[0-9]{12}" required maxLength={12}
              defaultValue={settings.data.connection?.account} />
          </label>
          <div><button type="submit" className="primary" disabled={busy}>Verify AWS connection</button></div>
        </form>
      </div>}
    </section>}
    {verified && <section className={`panel ${styles.setup}`}>
      <h2>AWS connection verified</h2>
      <p>Account {verified.connection.account} in {verified.connection.region}</p>
      <p>On-Demand quotas are {verified.quotas.g} vCPUs for G instances and {verified.quotas.p} vCPUs for P instances.</p>
      {(verified.quotas.g < 4 && verified.quotas.p < 96) &&
        <p className="notice">Request a regional quota increase before launching any of the listed GPU instances.</p>}
      <Link className="button primary" href="/runpod">Browse GPU sessions</Link>
    </section>}
  </>;
}
