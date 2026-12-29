import { useState } from 'react';
import Link from 'next/link';

import { Box, Cloud, KeyRound, Terminal } from 'lucide-react';
import { base, type Identity } from '../lib/api';
import { Head, Panel } from '../components/ui';
import { brand } from '../lib/brand';

const tasks = [
  {
    name: 'Deploy a container',
    description: 'Use your own image',
    to: '/deployments?create=1',
    icon: Box,
  },
  {
    name: 'Connect the CLI',
    description: 'Use this workspace in your terminal',
    to: '/setup/cli',
    icon: Terminal,
  },
  {
    name: 'Connect a cloud',
    description: 'Configure execution accounts',
    to: '/settings/cloud-connections',
    icon: Cloud,
  },
];
export function Shortcuts() {
  return (
    <nav className="task-links" aria-label="Workspace shortcuts">
      {tasks.map(({ name, description, to, icon: Icon }) => (
        <Link href={to} key={to}>
          <Icon size={18} />
          <strong>{name}</strong>
          <small>{description}</small>
        </Link>
      ))}
    </nav>
  );
}

export const cliOrigin = () =>
  new URL(process.env.NEXT_PUBLIC_API_URL || base, location.origin).origin;
export function CopyCode({ code, label }: { code: string; label: string }) {
  const [message, setMessage] = useState('');
  return (
    <div className="code-example">
      <button
        type="button"
        onClick={async () => {
          try {
            await navigator.clipboard.writeText(code);
            setMessage('Copied');
          } catch {
            setMessage('Select and copy the example below.');
          }
        }}
      >
        {label}
      </button>
      <small role="status">{message}</small>
      <pre>{code}</pre>
    </div>
  );
}
export function CliSetup({ me }: { me?: Identity }) {
  const commands =
    'scope config set apiUrl ' +
    cliOrigin() +
    '\nscope login\nscope whoami\nscope deployments list';
  const [copied, setCopied] = useState('');
  return (
    <>
      <Head title="Connect the CLI" sub="Use the same API and organization as this dashboard." />
      <Panel title="Workspace">
        <dl className="details">
          <div>
            <dt>Organization</dt>
            <dd>{me?.org.name || 'Loading…'}</dd>
          </div>
          <div>
            <dt>Expected organization ID</dt>
            <dd>{me?.org.id || '—'}</dd>
          </div>
          <div>
            <dt>API address</dt>
            <dd>{cliOrigin()}</dd>
          </div>
        </dl>
      </Panel>
      <Panel
        title="Sign in from your terminal"
        action={
          <button
            onClick={async () => {
              try {
                await navigator.clipboard.writeText(commands);
                setCopied('Copied');
              } catch {
                setCopied('Select and copy the commands below.');
              }
            }}
          >
            {copied || 'Copy commands'}
          </button>
        }
      >
        <div className="inset setup-stack">
          <p>
            Paste a key from this organization when prompted. To submit jobs, choose a key with{' '}
            <code>jobs:write</code>.
          </p>
          <Link className="link" href="/settings?key=runner">
            <KeyRound size={15} />
            Create a job-runner key
          </Link>
        </div>
        <pre>{commands}</pre>
        <p className="footnote inset">
          Compare the ID from <code>scope whoami</code> with the organization ID above.{' '}
          <a className="link" href={brand.links[0].url}>
            CLI installation guide
          </a>
        </p>
      </Panel>
    </>
  );
}
