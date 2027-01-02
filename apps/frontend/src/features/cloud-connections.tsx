import { useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import Link from 'next/link';
import { useRouter } from 'next/router';

import { ArrowLeft, ChevronRight, Cloud, Plus } from 'lucide-react';
import { base, cache, date, labels, request, saveFile } from '../lib/api';
import {
  connectionsPath,
  connectionSchema,
  guides,
  providerNames,
  useConnections,
  routeOptions,
  type Connection,
  type Provider,
} from '../lib/connections';
import { Badge, Head, Modal, Panel, State } from '../components/ui';

export function CloudSettingsLink() {
  return (
    <Link className="cloud-settings-link" href="/settings/cloud-connections">
      <Cloud size={20} />
      <div>
        <strong>Cloud connections</strong>
        <small>Manage the accounts that run your GPU jobs.</small>
      </div>
      <ChevronRight size={16} />
    </Link>
  );
}

function RunnerConfigDownload({ id }: { id: string }) {
  const download = useMutation({
    mutationFn: async () => {
      const draft = await request(connectionsPath + '/' + encodeURIComponent(id) + '/runner-config');
      saveFile(new Blob([JSON.stringify(draft, null, 2)], { type: 'application/json' }), 'runner.json');
    },
  });
  return <>
    <button type="button" onClick={() => download.mutate()} disabled={download.isPending}>Download runner.json</button>
    {download.error && <p role="alert">{download.error.message}</p>}
  </>;
}

function Setup({
  provider,
  available,
  instructions,
  close,
}: {
  provider: Provider;
  available: boolean;
  instructions?: string;
  close: () => void;
}) {
  const [paired, setPaired] = useState<{ id: string; file: Blob }>();
  const guide = guides[provider],
    [name, setName] = useState(''),
    [region, setRegion] = useState(''),
    [values, setValues] = useState<Record<string, string>>({});
  const fields = available && provider !== 'aws' ? [] : guide.fields;
  const save = useMutation({
    mutationFn: async () => {
      const payload = {
        name: name.trim(),
        provider,
        region: region.trim(),
        configuration: Object.fromEntries(fields.map((f) => [f.key, values[f.key]?.trim()])),
      };
      if (!available) {
        saveFile(
          new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' }),
          provider + '-connection-draft.json',
        );
        return;
      }
      const created = await request<{ id: string; pairing?: unknown }>(connectionsPath, 'POST', payload);
      if (created.pairing) {
        const file = new Blob([JSON.stringify(created.pairing, null, 2)], { type: 'application/json' });
        setPaired({ id: created.id, file });
        saveFile(file, 'pairing.json');
      }

      await cache.invalidateQueries({ queryKey: [connectionsPath] });
    },
    onSuccess: () => {
      if (provider === 'aws' || !available) close();
    },
  });
  if (paired)
    return (
      <Modal open title={guide.name + ' runner setup'} close={close}>
        <p>
          Keep the downloaded pairing.json private. It authorizes one runner to receive jobs from
          this workspace.
        </p>
        <p>
          Download runner.json for {guide.name} in {region}. Fill in your pool, GPU price and approved image digest.
          Extract the runner archive and follow RUNNER.md to start it, then choose Test connection.
        </p>
        <button type="button" onClick={() => saveFile(paired.file, 'pairing.json')}>Download pairing.json again</button>
        <RunnerConfigDownload id={paired.id} />
        <a className="link" href={base + '/runner/source.tar.gz'} download>
          Download the SCOPE provider runner
        </a>
        <button onClick={close}>Done</button>
      </Modal>
    );
  return (
    <Modal
      open
      title={guide.name + ' setup'}
      close={() => {
        if (!save.isPending) close();
      }}
    >
      <p>
        {available && provider !== 'aws'
          ? `Pair a runner with your ${guide.name} account.`
          : guide.help}
      </p>
      <Link className="link" href={'/setup/cloud#' + provider}>Read the {guide.name} setup guide</Link>
      {instructions && <pre className="trust-instructions">{instructions}</pre>}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          save.mutate();
        }}
      >
        <label>
          Connection name
          <input
            maxLength={100}
            required
            pattern=".*\S.*"
            placeholder="Production GPUs"
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
        </label>
        {fields.map((f) => (
          <label key={f.key}>
            {f.label}
            <input
              required
              maxLength={256}
              autoComplete="off"
              spellCheck={false}
              pattern={f.pattern || '.*\\S.*'}
              placeholder={f.placeholder}
              value={values[f.key] || ''}
              onChange={(e) => setValues({ ...values, [f.key]: e.target.value })}
            />
          </label>
        ))}
        <label>
          Region
          <input
            required
            pattern={provider === 'aws' ? '[a-z]{2}-[a-z]+-[0-9]' : '[a-zA-Z0-9][a-zA-Z0-9.\\-]*'}
            maxLength={80}
            placeholder={guide.region}
            value={region}
            onChange={(e) => setRegion(e.target.value)}
          />
        </label>
        <small>Enter identifiers only. Keep provider credentials in your own environment.</small>
        {!available && (
          <p className="muted">
            Download these details for your operator. A draft cannot run jobs.
          </p>
        )}
        {save.error && (
          <p role="alert" className="error">
            {save.error.message}
          </p>
        )}
        <button className="primary" disabled={save.isPending}>
          {available ? 'Add connection' : 'Download setup draft'}
        </button>
      </form>
    </Modal>
  );
}
export function Connections() {
  const router = useRouter();
  const q = useConnections(),
    [selectedProvider, setProvider] = useState<Provider | null>(),
    [removing, setRemoving] = useState<Connection | null>(null),
    [message, setMessage] = useState('');
  const googleCloudShortcut = router.query.provider === 'gcp' &&
    (q.data?.supportedProviders ?? providerNames).includes('gcp');
  const provider = selectedProvider === undefined ? (googleCloudShortcut ? 'gcp' : null) : selectedProvider;
  const action = useMutation({
    mutationFn: async ({ c, remove }: { c: Connection; remove: boolean }) => {
      const path = connectionsPath + '/' + encodeURIComponent(c.id);
      if (remove) {
        await request(path, 'DELETE');
        setRemoving(null);
        setMessage('Connection disconnected.');
      } else {
        const result = connectionSchema.parse(await request(path + '/test', 'POST', {}));
        setMessage(c.name + ': ' + result.status + '.');
      }
    },
    onSettled: () => cache.invalidateQueries({ queryKey: [connectionsPath] }),
  });
  return (
    <>
      <Link className="back" href="/settings">
        <ArrowLeft size={14} />
        Settings
      </Link>
      <Head
        title="Cloud connections"
        sub="Choose which cloud accounts your workspace can use for GPU jobs."
      />
      <p><Link className="link" href="/setup/cloud">Provider setup and troubleshooting guides</Link></p>
      <State q={q}>
        {(catalog) => (
          <>
            {!catalog.available && (
              <div className="notice">
                This API uses operator-managed cloud accounts. You can prepare setup details here.
                Your operator must enable workspace connections to verify an account.
              </div>
            )}
            {catalog.available && !catalog.canRouteJobs && (
              <p className="notice">
                You can verify accounts here. Job routing currently uses the workspace default.
              </p>
            )}
            {catalog.available && (
              <Panel title="Workspace accounts">
                {catalog.connections.length ? (
                  <div className="table-scroll">
                    <table>
                      <thead>
                        <tr>
                          {[
                            'Connection',
                            'Cloud account',
                            'Region',
                            'Status',
                            'Last tested',
                            'Actions',
                          ].map((h) => (
                            <th key={h}>{h}</th>
                          ))}
                        </tr>
                      </thead>
                      <tbody>
                        {catalog.connections.map((c) => (
                          <tr key={c.id}>
                            <td>
                              {c.name}
                              <small className="cloud-label">{labels[c.provider]}</small>
                            </td>
                            <td>{c.account}</td>
                            <td>{c.region}</td>
                            <td>
                              <Badge value={c.status} />
                            </td>
                            <td>{date(c.testedAt ?? null)}</td>
                            <td>
                              <div className="toolbar">
                                <button
                                  disabled={action.isPending}
                                  onClick={() => {
                                    setMessage('');
                                    action.mutate({ c, remove: false });
                                  }}
                                >
                                  Test connection
                                </button>
                                {c.provider !== 'aws' && <RunnerConfigDownload id={c.id} />}
                                <button
                                  disabled={action.isPending}
                                  onClick={() => {
                                    action.reset();
                                    setRemoving(c);
                                  }}
                                >
                                  Disconnect
                                </button>
                              </div>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                ) : (
                  <p className="inset muted">Choose a provider below to add your first account.</p>
                )}
              </Panel>
            )}
            {action.error && !removing && (
              <p role="alert" className="error">
                {action.error.message}
                {' '}<Link className="link" href={'/setup/cloud#' + (action.variables?.c.provider ?? 'aws')}>Troubleshoot this connection</Link>
              </p>
            )}
            {message && <p role="status">{message}</p>}
            <Panel title="Providers">
              <div className="cloud-providers">
                {(catalog.supportedProviders ?? providerNames).map((p) => (
                  <div key={p}>
                    <span className={'provider ' + p}>
                      <i />
                      {guides[p].name}
                    </span>
                    <button aria-label={'Set up ' + guides[p].name} onClick={() => setProvider(p)}>
                      <Plus size={14} />
                      Set up
                    </button>
                  </div>
                ))}
              </div>
            </Panel>
            {provider && (
              <Setup
                provider={provider}
                available={catalog.available}
                instructions={catalog.setup?.[provider]?.instructions}
                close={() => setProvider(null)}
              />
            )}
            <Modal
              open={!!removing}
              close={() => {
                if (!action.isPending) setRemoving(null);
              }}
              title="Disconnect cloud account?"
            >
              <p>Future jobs will no longer be able to select {removing?.name}.</p>
              {action.error && (
                <p role="alert" className="error">
                  {action.error.message}
                </p>
              )}
              <button
                disabled={action.isPending}
                onClick={() => removing && action.mutate({ c: removing, remove: true })}
              >
                Confirm disconnect
              </button>
            </Modal>
          </>
        )}
      </State>
    </>
  );
}

export function useRunAccount(open: boolean) {
  const q = useConnections(open),
    [id, select] = useState('');
  const connections = q.data?.connections || [];
  const verified = connections.filter((c) => c.status === 'verified');
  const allowed = q.isSuccess && q.data.canRouteJobs;
  const selected = verified.find((c) => c.id === id);
  const valid = id ? !!(allowed && selected) : q.isSuccess && !q.data.requiresConnection;
  const field = (
    <div className="run-account">
      <label>
        Cloud account
        <select value={id} onChange={(e) => select(e.target.value)}>
          <option value="">
            {q.data?.requiresConnection
              ? 'Select your verified provider account'
              : 'Workspace default'}
          </option>
          {id && (!allowed || !selected) && (
            <option value={id} disabled>
              Previously selected account unavailable
            </option>
          )}
          {allowed &&
            verified.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name} · {labels[c.provider]}
              </option>
            ))}
        </select>
      </label>
      <small>
        {id && valid && selected
          ? 'Billed to ' + selected.account + ' · ' + selected.region
          : id
            ? 'Choose another verified cloud account.'
            : q.data?.requiresConnection
              ? 'Select the account your provider will bill.'
              : 'Your workspace operator configures the default execution environment. Review the placement estimate for any cloud costs.'}
      </small>
      {q.data?.requiresConnection && !id && (
        <Link className="link" href="/settings/cloud-connections">
          Connect a provider account to run jobs
        </Link>
      )}
      {q.isError && (
        <p role="alert">
          Cloud accounts could not be loaded.{' '}
          <button type="button" onClick={() => q.refetch()}>
            Retry
          </button>
        </p>
      )}
    </div>
  );
  return {
    select,
    field,
    valid,
    bound: !!id || !q.isSuccess || !!q.data.requiresConnection,
    provider: selected?.provider,
    estimateConnection: q.data?.canEstimateConnections ? id : undefined,
    options: () => routeOptions(id, connections, allowed),
  };
}
