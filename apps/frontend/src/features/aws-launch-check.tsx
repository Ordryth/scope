import Link from 'next/link';
import { dollars } from '../lib/api';
import { accessLabels, type AccessMode } from '../lib/remote-access';
import styles from '../styles/remote-access.module.css';

type CheckStatus = 'ok' | 'empty' | 'denied' | 'failed';
type Candidate = {
  id: string;
  name: string;
  vcpus: number;
  regionalQuota: number | null;
  listedInZone: boolean | null;
  hourlyUsd: number | null;
};

export type AwsPreflight = {
  enabled: boolean;
  connection: { account: string; region: string; availabilityZone: string; accessModes: AccessMode[] } | null;
  report: {
    checks: Record<'instanceTypes' | 'zoneOfferings' | 'quotas' | 'pricing', CheckStatus>;
    quotas: { g: number; p: number } | null;
    candidates: Candidate[];
  } | null;
};

function eligibilityIssue(candidate: Candidate) {
  if (candidate.listedInZone === null) return 'Could not verify the Availability Zone.';
  if (!candidate.listedInZone) return 'The stack’s Availability Zone does not list this instance.';
  if (candidate.regionalQuota === null) return 'Could not verify the regional quota.';
  if (candidate.regionalQuota < candidate.vcpus)
    return `Needs ${candidate.vcpus} vCPUs. The regional quota is ${candidate.regionalQuota}.`;
  if (candidate.hourlyUsd === null) return 'No on-demand price was confirmed.';
  return null;
}

export function awsLaunchIssue(data: AwsPreflight, offer: { region: string; instanceType: string; hourlyUsd: number }, mode?: AccessMode) {
  if (data.connection?.region !== offer.region) return 'The connected AWS region changed. Refresh offers.';
  if (mode && !data.connection.accessModes.includes(mode)) return 'The connected stack does not support this access method.';
  const candidate = data.report?.candidates.find(row => row.id === offer.instanceType);
  if (!candidate) return 'AWS did not confirm this instance type. Review the checks or choose another offer.';
  return eligibilityIssue(candidate) ?? (candidate.hourlyUsd !== null && candidate.hourlyUsd > offer.hourlyUsd
    ? 'The AWS price increased. Refresh offers to review the new rate.' : null);
}

const descriptions = {
  instanceTypes: ['EC2 read access', 'GPU instance details returned.', 'No supported GPU instance details returned.'],
  zoneOfferings: ['Availability Zone', 'Supported instance types are listed for this zone.', 'No supported GPU instance types are listed in this zone.'],
  quotas: ['Regional quota', 'On-demand quota limits returned.', 'No quota reported.'],
  pricing: ['AWS public pricing', 'On-demand list prices returned.', 'No matching on-demand list prices returned.'],
} as const;

export function AwsLaunchCheck({ data, busy, error, canConnect, selectedType, refresh }: {
  data?: AwsPreflight; busy: boolean; error?: string; canConnect: boolean; selectedType?: string; refresh: () => void;
}) {
  const report = data?.report;
  const candidates = report?.candidates.filter(candidate => !selectedType || candidate.id === selectedType) ?? [];
  return <section className={`panel ${styles.machine} ${styles.preflight}`} aria-labelledby="aws-launch-check">
    <header className={styles.actions}>
      <h2 id="aws-launch-check">AWS launch check</h2>
      <button type="button" disabled={busy} onClick={refresh}>{busy ? 'Checking…' : 'Check again'}</button>
    </header>
    {busy && <p role="status">Checking EC2, regional quota, and AWS prices…</p>}
    {error && <p role="alert" className="error">{error}</p>}
    {data && !data.connection && <p>
      {data.enabled ? 'Connect and verify an AWS account to check GPU offers.' : 'AWS connection setup is unavailable on this installation.'}
      {data.enabled && canConnect && <> <Link className="link" href="/connect/aws">Connect AWS</Link></>}
    </p>}
    {data?.connection && report && <>
      <p>AWS account <strong>{data.connection.account}</strong> · {data.connection.region} · {data.connection.availabilityZone}</p>
      <dl className={styles.checkList}>
        {Object.entries(descriptions).map(([key, [label, success, empty]]) => {
          const status = report.checks[key as keyof typeof descriptions];
          const denied = key === 'pricing' ? 'SCOPE could not read AWS Pricing. Ask your SCOPE operator to check the API role.' :
            'AWS denied this read. Review the connection permissions.';
          return <div key={key}>
            <dt>{label}</dt>
            <dd>{status === 'ok' ? success : status === 'empty' ? empty :
              status === 'denied' ? denied : 'The AWS request failed. Try checking again.'}</dd>
          </div>;
        })}
        <div><dt>Access methods</dt><dd>{data.connection.accessModes.map(mode => accessLabels[mode]).join(', ') || 'Unavailable'}</dd></div>
      </dl>
      {report.quotas && <p>Regional limits: {report.quotas.g} G-family and {report.quotas.p} P-family on-demand vCPUs.</p>}
      {!!candidates.length && <ul className={styles.checkCandidates}>
        {candidates.map(candidate => (
          <li key={candidate.id}><strong>{candidate.id}</strong> · {candidate.name} · {' '}
            {candidate.hourlyUsd === null ? 'Price unavailable' : `${dollars(candidate.hourlyUsd)}/h`}
            <p>{eligibilityIssue(candidate) ?? 'Eligible on the listed zone and quota limits.'}</p>
          </li>
        ))}
      </ul>}
      <p className={styles.caption}>AWS checks capacity, remaining quota, and launch permissions when you start the GPU.</p>
    </>}
  </section>;
}
