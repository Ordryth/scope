import type { ReactNode } from 'react';
import { ArrowUpRight, X, AlertCircle, Box, RotateCw } from 'lucide-react';
import * as Dialog from '@radix-ui/react-dialog';
import Link from 'next/link';

import type { UseQueryResult } from '@tanstack/react-query';
import { date, dollars, type Job, type Deployment, labels } from '../lib/api';
export function Head({ title, sub, actions }: { title: string; sub: string; actions?: ReactNode }) {
  return (
    <header className="page-head">
      <div>
        <h1>{title}</h1>
        <p>{sub}</p>
      </div>
      <div className="toolbar">{actions}</div>
    </header>
  );
}
export function State<T>({
  q,
  children,
}: {
  q: UseQueryResult<T, Error>;
  children: (v: T) => ReactNode;
}) {
  if (q.isError)
    return (
      <div className="notice" role="alert">
        <AlertCircle size={17} />
        <span>{q.error.message}</span>
        <button onClick={() => q.refetch()}>
          <RotateCw size={14} /> Retry
        </button>
      </div>
    );
  if (!q.data) return <div className="skeleton" aria-label="Loading" aria-busy="true" />;
  return <>{children(q.data)}</>;
}
export function Empty({ children }: { children: ReactNode }) {
  return (
    <div className="empty">
      <Box size={23} />
      <span>{children}</span>
    </div>
  );
}
export function Badge({ value }: { value: string }) {
  return (
    <span className={'badge ' + value}>
      <i />
      {value}
    </span>
  );
}
export function Panel({
  title,
  action,
  children,
}: {
  title: string;
  action?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="panel">
      <header>
        <h2>{title}</h2>
        {action}
      </header>
      {children}
    </section>
  );
}
export function Modal({
  title,
  open,
  close,
  children,
}: {
  title: string;
  open: boolean;
  close: () => void;
  children: ReactNode;
}) {
  return (
    <Dialog.Root open={open} onOpenChange={(v) => !v && close()}>
      <Dialog.Portal>
        <Dialog.Overlay className="overlay" />
        <Dialog.Content className="modal" aria-describedby={undefined}>
          <header>
            <Dialog.Title>{title}</Dialog.Title>
            <Dialog.Close className="icon" aria-label="Close">
              <X size={18} />
            </Dialog.Close>
          </header>
          {children}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
export function JobsTable({ jobs, deps = [] }: { jobs: Job[]; deps?: Deployment[] }) {
  return jobs.length ? (
    <div className="table-scroll">
      <table>
        <thead>
          <tr>
            {[
              'Job ID',
              'Deployment',
              'Status',
              'GPU',
              'Provider',
              'Cost',
              'Duration',
              'Created',
            ].map((v) => (
              <th key={v}>{v}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {jobs.map((j) => (
            <tr key={j.id}>
              <td>
                <Link className="mono link" href={'/jobs/' + j.id} title={j.id}>
                  {j.id.slice(0, 12)} <ArrowUpRight size={12} />
                </Link>
              </td>
              <td>
                {deps.find((d) => d.id === j.deploymentId)?.name || j.deploymentId.slice(0, 12)}
              </td>
              <td>
                <Badge value={j.status} />
              </td>
              <td>{j.gpuTypeUsed?.toUpperCase() || '—'}</td>
              <td>{labels[j.providerUsed || ''] || j.providerUsed || '—'}</td>
              <td>{dollars(j.cost?.totalCostUsd)}</td>
              <td>
                {j.startedAt
                  ? Math.max(
                      0,
                      Math.round(
                        ((j.completedAt ? Date.parse(j.completedAt) : Date.now()) -
                          Date.parse(j.startedAt)) /
                          1000,
                      ),
                    ) + 's'
                  : '—'}
              </td>
              <td>{date(j.createdAt)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  ) : (
    <Empty>No jobs match this view.</Empty>
  );
}
