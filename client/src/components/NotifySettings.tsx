import { useState } from 'react';
import { api } from '../api/client';
import { install, useInstall } from '../lib/install';
import { isStandalone, pushFailureMessage, turnOffPush, turnOnPush, usePush } from '../lib/push';
import type { PushStatus } from '../lib/push';
import type { ApiResponse } from '../types';
import { AppleInstallSteps } from './NotifyCard';

const LINE: Record<PushStatus, string> = {
  checking: 'Checking this device…',
  on: 'On for this device.',
  off: 'Off for this device.',
  'needs-install': 'Apple only allows notifications from apps on your Home Screen.',
  blocked: "Blocked for PK Food. Allow notifications for this site in your browser or phone settings, then come back.",
  unsupported: "This browser can't show notifications. Try Chrome, Edge or Safari.",
};

/** The permanent home for notifications and installing, on the profile screen. */
export function NotifySettings() {
  const status = usePush((s) => s.status);
  const prompt = useInstall((s) => s.prompt);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState('');

  const run = async (task: () => Promise<string>, failed: string | ((err: unknown) => string)) => {
    setBusy(true);
    setNote('');
    try {
      setNote(await task());
    } catch (err) {
      setNote(typeof failed === 'string' ? failed : failed(err));
    } finally {
      setBusy(false);
    }
  };

  const on = status === 'on';
  const canSwitch = on || status === 'off';

  const toggle = () =>
    run(async () => {
      if (on) await turnOffPush();
      else await turnOnPush();
      return '';
    }, on ? "That didn't work. Check your connection and try again." : pushFailureMessage);

  const test = () =>
    run(async () => {
      const { data } = await api.post<ApiResponse<{ sent: number }>>('/push/test');
      return data.data.sent > 0
        ? "Sent. If nothing shows up, check that your phone isn't on Do Not Disturb."
        : "It couldn't be delivered. Turn notifications off and on again.";
    }, "The test didn't send. Check your connection and try again.");

  return (
    <section className="card" style={{ padding: 20, marginTop: 16 }} aria-labelledby="notify-heading">
      <div style={{ display: 'flex', alignItems: 'center', gap: 16 }}>
        <div style={{ flex: 1, minWidth: 0 }}>
          <h2 id="notify-heading" className="notify-title">Notifications</h2>
          <p className="notify-text">{LINE[status]}</p>
        </div>
        {canSwitch && (
          <button
            type="button"
            role="switch"
            aria-checked={on}
            aria-labelledby="notify-heading"
            disabled={busy}
            onClick={toggle}
            className="notify-switch"
          >
            <span />
          </button>
        )}
      </div>

      {status === 'needs-install' && <AppleInstallSteps />}
      {(on || (prompt && !isStandalone())) && (
        <div className="notify-actions">
          {on && (
            <button type="button" onClick={test} disabled={busy} className="btn btn-outline btn-sm">
              Send a test
            </button>
          )}
          {prompt && !isStandalone() && (
            <button type="button" onClick={() => void install()} className="btn btn-outline btn-sm">
              Install the app
            </button>
          )}
        </div>
      )}
      <p aria-live="polite" className="notify-note">{note}</p>
    </section>
  );
}
