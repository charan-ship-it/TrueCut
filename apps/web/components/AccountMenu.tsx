'use client';
import { useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { useClerk } from '@clerk/nextjs';
import { I } from './icons';

export type ThemeChoice = 'light' | 'dark' | 'system';
type Me = { user: { id: string; name: string; email: string; image?: string | null }; auth: boolean; workspace?: { name: string | null }; role?: string; keys?: { anthropic?: string; elevenlabs?: string } };

const THEMES: { id: ThemeChoice; label: string; icon: (p: { size?: number }) => JSX.Element }[] = [
  { id: 'light', label: 'Light', icon: I.sun },
  { id: 'dark', label: 'Dark', icon: I.moon },
  { id: 'system', label: 'System', icon: I.monitor },
];
const SERVICES: [string, string][] = [['anthropic', 'AI'], ['eleven', 'Voice'], ['chromium', 'Render']];

/** Only rendered when sign-in is on, which is when the Clerk provider is mounted. */
function SignOutItem({ onDone }: { onDone: () => void }) {
  const { signOut } = useClerk();
  return <button type="button" className="am-item danger" onClick={() => { onDone(); signOut({ redirectUrl: '/' }); }}><I.logout size={16} /><span>Sign out</span></button>;
}

export default function AccountMenu({ me, health, theme, setTheme }: { me: Me | null; health: any; theme: ThemeChoice; setTheme: (t: ThemeChoice) => void }) {
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<{ bottom: number } | null>(null);
  const btn = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);

  const chk = (id: string) => health?.checks?.find((c: any) => c.id === id);
  // AI and Voice follow the keys this person's jobs will use (personal, workspace or server)
  const ready = (id: string) => (id === 'anthropic' ? (me?.keys ? me.keys.anthropic !== 'none' : chk(id)?.ok) : id === 'eleven' ? (me?.keys ? me.keys.elevenlabs !== 'none' : chk(id)?.ok) : chk(id)?.ok);
  const notReady = !!health && SERVICES.some(([id]) => !ready(id));
  const hint = health?.checks?.filter((c: any) => !ready(c.id)).map((c: any) => `${c.label}: ${c.hint}`).join('\n');

  const auth = !!me?.auth;
  const name = auth ? (me!.user.name || me!.user.email) : 'Local';
  const email = auth ? me!.user.email : '';
  const role = !auth ? 'Local' : me?.role === 'owner' ? 'Owner' : 'Member';
  const initials = (name.split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0]).join('') || '?').toUpperCase();

  const close = (refocus = false) => { setOpen(false); if (refocus) btn.current?.focus(); };
  const toggle = () => {
    if (!open && btn.current) setPos({ bottom: window.innerHeight - btn.current.getBoundingClientRect().top + 8 });
    setOpen((o) => !o);
  };

  useEffect(() => {
    if (!open) return;
    panel.current?.querySelector<HTMLElement>('[role=radio][tabindex="0"]')?.focus();
    const down = (e: MouseEvent) => { const t = e.target as Node; if (!panel.current?.contains(t) && !btn.current?.contains(t)) setOpen(false); };
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.preventDefault(); setOpen(false); btn.current?.focus(); } };
    document.addEventListener('mousedown', down); document.addEventListener('keydown', key);
    return () => { document.removeEventListener('mousedown', down); document.removeEventListener('keydown', key); };
  }, [open]);

  const onRadioKey = (e: React.KeyboardEvent, i: number) => {
    const d = e.key === 'ArrowRight' || e.key === 'ArrowDown' ? 1 : e.key === 'ArrowLeft' || e.key === 'ArrowUp' ? -1 : 0;
    if (!d) return;
    e.preventDefault();
    const n = (i + d + THEMES.length) % THEMES.length;
    setTheme(THEMES[n].id);
    requestAnimationFrame(() => panel.current?.querySelectorAll<HTMLElement>('[role=radio]')[n]?.focus());
  };

  return (
    <div className="am">
      <button ref={btn} type="button" className={`am-btn ${open ? 'open' : ''}`} aria-haspopup="dialog" aria-expanded={open} aria-label="Account" title={notReady ? hint : name} onClick={toggle}>
        <span className="am-av">
          {me?.user.image ? <img src={me.user.image} alt="" referrerPolicy="no-referrer" /> : <span>{initials}</span>}
          {notReady && <span className="am-warn" aria-label="A service is not ready" />}
        </span>
        <span className="am-who hide-c"><span className="am-name ell">{name}</span><span className="am-role">{role}</span></span>
        <span className="am-chev hide-c"><I.chevUpDown size={15} /></span>
      </button>
      {open && (
        <div ref={panel} className="am-panel" role="dialog" aria-label="Account" style={{ bottom: pos?.bottom ?? 60 }}>
          <div className="am-sec">
            <div className="am-nm">{name}</div>
            {email && <div className="am-em ell">{email}</div>}
            <div className="am-ws"><span className="ell" title={me?.workspace?.name || undefined}>{me?.workspace?.name || 'Workspace'}</span><span className="pill neu">{role}</span></div>
          </div>
          <div className="am-sec">
            <div className="am-lab" id="am-theme-l">Theme</div>
            <div className="am-seg" role="radiogroup" aria-labelledby="am-theme-l">
              {THEMES.map((t, i) => (
                <button key={t.id} type="button" role="radio" aria-checked={theme === t.id} tabIndex={theme === t.id ? 0 : -1} className={theme === t.id ? 'on' : ''} onClick={() => setTheme(t.id)} onKeyDown={(e) => onRadioKey(e, i)}>
                  <t.icon size={14} />{t.label}
                </button>
              ))}
            </div>
          </div>
          <div className="am-sec" title={hint || undefined}>
            <div className="am-lab">Services</div>
            <div className="am-svc">
              {SERVICES.map(([id, l]) => <span key={id}><span className={`dot ${ready(id) ? 'on' : chk(id) || me ? 'warn' : ''}`} />{l}</span>)}
            </div>
            {notReady && hint && <div className="am-hint">{hint}</div>}
          </div>
          <div className="am-sec am-links">
            <Link href="/settings?tab=profile" className="am-item" onClick={() => close()}><I.user size={16} /><span>Your profile</span></Link>
            <Link href="/settings" className="am-item" onClick={() => close()}><I.gear size={16} /><span>Settings</span></Link>
            {auth && <SignOutItem onDone={() => close()} />}
          </div>
        </div>
      )}
    </div>
  );
}
