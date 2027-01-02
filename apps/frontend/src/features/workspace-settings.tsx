import { useState } from 'react';
import Link from 'next/link';
import { useMutation } from '@tanstack/react-query';
import { Check, Copy, KeyRound } from 'lucide-react';
import { Badge, Head, Modal, Panel, State } from '../components/ui';
import { cache, date, request, useApi, type Identity } from '../lib/api';
import { preferences } from '../lib/browser-storage';
import { useSearchParams } from '../lib/search-params';
import { CloudSettingsLink } from './cloud-connections';

type Keys = {
  current: string;
  keys: {
    id: string;
    name: string | null;
    prefix: string;
    scopes: string[];
    lastUsedAt: string | null;
    expiresAt: string | null;
  }[];
};
export function WorkspaceSettings({ me }: { me?: Identity }) {
  const [params, updateParams] = useSearchParams();
  const runner = params.get('key') === 'runner';
  const q = useApi<Keys>('/keys'),
    [create, show] = useState(false),
    [name, setName] = useState(''),
    [access, setAccess] = useState('read'),
    [issued, setIssued] = useState(''),
    [remove, setRemove] = useState(''),
    [copied, setCopied] = useState(false),
    [notify, setNotify] = useState(preferences.getItem('console.notifications') === 'on'),
    [msg, message] = useState('');
  const act = useMutation({
    mutationFn: (fn: () => Promise<void>) => fn(),
    onSuccess: () => cache.invalidateQueries({ queryKey: ['/keys'] }),
  });
  async function toggle() {
    if (
      !notify &&
      (!('Notification' in window) || (await Notification.requestPermission()) !== 'granted')
    ) {
      message('Enable notifications in your browser permissions first.');
      return;
    }
    preferences.setItem('console.notifications', notify ? 'off' : 'on');
    setNotify(!notify);
    message('');
  }
  return (
    <>
      <Head title="Settings" sub="Manage workspace credentials and console preferences." />
      <CloudSettingsLink />
      <Link className="button cli-entry" href="/setup/cli">
        Connect the CLI
      </Link>
      <div className="twocol">
        <Panel title="Organization">
          <dl className="details">
            <div>
              <dt>Name</dt>
              <dd>{me?.org.name}</dd>
            </div>
            <div>
              <dt>Identity</dt>
              <dd>{me?.user?.email || me?.key}</dd>
            </div>
            <div>
              <dt>Organization ID</dt>
              <dd className="mono">{me?.org.id}</dd>
            </div>
            {me?.user?.role && (
              <div>
                <dt>Workspace role</dt>
                <dd>{me.user.role}</dd>
              </div>
            )}
            {me?.ecrRepository && (
              <div>
                <dt>Deployment image repository</dt>
                <dd className="mono">{me.ecrRepository}</dd>
              </div>
            )}
          </dl>
        </Panel>
        <Panel title="Notifications">
          <div className="inset">
            <label className="checkbox">
              <input type="checkbox" checked={notify} onChange={() => void toggle()} />
              Notify when the job I’m viewing finishes
            </label>
            <p className="muted">Applies to this browser while the job detail page is open.</p>
            {msg && <p role="status">{msg}</p>}
          </div>
        </Panel>
      </div>
      <span id="api-keys" />
      {runner && q.isError && (
        <p className="notice">
          A workspace administrator can create your job-runner key. Send them your organization ID
          shown above.
        </p>
      )}
      <Panel
        title="API keys"
        action={
          <button
            disabled={!q.isSuccess}
            onClick={() => {
              act.reset();
              setIssued('');
              setCopied(false);
              setName('');
              setAccess('read');
              show(true);
            }}
          >
            <KeyRound size={14} />
            Create key
          </button>
        }
      >
        <State q={q}>
          {(v) => (
            <div className="table-scroll">
              <table>
                <thead>
                  <tr>
                    <th>Name</th>
                    <th>Access</th>
                    <th>Prefix</th>
                    <th>Last used</th>
                    <th>Expires</th>
                    <th />
                  </tr>
                </thead>
                <tbody>
                  {v.keys.map((k) => (
                    <tr key={k.id}>
                      <td>
                        {k.name || 'Unnamed key'} {k.id === v.current && <Badge value="current" />}
                      </td>
                      <td>
                        {k.scopes?.includes('*')
                          ? 'Administrator'
                          : k.scopes?.includes('jobs:write')
                            ? 'Can submit jobs'
                            : k.scopes?.includes('jobs:read')
                              ? 'Can read jobs'
                              : 'Custom'}
                      </td>
                      <td className="mono">{k.prefix}…</td>
                      <td>{date(k.lastUsedAt)}</td>
                      <td>{date(k.expiresAt)}</td>
                      <td>
                        <button
                          disabled={v.current === k.id}
                          onClick={() => {
                            act.reset();
                            setRemove(k.id);
                          }}
                        >
                          Revoke
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </State>
      </Panel>
      <Modal
        open={create || (runner && q.isSuccess)}
        close={() => {
          show(false);
          if (runner) updateParams({}, { replace: true });
          setIssued('');
        }}
        title={issued ? 'Save your API key' : runner ? 'Create job-runner key' : 'Create API key'}
      >
        {issued ? (
          <>
            <p>This secret is shown once. Save it before closing.</p>
            <textarea aria-label="New API key" readOnly value={issued} />
            <button
              onClick={() =>
                navigator.clipboard
                  .writeText(issued)
                  .then(() => setCopied(true))
                  .catch(() => setCopied(false))
              }
            >
              {copied ? <Check size={14} /> : <Copy size={14} />} {copied ? 'Copied' : 'Copy key'}
            </button>
          </>
        ) : (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              act.mutate(async () => {
                const r = await request<{ key: string }>('/keys', 'POST', {
                  name,
                  access: runner ? 'operate' : access,
                });
                setIssued(r.key);
              });
            }}
          >
            <label>
              Name
              <input required value={name} onChange={(e) => setName(e.target.value)} />
            </label>
            <label>
              Access
              <select
                disabled={runner}
                value={runner ? 'operate' : access}
                onChange={(e) => setAccess(e.target.value)}
              >
                <option value="read">Read only (view jobs)</option>
                <option value="operate">Manage jobs and deployments</option>
              </select>
            </label>
            <button className="primary" disabled={act.isPending}>
              Create key
            </button>
          </form>
        )}
        {act.error && <p className="error">{act.error.message}</p>}
      </Modal>
      <Modal title="Revoke API key?" open={!!remove} close={() => setRemove('')}>
        <p>Applications using this key will lose access immediately.</p>
        <button
          disabled={act.isPending}
          onClick={() =>
            act.mutate(async () => {
              await request('/keys/' + remove, 'DELETE');
              setRemove('');
            })
          }
        >
          Revoke key
        </button>
        {act.error && <p className="error">{act.error.message}</p>}
      </Modal>
    </>
  );
}
