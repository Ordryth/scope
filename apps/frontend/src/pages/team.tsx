import { useState, type FormEvent } from 'react';
import { CopyCode } from '../components/copy-code';
import { cache, request, useApi } from '../lib/api';
import styles from '../styles/team.module.css';

type Role = 'owner' | 'admin' | 'member' | 'viewer';
type Member = { id: string; email: string; name: string | null; role: Role; monthlyLimitCents: number | null; removedAt: string | null };
type Usage = { userId: string | null; provider: string; spentUsd: number; reservedUsd: number };
type Team = {
  workspace: { id: string; name: string; monthlyLimitAction: 'alert' | 'stop' };
  members: Member[];
  usage: Usage[];
  role: Role;
  canManage: boolean;
  canArchive: boolean;
  month: string;
  invites: { id: string; email: string; role: Role; expiresAt: string }[];
  alerts: { email: string; threshold: number; spentUsd: number }[];
  nativeSessions: { id: string; provider: 'runpod' | 'aws'; status: string; expiresAt: string; error: string | null;
    cleanupPending: boolean; email: string }[];
};
const dollars = (value: number) => new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(value);

function roleOptions(owner: boolean) {
  return <>
    <option value="member">Member</option>
    <option value="viewer">Viewer</option>
    {owner && <option value="admin">Admin</option>}
  </>;
}
function cents(form: FormData) {
  const raw = form.get('monthlyLimit');
  return typeof raw === 'string' && raw.trim() ? Math.round(Number(raw) * 100) : null;
}

