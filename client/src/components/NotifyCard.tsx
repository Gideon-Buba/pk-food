import { useEffect, useState } from 'react';
import { Bell, BellRing, Share, Smartphone, SquarePlus } from 'lucide-react';
import type { ReactNode } from 'react';
import { install, useInstall } from '../lib/install';
import { isStandalone, pushFailureMessage, turnOnPush, usePush } from '../lib/push';
import type { Role } from '../types';

const SNOOZE_DAYS = 14;
type Kind = 'push' | 'ios' | 'install';

const snoozeKey = (kind: Kind): string => `pk-snooze-${kind}`;
const isSnoozed = (kind: Kind): boolean => Number(localStorage.getItem(snoozeKey(kind)) ?? 0) > Date.now();

/** Two taps, shown the way they look on the phone. */
export function AppleInstallSteps() {
  return (
    <ol className="notify-steps">
      <li>
        <span className="notify-step-icon"><Share size={18} aria-hidden="true" /></span>
        <span>Tap <b>Share</b> in your browser</span>
      </li>
      <li>
        <span className="notify-step-icon"><SquarePlus size={18} aria-hidden="true" /></span>
        <span>Choose <b>Add to Home Screen</b></span>
      </li>
      <li>
        <img src="/icons/icon-192.png" alt="" width={36} height={36} />
        <span>Open PK Food from there and sign in</span>
      </li>
    </ol>
  );
}

const PUSH_COPY: Record<Role, { title: string; body: string }> = {
  STAFF: { title: 'Know when your food is on its way up', body: "We'll send a notification when your order moves. Nothing else." },
  RUNNER: { title: 'Hear about orders as they come in', body: "We'll send a notification for new orders and when one is ready to collect." },
  ADMIN: { title: 'Hear about orders as they come in', body: "We'll send a notification for every new paid order." },
};

/** Offers the next useful step on this device: turn on notifications, or install the app. */
export function NotifyCard({ role = 'STAFF' }: { role?: Role }) {
  const status = usePush((s) => s.status);
  const prompt = useInstall((s) => s.prompt);
  const [, rerender] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [justOn, setJustOn] = useState(false);

  useEffect(() => {
    if (!justOn) return;
    const timer = setTimeout(() => setJustOn(false), 3500);
    return () => clearTimeout(timer);
  }, [justOn]);

  let kind: Kind | null = null;
  if (status === 'off') kind = 'push';
  else if (status === 'needs-install') kind = 'ios';
  else if (status !== 'checking' && prompt && !isStandalone()) kind = 'install';
  if (kind && isSnoozed(kind)) kind = null;

  const snooze = (which: Kind) => {
    localStorage.setItem(snoozeKey(which), String(Date.now() + SNOOZE_DAYS * 86_400_000));
    rerender((n) => n + 1);
  };

  const enable = async () => {
    setBusy(true);
    setError('');
    try {
      if ((await turnOnPush()) === 'on') setJustOn(true);
    } catch (err) {
      setError(pushFailureMessage(err));
    } finally {
      setBusy(false);
    }
  };

  let icon: ReactNode = <Bell size={20} aria-hidden="true" />;
  let title = '';
  let body: ReactNode = null;
  let action: ReactNode = null;

  if (justOn) {
    title = 'Notifications are on';
    body = <p className="notify-text">You can turn them off any time from your profile.</p>;
    icon = <BellRing size={20} aria-hidden="true" />;
  } else if (kind === 'push') {
    title = PUSH_COPY[role].title;
    body = <p className="notify-text">{PUSH_COPY[role].body}</p>;
    action = (
      <button type="button" onClick={enable} disabled={busy} className="btn btn-primary btn-sm">
        {busy ? 'Turning on…' : 'Turn on'}
      </button>
    );
  } else if (kind === 'ios') {
    icon = <Smartphone size={20} aria-hidden="true" />;
    title = 'Get order updates on this phone';
    body = (
      <>
        <p className="notify-text">Apple only allows notifications from apps on your Home Screen.</p>
        <AppleInstallSteps />
      </>
    );
  } else if (kind === 'install') {
    icon = <Smartphone size={20} aria-hidden="true" />;
    title = 'Keep PK Food on this device';
    body = <p className="notify-text">Install it to open full screen, straight from your apps.</p>;
    action = (
      <button type="button" onClick={() => void install()} className="btn btn-primary btn-sm">
        Install
      </button>
    );
  }

  if (!justOn && kind === null) return null;
  return (
    <section className="card notify-card" aria-live="polite">
      <span className="notify-icon">{icon}</span>
      <div style={{ flex: 1, minWidth: 0 }}>
        <h2 className="notify-title">{title}</h2>
        {body}
        {error && <p className="notify-error">{error}</p>}
        {!justOn && kind && (
          <div className="notify-actions">
            {action}
            <button type="button" onClick={() => snooze(kind)} className="btn btn-ghost btn-sm">
              Not now
            </button>
          </div>
        )}
      </div>
    </section>
  );
}
