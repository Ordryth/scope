import { preferences, tabStorage } from '../lib/browser-storage';
import { Suspense, useEffect, useState } from 'react';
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
  Settings,
  Tag,
  X,
} from 'lucide-react';
import {
  ApiError,
  cache,
  hostedSession,
  key,
  request,
  tokenStore,
  useApi,
  type Identity,
} from '../lib/api';
import { brand } from '../lib/brand';
import { isPublicPage } from '../lib/seo';
import { FindPage } from './find-page';

const nav = [
  {
    title: 'Workspace',
    items: [
      ['Overview', '/overview', LayoutGrid],
      ['Jobs', '/jobs', Activity],
      ['GPU desktops', '/desktop', Monitor],
      ['Deployments', '/deployments', Box],
    ],
  },
  {
    title: 'Compute',
    items: [
      ['GPU marketplace', '/gpus', Cpu],
      ['Usage', '/usage', ChartNoAxesCombined],
      ['Pricing', '/pricing', Tag],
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
        <Logo />
        <a href={brand.links[0].url}>
          Documentation <ArrowUpRight size={15} />
        </a>
      </header>
      <main className="signin-main">
        <section className="login-form" aria-labelledby="signin-title">
          <h1 id="signin-title">Sign in to {brand.name}</h1>
          <p>{hostedSession ? 'Sign in with your workspace email.' : 'Use email to sign in to hosted SCOPE or create an account.'}</p>
          <a className="button primary" href={loginUrl} referrerPolicy="no-referrer">
            Continue with email <ArrowRight size={17} />
          </a>
          <Link href="/gpus" className="browse">
            <Cpu size={16} /> Browse GPU marketplace <ArrowUpRight size={14} />
          </Link>
          <a className="browse" href={brand.links[0].url}>
            Set up your own SCOPE workspace <ArrowUpRight size={14} />
          </a>
        </section>
      </main>
      <footer className="login-foot">
        <span>Developer console</span>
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

  const links = nav
    .flatMap((group) => [...group.items])
    .filter(([, path]) => signedIn || path === '/gpus' || path === '/pricing');
  return (
    <div className="workspace">
      <a className="skip-link" href="#workspace-content">
        Skip to content
      </a>
      <header className="console-header">
        <div className="topbar">
          <Link href="/" aria-label={brand.name + ' home'}>
            <Logo />
          </Link>
          <nav aria-label="Explore" className="explore-nav">
            <Link
              href="/gpus"
              aria-current={
                pathname === '/gpus' || pathname.startsWith('/gpus/') ? 'page' : undefined
              }
            >
              Marketplace
            </Link>
            <Link href="/pricing" aria-current={pathname === '/pricing' ? 'page' : undefined}>
              Pricing
            </Link>
          </nav>
          {me.data && <span className="org-name">{me.data.org.name}</span>}
          <div className="tools">
            <FindPage signedIn={signedIn} />
            <a className="docs" href={brand.links[0].url}>
              Docs <ArrowUpRight size={13} />
            </a>
            {signedIn ? (
              <button
                onClick={async () => {
                  try {
                    if (hostedSession) {
                      await request('/auth/logout', 'POST', {});
                      preferences.setItem('scope.session.logout', String(Date.now()));
                    }
                    logout();
                  } catch {
                    setLogoutError('Sign-out failed. Retry before leaving this browser.');
                  }
                }}
              >
                <LogOut size={14} /> Sign out
              </button>
            ) : (
              <Link className="button primary" href="/login">
                Sign in
              </Link>
            )}
            <button
              className="icon mobile-toggle"
              aria-label={open ? 'Close navigation' : 'Open navigation'}
              aria-expanded={open}
              aria-controls="workspace-nav"
              onClick={() => setOpen(!open)}
            >
              {open ? <X /> : <Menu />}
            </button>
          </div>
        </div>
        <nav
          id="workspace-nav"
          aria-label="Main navigation"
          className={'tabs' + (signedIn ? '' : ' public-tabs') + (open ? ' open' : '')}
        >
          {links.map(([label, path, Icon]) => (
            <Link
              aria-current={
                pathname === path || pathname.startsWith(path + '/') ? 'page' : undefined
              }
              className={path === '/gpus' || path === '/pricing' ? 'explore-menu-link' : undefined}
              key={path}
              href={path}
              onClick={() => setOpen(false)}
            >
              <Icon size={15} />
              {label}
            </Link>
          ))}
          {signedIn && (
            <Link
              aria-current={pathname.startsWith('/settings') ? 'page' : undefined}
              href="/settings"
              onClick={() => setOpen(false)}
            >
              <Settings size={15} />
              Settings
            </Link>
          )}
        </nav>
      </header>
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