export default function TeamPage() {
  const team = useApi<Team>('/team', 15000);
  const workspaces = useApi<{ currentId: string; workspaces: { id: string; name: string; role: Role }[] }>('/team/workspaces');
  const [pending, setPending] = useState(false);
  const [creating, setCreating] = useState(false);
  const [inviting, setInviting] = useState(false);
  const [editing, setEditing] = useState<Member>();
  const [invitation, setInvitation] = useState<{ inviteUrl: string; emailed: boolean }>();
  const [error, setError] = useState('');
  const data = team.data;

  async function change<T>(path: string, method: string, body?: object, reload = false) {
    if (pending) return;
    setPending(true);
    setError('');
    try {
      const result = await request<T>(path, method, body);
      if (reload) location.assign('/team');
      else await cache.invalidateQueries({ queryKey: ['/team'] });
      return result;
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not update the workspace.');
    } finally {
      setPending(false);
    }
  }

  async function invite(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const result = await change<{ inviteUrl: string; emailed: boolean }>('/team/invites', 'POST', {
      email: form.get('email'), role: form.get('role'), monthlyLimitCents: cents(form),
    });
    if (result) {
      setInvitation(result);
      setInviting(false);
    }
  }
  async function update(event: FormEvent<HTMLFormElement>, id: string) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    if (await change('/team/members/' + id, 'PATCH', { role: form.get('role'), monthlyLimitCents: cents(form) }))
      setEditing(undefined);
  }

  const spent = data?.usage.reduce((sum, row) => sum + row.spentUsd, 0) ?? 0;
  const reserved = data?.usage.reduce((sum, row) => sum + row.reservedUsd, 0) ?? 0;
  const providers = new Map<string, number>();
  for (const row of data?.usage ?? []) providers.set(row.provider, (providers.get(row.provider) ?? 0) + row.spentUsd);

  return <>
    <div className="page-head">
      <div><h1>Team</h1>{data && <p>{data.workspace.name}</p>}</div>
      <button type="button" onClick={() => setCreating(!creating)} disabled={pending}>Create workspace</button>
    </div>
    {workspaces.data && <label className={styles.field}>Active workspace
      <select aria-label="Active workspace" disabled={pending} value={workspaces.data.currentId}
        onChange={event => void change('/team/switch', 'POST', { id: event.target.value }, true)}>
        {workspaces.data.workspaces.map(workspace => <option key={workspace.id} value={workspace.id}>{workspace.name}</option>)}
      </select>
    </label>}
    {creating && <section className={`panel ${styles.editor}`}>
      <h2>Create workspace</h2>
      <form className={styles.form} onSubmit={event => {
        event.preventDefault();
        void change('/team/workspaces', 'POST', { name: new FormData(event.currentTarget).get('name') }, true);
      }}>
        <label className={styles.field}>Workspace name<input name="name" required maxLength={100} /></label>
        <div className={styles.actions}><button type="submit" className="primary" disabled={pending}>Create and switch</button>
          <button type="button" onClick={() => setCreating(false)}>Cancel</button></div>
      </form>
    </section>}
    {(error || team.error || workspaces.error) && <p className="error" role="alert">
      {error || team.error?.message || workspaces.error?.message}
    </p>}
    {team.isPending && <p role="status">Loading workspace…</p>}
    {data && <>
      <section className={`panel ${styles.editor}`} aria-labelledby="team-usage">
        <h2 id="team-usage">{data.canManage ? 'Workspace usage' : 'Your usage'} · {data.month} UTC</h2>
        <dl className={styles.totals}>
          <div><dt>Estimated compute cost</dt><dd>{dollars(spent)}</dd></div>
          <div><dt>Reserved for active work</dt><dd>{dollars(reserved)}</dd></div>
        </dl>
        <div aria-live="polite">
          {data.alerts.map(alert => <p key={alert.email} className="notice">
            {alert.email} reached {alert.threshold}% of their monthly limit. Estimated spend {dollars(alert.spentUsd)}.
          </p>)}
        </div>
        {data.canManage && <label className={styles.field}>When a member reaches 100% of their monthly limit
          <select value={data.workspace.monthlyLimitAction} disabled={pending} onChange={event => {
            const action = event.target.value;
            if (action === 'stop' && !confirm('Automatically terminate running GPU sessions at the limit? Their local files may be deleted.')) return;
            void change('/team/monthly-limit-action', 'PATCH', { action });
          }}>
            <option value="alert">Show an alert</option>
            <option value="stop">Stop running sessions</option>
          </select>
        </label>}
        {!!providers.size && <dl className={styles.actions}>
          {[...providers].sort((a, b) => b[1] - a[1]).map(([provider, cost]) =>
            <div key={provider}><span>{provider} </span><strong>{dollars(cost)}</strong></div>)}
        </dl>}
      </section>
      {!!data.nativeSessions.length && <section className={`panel ${styles.editor}`}>
        <h2>Direct GPU sessions</h2>
        {data.nativeSessions.map(session => <div key={session.id}>
          <p>{session.email} · {session.provider === 'aws' ? 'AWS' : 'RunPod'} · {session.cleanupPending ? 'Cleanup pending' : session.status}
            {' · Deadline '}{new Date(session.expiresAt).toLocaleString()}</p>
          {session.error && <p className="notice" role="alert">{session.error}</p>}
          {!session.error && Date.parse(session.expiresAt) <= Date.now() &&
            <p className="notice" role="alert">The deadline has passed. The machine may still be billing.</p>}
          {data.role !== 'viewer' && !session.cleanupPending && <button type="button" disabled={pending} onClick={() => {
            if (confirm('Terminate this machine? Files stored on it may be deleted.'))
              void change('/sessions/' + session.provider + '/' + session.id + '/stop', 'POST');
          }}>Stop GPU</button>}
        </div>)}
      </section>}
      <section className="panel" aria-labelledby="team-members">
        <header><h2 id="team-members">{data.canManage ? 'Members' : 'Your membership'}</h2>
          {data.canManage && <button type="button" onClick={() => { setInviting(!inviting); setInvitation(undefined); }}>
            Invite member
          </button>}</header>
        <div className="table-scroll">
          <table>
            <thead><tr><th scope="col">Email</th><th scope="col">Role</th><th scope="col">Monthly limit</th>
              <th scope="col">Used this month</th>{data.canManage && <th scope="col">Actions</th>}</tr></thead>
            <tbody>{data.members.map(member => {
              const usage = data.usage.filter(row => row.userId === member.id);
              const used = usage.reduce((sum, row) => sum + row.spentUsd, 0);
              const held = usage.reduce((sum, row) => sum + row.reservedUsd, 0);
              const editable = data.canManage && !member.removedAt && member.role !== 'owner' &&
                (data.role === 'owner' || member.role !== 'admin');
              return <tr key={member.id}>
                <th scope="row">{member.email}{member.removedAt && <small className={styles.muted}> · Removed</small>}</th>
                <td className={styles.role}>{member.role}</td>
                <td>{member.monthlyLimitCents === null ? 'Unlimited' : dollars(member.monthlyLimitCents / 100)}</td>
                <td>{dollars(used)}{held > 0 && <small className={styles.muted}> + {dollars(held)} reserved</small>}
                  {!!member.monthlyLimitCents && <progress className={styles.progress} aria-label={'Monthly limit used by ' + member.email}
                    max={member.monthlyLimitCents / 100} value={Math.min(used, member.monthlyLimitCents / 100)} />}</td>
                {data.canManage && <td>{editable && <div className={styles.actions}>
                  <button type="button" disabled={pending} aria-label={'Edit ' + member.email} onClick={() => setEditing(member)}>Edit</button>
                  <button type="button" disabled={pending} aria-label={'Remove ' + member.email} onClick={() => {
                    if (confirm('Remove ' + member.email + ' from this workspace?'))
                      void change('/team/members/' + member.id, 'DELETE');
                  }}>Remove</button>
                </div>}</td>}
              </tr>;
            })}</tbody>
          </table>
        </div>
      </section>
      {inviting && <section className={`panel ${styles.editor}`}>
        <h2>Invite a member</h2>
        <form className={styles.form} onSubmit={invite}>
          <label className={styles.field}>Email<input name="email" type="email" required maxLength={255} /></label>
          <label className={styles.field}>Role<select name="role" aria-label="Invitation role">{roleOptions(data.role === 'owner')}</select></label>
          <label className={styles.field}>Monthly limit (USD)<input name="monthlyLimit" type="number" min="0" max="1000000"
            step=".01" placeholder="Unlimited" /></label>
          <div className={styles.actions}><button className="primary" type="submit" disabled={pending}>Create invitation</button>
            <button type="button" onClick={() => setInviting(false)}>Cancel</button></div>
        </form>
      </section>}
      {invitation && <section className={`panel ${styles.editor}`}>
        <h2>{invitation.emailed ? 'Invitation emailed' : 'Invitation link ready'}</h2>
        {!invitation.emailed && <p>Share this link with the invited email address.</p>}
        <CopyCode label="Copy invitation link" code={invitation.inviteUrl} />
      </section>}
      {editing && <section className={`panel ${styles.editor}`}>
        <h2>Edit {editing.email}</h2>
        <form className={styles.form} onSubmit={event => void update(event, editing.id)}>
          <label className={styles.field}>Role<select name="role" aria-label="Member role" defaultValue={editing.role}>
            {roleOptions(data.role === 'owner')}</select></label>
          <label className={styles.field}>Monthly limit (USD)<input name="monthlyLimit" type="number" min="0" max="1000000"
            step=".01" placeholder="Unlimited" defaultValue={editing.monthlyLimitCents === null ? '' : editing.monthlyLimitCents / 100} /></label>
          <div className={styles.actions}><button className="primary" type="submit" disabled={pending}>Save changes</button>
            <button type="button" onClick={() => setEditing(undefined)}>Cancel</button></div>
        </form>
      </section>}
      {!!data.invites.length && <section className={`panel ${styles.editor}`}>
        <h2>Pending invitations</h2>
        {data.invites.map(invite => <div className={styles.actions} key={invite.id}>
          <span>{invite.email} · {invite.role} · Expires {invite.expiresAt.slice(0, 10)}</span>
          <button type="button" disabled={pending} aria-label={'Revoke ' + invite.email}
            onClick={() => void change('/team/invites/' + invite.id, 'DELETE')}>Revoke</button>
        </div>)}
      </section>}
      {data.canArchive && <button type="button" disabled={pending} onClick={() => {
        if (confirm('Archive this workspace and revoke member access?')) void change('/team/workspace', 'DELETE', undefined, true);
      }}>Archive workspace</button>}
    </>}
  </>;
}
