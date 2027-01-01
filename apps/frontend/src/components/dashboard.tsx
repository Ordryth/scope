import { preferences, tabStorage } from '../lib/browser-storage';
import { Suspense, useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import Link from 'next/link';
import { useRouter } from 'next/router';

import {
  Activity,
  ArrowRight,
  ArrowUpRight,
  Box,
  ChartNoAxesCombined,
  Cpu,
  LayoutGrid,
  LogOut,
  Menu,
  Monitor,
  Plug,
  Plus,
  Settings,
  Tag,
  Users,
  X,
} from 'lucide-react';
import {
  ApiError,
  cache,
  hostedSession,
  passwordAuth,
  key,
  request,
  tokenStore,
  useApi,
  type Identity,
} from '../lib/api';
import { brand } from '../lib/brand';
import { isPublicPage } from '../lib/seo';
import { FindPage } from './find-page';
import { PasswordSignIn } from './password-sign-in';
import styles from '../styles/dashboard.module.css';

const nav = [
  {
    title: 'Workspace',
    items: [
      ['Overview', '/overview', LayoutGrid],
      ['Marketplace', '/marketplace', Tag],
      ['GPU sessions', '/runpod', Cpu],
      ['Jobs', '/jobs', Activity],
      ['Team', '/team', Users],
    ],
  },
  {
    title: 'Manage',
    items: [
      ['Connect providers', '/connect', Plug],
      ['Deployments', '/deployments', Box],
      ['GPU desktops', '/desktop', Monitor],
      ['Usage', '/usage', ChartNoAxesCombined],
      ['Settings', '/settings', Settings],
    ],
  },
] as const;
function Logo() {
  return (
    <img
      src={brand.logo}
      width={118}
      height={28}
      alt={brand.name}
    />
  );
}
function Login() {
  const returnTo = location.pathname === '/login' ? '/overview' : location.pathname + location.search;
  const loginUrl = hostedSession
    ? '/v1/auth/login?returnTo=' + encodeURIComponent(returnTo)
    : brand.hostedUrl + '/v1/auth/login?returnTo=%2Foverview';
  return (
    <div className="login-layout">
      <header>
        <Link href="/" aria-label={brand.name + ' home'}><Logo /></Link>
        <a href={brand.links[0].url}>
          Documentation <ArrowUpRight size={15} />
        </a>
      </header>
      <main className="signin-main">
        <section className="login-form" aria-labelledby="signin-title">
          <h1 id="signin-title">Sign in to {brand.name}</h1>
          {passwordAuth ? <PasswordSignIn /> : <>
            <p>{hostedSession ? 'Sign in with your workspace email.' : 'Use email to sign in to hosted SCOPE or create an account.'}</p>
            <a className="button primary" href={loginUrl} referrerPolicy="no-referrer" onClick={() => {
              const token = location.hash.slice(1);
              if (hostedSession && location.pathname === '/join' && /^[\w-]{43}$/.test(token))
                tabStorage.setItem('scope.invite', token);
            }}>
              Continue with email <ArrowRight size={17} />
            </a>
          </>}
          <Link href="/gpus" className="browse">
            <Cpu size={16} /> Browse GPU marketplace <ArrowUpRight size={14} />
          </Link>
        </section>
      </main>
      <footer className="login-foot">
        <a href={brand.links[1].url}>
          GitHub <ArrowUpRight size={14} />
        </a>
      </footer>
    </div>
  );
}
type ScreenProps = { me?: Identity; signedIn: boolean };
type DashboardProps = { children: (props: ScreenProps) => ReactNode };
function App({ children }: DashboardProps) {
  const [token, setToken] = useState(''),
    [mounted, setMounted] = useState(false),
    [open, setOpen] = useState(false);
  const menuToggle = useRef<HTMLButtonElement>(null);
  const router = useRouter();
  const pathname = router.asPath.split(/[?#]/)[0];
  const [signedOut, setSignedOut] = useState(false);
  const [logoutError, setLogoutError] = useState('');
  const me = useApi<Identity>('/me', undefined, hostedSession ? !signedOut : !!token);
  const signedIn = hostedSession ? !!me.data && !signedOut && !me.isError : !!token;
  const logout = () => {
    tabStorage.removeItem(tokenStore);
    setSignedOut(true);
    setLogoutError('');
    cache.clear();
    setToken('');
  };
  useEffect(() => {
    setToken(key());
    setMounted(true);
    const end = () => logout();
    const sync = (event: StorageEvent) => {
      if (hostedSession && event.key === 'scope.session.logout') logout();
    };
    window.addEventListener('storage', sync);
    window.addEventListener('session-ended', end);
    return () => {
      window.removeEventListener('session-ended', end);
      window.removeEventListener('storage', sync);
    };
  }, []);
  useEffect(() => {
    document.documentElement.style.setProperty('--accent', brand.accent);
  }, []);
  useEffect(() => {
    setOpen(false);
  }, [pathname]);
  useEffect(() => {
    if (!open) return;
    const closeMenu = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      setOpen(false);
      menuToggle.current?.focus();
    };
    window.addEventListener('keydown', closeMenu);
    return () => window.removeEventListener('keydown', closeMenu);
  }, [open]);
  const publicPage = isPublicPage(router.pathname) || router.pathname === '/gpus/[id]';
  if (!publicPage && !mounted) return <main className="content" role="status">Opening your workspace…</main>;
  if (hostedSession && !publicPage && !signedOut) {
    if (me.isPending)
      return (
        <main className="content" role="status">
          Checking workspace session...
        </main>
      );
    if (me.isError && !(me.error instanceof ApiError && me.error.status === 401))
      return (
        <main className="content">
          <p role="alert">Workspace sign-in is unavailable.</p>
          <button onClick={() => me.refetch()}>Retry connection</button>{' '}
          <Link href="/gpus">Browse GPU marketplace</Link>
        </main>
      );
  }
  if (!signedIn && !publicPage) return <Login />;

  const role = me.data?.user?.role;
  const admin = !role || role === 'owner' || role === 'admin';
  const groups = nav.map(group => ({ ...group, items: group.items
    .filter(([, path]) => admin || !['/usage', '/connect'].includes(path))
    .filter(([, path]) => hostedSession || !['/runpod', '/marketplace', '/connect', '/team'].includes(path)) }));
  const isCurrent = (path: string) => pathname === path || pathname.startsWith(path + '/') ||
    (path === '/runpod' && pathname.startsWith('/session/'));
  const signOut = async () => {
    try {
      if (hostedSession) {
        await request('/auth/logout', 'POST', {});
        preferences.setItem('scope.session.logout', String(Date.now()));
      }
      logout();
    } catch {
      setLogoutError('Sign-out failed. Retry before leaving this browser.');
    }
  };
  return (
    <div className={signedIn ? styles.workspace : styles.public}>
      <a className="skip-link" href="#workspace-content">
        Skip to content
      </a>
      <header className={styles.header}>
        <div className={styles.topbar}>
          <Link href="/" aria-label={brand.name + ' home'}>
            <Logo />
          </Link>
          {!signedIn && <nav aria-label="Explore" className={styles.publicLinks}>
            <Link href="/gpus" aria-current={isCurrent('/gpus') ? 'page' : undefined}>Marketplace</Link>
            <Link href="/pricing" aria-current={isCurrent('/pricing') ? 'page' : undefined}>Pricing</Link>
          </nav>}
          <div className={styles.tools}>
            {signedIn ? (
              <>
                <FindPage signedIn role={role} />
                <button type="button" className={styles.signOut} onClick={() => void signOut()}>
                  <LogOut size={15} /> Sign out
                </button>
              </>
            ) : (
              <>
                <Link className={styles.docLink} href={brand.links[0].url}>Docs</Link>
                <Link className="button" href="/login">Sign in</Link>
              </>
            )}
            <button
              type="button"
              ref={menuToggle}
              className={styles.menuToggle}
              aria-label={open ? 'Close navigation' : 'Open navigation'}
              aria-expanded={open}
              aria-controls="workspace-nav"
              onClick={() => setOpen(!open)}
            >
              {open ? <X size={19} /> : <Menu size={19} />}
            </button>
          </div>
        </div>
      </header>
      <nav id="workspace-nav" aria-label="Main navigation" data-open={open}
        className={signedIn ? styles.sidebar : styles.mobilePublic}>
        {signedIn ? <>
          {me.data && (hostedSession
            ? <Link href="/team" className={styles.workspaceName} title="Switch workspace" onClick={() => setOpen(false)}>
                <Users size={15} /><span>{me.data.org.name}</span>
              </Link>
            : <div className={styles.workspaceName}><Users size={15} /><span>{me.data.org.name}</span></div>)}
          {role !== 'viewer' && hostedSession && <Link href="/start" className={'button primary ' + styles.start}
            aria-current={isCurrent('/start') ? 'page' : undefined} onClick={() => setOpen(false)}>
            <Plus size={17} /> Start GPU
          </Link>}
          {groups.map(group => <div key={group.title} className={styles.group} role="group" aria-label={group.title}>
            <span className={styles.groupLabel} aria-hidden="true">{group.title}</span>
            {group.items.map(([label, path, Icon]) => (
              <Link key={path} href={path} aria-current={isCurrent(path) ? 'page' : undefined} onClick={() => setOpen(false)}>
                <Icon size={17} strokeWidth={1.65} />{label}
              </Link>
            ))}
          </div>)}
          <div className={styles.sidebarFooter}>
            <Link href="/gpus" aria-current={isCurrent('/gpus') ? 'page' : undefined} onClick={() => setOpen(false)}>
              Public GPU catalog <ArrowUpRight size={13} />
            </Link>
            <Link href={brand.links[0].url} onClick={() => setOpen(false)}>Docs <ArrowUpRight size={13} /></Link>
          </div>
        </> : <>
          <Link href="/gpus" onClick={() => setOpen(false)}>Marketplace</Link>
          <Link href="/pricing" onClick={() => setOpen(false)}>Pricing</Link>
          <Link href={brand.links[0].url} onClick={() => setOpen(false)}>Docs</Link>
        </>}
      </nav>
      <main className="content" id="workspace-content" tabIndex={-1}>
        {logoutError && (
          <p role="alert" className="error">
            {logoutError}
          </p>
        )}
        {me.isError && token && (
          <div className="notice" role="alert">
            {me.error.message}
            <button onClick={() => me.refetch()}>Retry connection</button>
          </div>
        )}
        <Suspense fallback={<div className="skeleton" aria-label="Loading page" />}>
          {children({ me: me.data, signedIn })}
        </Suspense>
      </main>
    </div>
  );
}
export default function Dashboard({ children }: DashboardProps) {
  const [client] = useState(() => typeof window === 'undefined' ? new QueryClient() : cache);
  return (
    <QueryClientProvider client={client}>
      <App>{children}</App>
    </QueryClientProvider>
  );
}
