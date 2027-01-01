import { useEffect, useState } from 'react';
import { useRouter } from 'next/router';

import { Search, ArrowRight } from 'lucide-react';
import { Modal } from './ui';
import { hostedSession } from '../lib/api';
const destinations = [
  ['Overview', '/overview', 'workspace dashboard'],
  ['Jobs', '/jobs', 'logs status cancel result download history'],
  ['GPU desktops','/desktop','interactive workstation Linux remote VNC Blender Jupyter'],
  ['Deployments', '/deployments', 'run model container'],
  ['Create deployment', '/deployments?create=1', 'new image docker'],
  ['GPU marketplace', '/gpus', 'availability hardware compare'],
  ['Usage and costs', '/usage', 'bill spending export csv'],
  ['Pricing', '/pricing', 'estimate price calculator'],
  ['API keys', '/settings#api-keys', 'create revoke permissions'],
  [
    'Cloud connections',
    '/settings/cloud-connections',
    'aws azure google gcp coreweave lambda billing account',
  ],
  ['Run your first GPU job', '/setup/first-job', 'cuda example AWS Google Cloud Azure CoreWeave Lambda RunPod'],
  ['Cloud setup guides', '/setup/cloud', 'runner download troubleshooting aws gcp azure coreweave lambda'],
  ['Connect the CLI', '/setup/cli', 'install download terminal laptop login whoami runner key'],
  ['Connect Claude or ChatGPT', '/setup/mcp', 'assistant MCP browser desktop plugins'],
  ['Settings', '/settings', 'organization notification preferences'],
];
export function FindPage({ signedIn, role }: { signedIn: boolean; role?: string }) {
  const [open, setOpen] = useState(false),
    [text, setText] = useState(''),
    navigate = useRouter().push;
  function show() {
    setText('');
    setOpen(true);
  }
  useEffect(() => {
    function toggle(e: KeyboardEvent) {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setText('');
        setOpen((v) => !v);
      }
    }
    window.addEventListener('keydown', toggle);
    return () => window.removeEventListener('keydown', toggle);
  }, []);
  const pages = signedIn
    ? [...(hostedSession ? [
      ['Connected marketplace', '/marketplace', 'gpu compare cloud prices'],
      ['Start GPU', '/start', 'launch ssh desktop jupyter'],
      ['GPU sessions', '/runpod', 'active sessions stop'],
      ['Connect providers', '/connect', 'credentials cloud account'],
      ['Team', '/team', 'members invite workspace spending limit'],
    ] : []), ...destinations]
    : [
        ...destinations.filter(([, path]) => ['/gpus', '/pricing', '/setup/cli', '/setup/cloud', '/setup/mcp'].includes(path)),
        ['Sign in to workspace', '/login', 'account login'],
      ];
  const restricted = role === 'viewer' || role === 'member';
  const rows = pages.filter(([name, path, keywords]) =>
    !(restricted && ['/connect', '/usage', '/settings#api-keys', '/settings/cloud-connections'].includes(path)) &&
    !(role === 'viewer' && ['/start', '/deployments?create=1', '/setup/first-job'].includes(path)) &&
    (name + ' ' + keywords).toLowerCase().includes(text.trim().toLowerCase()),
  );
  function go(path: string) {
    setOpen(false);
    navigate(path);
  }
  return (
    <>
      <button aria-label="Find a page" onClick={show}>
        <Search size={15} />
        <span className="find-text">Find a page</span>
      </button>
      <Modal title="Find a page" open={open} close={() => setOpen(false)}>
        <input
          className="find-input"
          aria-label="Search dashboard pages"
          autoFocus
          value={text}
          placeholder="Search jobs, keys, usage…"
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && rows.length) go(rows[0][1]);
          }}
        />
        <div className="find-results">
          {rows.map(([name, path]) => (
            <button key={path} onClick={() => go(path)}>
              {name}
              <ArrowRight size={13} />
            </button>
          ))}
          {!rows.length && <p role="status">No matching pages. Try “jobs” or “keys”.</p>}
        </div>
      </Modal>
    </>
  );
}
