'use client';
import { createContext, useContext, useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import { api, fileUrl, timeAgo } from './api';
import { I, TrueCutMark } from './icons';
import { DIRECTIONS } from '@truecut/engine/styles.js';
import AccountMenu, { type ThemeChoice } from './AccountMenu';

type Row = { id: string; name: string; stage: string; updatedAt: string; scenes: number; renders: number; thumb: string | null; video: string | null; style: string; favorite: boolean; busy: boolean; length: number; last: string; creator?: { name: string; image?: string | null } | null };
type Me = { user: { id: string; name: string; email: string; image?: string | null }; auth: boolean; workspace?: { name: string | null }; local?: boolean; role?: string; keys?: { anthropic?: string; elevenlabs?: string } };
const Shared = createContext<{ projects: Row[] | null; refresh: () => void; health: any; me: Me | null }>({ projects: null, refresh: () => {}, health: null, me: null });
export const useShared = () => useContext(Shared);

export default function Shell({ children }: { children: React.ReactNode }) {
  const path = usePathname();
  return <App>{children}</App>;
}

function App({ children }: { children: React.ReactNode }) {
  const path = usePathname(); const r = useRouter();
  const [me, setMe] = useState<Me | null>(null);
  const [blocked, setBlocked] = useState<{ message: string } | null>(null);
  const [projects, setProjects] = useState<Row[] | null>(null);
  const [health, setHealth] = useState<any>(null);
  const [collapsed, setCollapsed] = useState(false);
  const [q, setQ] = useState('');
  const [theme, setThemeState] = useState<ThemeChoice>('dark');
  const setTheme = (t: ThemeChoice) => { setThemeState(t); try { localStorage.setItem('nm-theme', t); } catch {} };
  const [reelOpen, setReelOpen] = useState(true);
  const refresh = () => api('/api/projects').then(setProjects).catch(() => setProjects([]));
  useEffect(() => { const load = () => api('/api/me').then((m) => { setMe(m); setBlocked(null); }).catch((e) => { if (BLOCKED.has(e.code)) setBlocked({ message: e.message }); }); load(); window.addEventListener('tc-me', load); return () => window.removeEventListener('tc-me', load); }, []);
  useEffect(() => { refresh(); api('/api/health').then(setHealth).catch(() => {}); try { const t = localStorage.getItem('nm-theme'); if (t === 'light' || t === 'dark' || t === 'system') setThemeState(t); setCollapsed(localStorage.getItem('nm-side') === '1'); setReelOpen(localStorage.getItem('nm-reel') !== '0'); } catch {} }, []);
  useEffect(() => { const busy = projects?.some((p) => p.busy); const t = setInterval(refresh, busy ? 2500 : 10000); return () => clearInterval(t); }, [projects]);
  useEffect(() => { refresh(); }, [path]);
  // "system" resolves to light or dark and keeps following the OS while it is chosen
  useEffect(() => {
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const apply = () => { document.documentElement.dataset.theme = theme === 'system' ? (mq.matches ? 'dark' : 'light') : theme; };
    apply();
    if (theme !== 'system') return;
    mq.addEventListener('change', apply); return () => mq.removeEventListener('change', apply);
  }, [theme]);
  const toggleReel = () => setReelOpen((o) => { try { localStorage.setItem('nm-reel', o ? '0' : '1'); } catch {} return !o; });
  useEffect(() => {
    const k = (e: KeyboardEvent) => {
      const typing = /INPUT|TEXTAREA|SELECT/.test((e.target as HTMLElement)?.tagName) || (e.target as HTMLElement)?.isContentEditable;
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); setCollapsed(false); setTimeout(() => document.getElementById('nm-search')?.focus(), 30); }
      if (!typing && e.key.toLowerCase() === 'n' && !e.metaKey && !e.ctrlKey) { e.preventDefault(); r.push('/'); setTimeout(() => document.getElementById('nm-composer')?.focus(), 80); }
      if ((e.metaKey || e.ctrlKey) && e.key === '\\') { e.preventDefault(); toggle(); }
    };
    window.addEventListener('keydown', k); return () => window.removeEventListener('keydown', k);
  }); // eslint-disable-line
  const toggle = () => setCollapsed((c) => { try { localStorage.setItem('nm-side', c ? '0' : '1'); } catch {} return !c; });
  const list = useMemo(() => (projects || []).filter((p) => !q || p.name.toLowerCase().includes(q.toLowerCase())), [projects, q]);
  const cur = path.startsWith('/p/') ? path.split('/')[2] : '';

  if (blocked) return <Blocked message={blocked.message} />;
  return (
    <Shared.Provider value={{ projects, refresh, health, me }}>
      <div className={`app ${collapsed ? 'collapsed' : ''}`}>
        <aside className="side">
          <div className="row between" style={{ paddingRight: 2 }}>
            <Link href="/" className="brand" aria-label="TrueCut by AIX">
              {/* the logo is one mark, the app icon, so it is identical in light and dark and identical to the collapsed sidebar, the chat avatar and the tab icon; only the wordmark follows the theme */}
              <span className="hide-c brand-lockup"><img className="lk-on-dark" src="/brand/truecut-lockup-tile-on-dark.svg" alt="TrueCut by AIX" /><img className="lk-on-light" src="/brand/truecut-lockup-tile-on-light.svg" alt="" /></span>
              <span className="show-c"><TrueCutMark /></span>
            </Link>
            <button className="btn ghost icon sm hide-c" title="Collapse sidebar (⌘\)" onClick={toggle}><I.side /></button>
          </div>
          {collapsed && <button className="navrow" title="Expand sidebar" onClick={toggle}><I.side /></button>}
          <div className="searchbox hide-c">
            <I.search size={15} />
            <input id="nm-search" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search" aria-label="Search videos" />
            <span className="keys"><span className="kbd">⌘</span><span className="kbd">K</span></span>
          </div>
          <Link href="/" className="navrow" onClick={() => setTimeout(() => document.getElementById('nm-composer')?.focus(), 80)} title="New video (N)"><span className="ic plus"><I.plus /></span><span className="hide-c">New video</span><span className="kbd hide-c">N</span></Link>
          <nav className="navgroup" aria-label="Main">
            <Link href="/" className={`navrow ${path === '/' ? 'on' : ''}`} title="Studio"><span className="ic"><I.home /></span><span className="hide-c">Studio</span></Link>
            <Link href="/videos" className={`navrow ${path === '/videos' ? 'on' : ''}`} title="Videos"><span className="ic"><I.film /></span><span className="hide-c">Videos</span></Link>
            <Link href="/library" className={`navrow ${path === '/library' ? 'on' : ''}`} title="Screenshot library"><span className="ic"><I.image /></span><span className="hide-c">Library</span></Link>
            <Link href="/directions" className={`navrow ${path === '/directions' ? 'on' : ''}`} title="Directions"><span className="ic"><I.palette /></span><span className="hide-c">Directions</span></Link>
          </nav>
          <button type="button" className="grouphd hide-c" aria-expanded={reelOpen} onClick={toggleReel}>
            <span>{me?.auth ? 'Team reel' : 'Your reel'}{projects ? ` · ${projects.length}` : ''}</span>
            <span className={`gchev ${reelOpen ? '' : 'shut'}`}><I.chevDown size={14} /></span>
          </button>
          <div className="reel hide-c" hidden={!reelOpen}>
            {projects === null ? [0, 1, 2].map((i) => <div key={i} className="reelitem"><span className="poster" /><span className="grow"><span className="t" style={{ display: 'block', width: '70%', height: 10, background: 'var(--panel3)', borderRadius: 4 }} /></span></div>)
              : list.length === 0 ? <div className="dim xs" style={{ padding: '6px 9px' }}>{q ? 'No matches.' : 'Your videos will appear here.'}</div>
              : list.map((p) => (
                <Link key={p.id} href={`/p/${p.id}`} className={`reelitem ${cur === p.id ? 'on' : ''}`}>
                  <span className="poster" style={{ backgroundImage: p.thumb ? `url(${fileUrl(p.id, p.thumb)})` : undefined, ['--pa' as any]: DIRECTIONS[p.style]?.palette.accent }} />
                  <span className="grow" style={{ minWidth: 0 }}>
                    <span className="t ell" style={{ display: 'block' }}>{p.name}</span>
                    <span className="s row" style={{ gap: 6 }}>{p.busy ? <><span className="dot busy" />Nick is working…</> : <>{p.renders ? `${p.renders} render${p.renders > 1 ? 's' : ''}` : stageLabel(p.stage)} · {timeAgo(p.updatedAt)}{me?.auth && p.creator?.name && p.creator.name !== me.user.name ? ` · ${p.creator.name.split(' ')[0]}` : ''}</>}</span>
                  </span>
                </Link>))}
          </div>
          {(collapsed || !reelOpen) && <div className="grow" />}
          <div className="sidefoot">
            <Link href="/settings" className={`navrow ${path.startsWith('/settings') ? 'on' : ''}`} title="Settings"><span className="ic"><I.gear /></span><span className="hide-c">Settings</span></Link>
            <div className="footline" />
            <AccountMenu me={me} health={health} theme={theme} setTheme={setTheme} />
          </div>
        </aside>
        <main className="main">{children}</main>
      </div>
      <div className="grain" />
    </Shared.Provider>
  );
}
const BLOCKED = new Set(['no_agent_access', 'no_org', 'switched_off', 'not_in_catalog']);
/** Signed in through AIX Core but not allowed in (not enabled for the organisation, no organisation chosen, switched off). */
function Blocked({ message }: { message: string }) {
  const core = (process.env.NEXT_PUBLIC_CORE_APP_URL || '').replace(/\/$/, '');
  return (
    <div className="signin"><div className="signin-card">
      <TrueCutMark size={44} /><h1 className="serif">TrueCut</h1>
      <p className="muted">{message}</p>
      {core && <a className="btn primary" href={core}>Open AIX Core</a>}
    </div></div>
  );
}
export const stageLabel = (s: string) => ({ sources: 'Reading', facts: 'Facts ready', questions: 'Waiting on you', storyboard: 'Storyboard', voice: 'Voicing', render: 'Ready to render', done: 'Rendered' } as any)[s] || s;
