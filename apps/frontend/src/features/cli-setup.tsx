import { useEffect, useState } from 'react';
import Link from 'next/link';
import { Box, Cpu, Cloud, Download, KeyRound, Terminal } from 'lucide-react';
import cliPackage from '../../../cli/package.json';
import { CopyCode } from '../components/copy-code';
import { base, hostedSession, type Identity } from '../lib/api';
import { siteOrigin } from '../lib/seo';
import { guides } from '../lib/connections';
import { guideOrder } from './provider-commands';

const tasks = [
  { name: 'Run your first GPU job', description: 'Try a CUDA check on your cloud GPU', to: '/setup/first-job', icon: Cpu },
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

const { version } = cliPackage;
const archive = `scope-cli-${version}.tgz`;
const downloadPath = '/downloads/' + archive;

export function CliSetup({ me }: { me?: Identity }) {
  const [windows, setWindows] = useState(true);
  const [origin, setOrigin] = useState(siteOrigin || '');
  useEffect(() => { if (!siteOrigin) setOrigin(window.location.origin); }, []);
  const apiOrigin = origin && new URL(hostedSession ? base : process.env.NEXT_PUBLIC_API_URL || base, origin).origin;
  const npm = windows ? 'npm.cmd' : 'npm';
  const scope = windows ? 'scope.cmd' : 'scope';
  const quote = (value: string) => "'" + value.replaceAll("'", windows ? "''" : "'\\''") + "'";
  const localInstall = windows
    ? `cd "$env:USERPROFILE\\Downloads"\n${npm} install --global .\\${archive}`
    : `cd ~/Downloads\n${npm} install --global ./${archive}`;
  const install = origin ? `${npm} install --global ${quote(origin + downloadPath)}` : localInstall;
  return (
    <article className="cli-guide">
      <header>
        <h1>Set up the SCOPE CLI</h1>
        <p>Browse GPU prices from your terminal and run jobs in your existing workspace.</p>
      </header>
      <div className="cli-platform" role="group" aria-label="Operating system">
        <button type="button" aria-pressed={windows} onClick={() => setWindows(true)}>Windows (PowerShell)</button>
        <button type="button" aria-pressed={!windows} onClick={() => setWindows(false)}>macOS / Linux</button>
      </div>
      <section>
        <h2>1. Install the CLI</h2>
        <p>Install <a className="link" href="https://nodejs.org/en/download">Node.js LTS</a> (20 or newer), then open a new {windows ? 'PowerShell window' : 'terminal'} and run these commands. The version check should print <code>{version}</code>.</p>
        <CopyCode label="Copy install commands" code={install + '\n' + scope + ' --version'} />
        <details className="cli-alternative">
          <summary>Install from a downloaded file</summary>
          <p>Save the package in Downloads on the laptop where you want to use it. Keep the file as a <code>.tgz</code> archive.</p>
          <a className="link" href={downloadPath} download={archive}><Download size={15} /> Download {archive}</a>
          <CopyCode label="Copy file install commands" code={localInstall} />
        </details>
      </section>
      <section>
        <h2>2. Try a GPU price lookup</h2>
        <p>Point the CLI at this installation and look up regional A100 prices. This public lookup is free and runs before sign-in.</p>
        {apiOrigin && <CopyCode label="Copy price lookup" code={`${scope} config set apiUrl ${quote(apiOrigin)}\n${scope} gpus a100-80gb --provider gcp`} />}
      </section>
      <section>
        <h2>3. Connect your workspace</h2>
        <p>{hostedSession ? 'Sign in with your workspace email and create a job-runner key for this laptop.' : 'Use a job-runner key from this installation. Your workspace administrator can issue one.'} Paste the key into the terminal when login prompts you.</p>
        {(hostedSession || me) && <Link className="link" href="/settings?key=runner"><KeyRound size={15} /> Create a job-runner key</Link>}
        <CopyCode label="Copy login command" code={scope + ' login'} />
        <p>After login, check your organization and list the deployments and connections it already owns.</p>
        {me && <p>Your workspace is {me.org.name} (<code>{me.org.id}</code>).</p>}
        <CopyCode label="Copy workspace commands" code={`${scope} whoami\n${scope} deployments list\n${scope} connections`} />
      </section>
      <section>
        <h2>4. Connect your cloud and run a job</h2>
        <p>Choose your provider for copyable commands to sign in, prepare GPU resources, verify the connection and run your model.</p>
        <nav className="provider-guide-nav" aria-label="Cloud CLI guides">
          {guideOrder.map(id => <Link key={id} href={'/setup/cloud' + (windows ? '' : '?shell=bash') + '#' + id}>
            {guides[id].name}
          </Link>)}
        </nav>
        <p>Already have a verified cloud connection? Use the CUDA example for your first run.</p>
        <Link className="link" href="/setup/first-job">Open the first-job walkthrough</Link>
      </section>
    </article>
  );
}
