import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { ClipboardList } from 'lucide-react';
import { nextOpening } from '../lib/storeHours';
import type { AppSettings } from '../types';

function greeting(): string {
  const h = new Date().getHours();
  if (h < 12) return 'Good Morning';
  if (h < 17) return 'Good Afternoon';
  return 'Good Evening';
}

function today(): string {
  return new Date().toLocaleDateString('en-NG', { weekday: 'long', day: 'numeric', month: 'long' });
}

interface MenuBannerProps {
  loading: boolean;
  userName: string;
  settings: AppSettings | null;
}

/** The greeting, with the canteen's shutter rolled down over it outside opening hours. */
export function MenuBanner({ loading, userName, settings }: MenuBannerProps) {
  const navigate = useNavigate();
  const closed = settings !== null && !settings.isOpen;
  const [, tick] = useState(0);

  useEffect(() => {
    if (!closed) return;
    const id = setInterval(() => tick((n) => n + 1), 15_000);
    return () => clearInterval(id);
  }, [closed]);

  const next = settings && nextOpening(settings);

  return (
    <section className={`menu-banner${closed ? ' is-closed' : ''}`}>
      <div className="menu-banner__photo" />
      <div className="menu-banner__tint" />

      <div className="menu-banner__greeting">
        {loading ? (
          <>
            <div style={{ height: 14, width: 120, background: 'rgba(255,255,255,0.2)', borderRadius: 6, marginBottom: 12 }} />
            <div style={{ height: 28, width: 260, maxWidth: '80%', background: 'rgba(255,255,255,0.2)', borderRadius: 6 }} />
          </>
        ) : (
          <>
            <p className="menu-banner__date">{today()}</p>
            <h2>
              {greeting()}, <span>{userName || 'there'}</span>
            </h2>
            <p>What would you like today?</p>
          </>
        )}
      </div>

      {next && (
        <div className="shutter">
          <h2>{next.title}</h2>
          <p className="shutter__opens">{next.opens}</p>
          {next.wait && <p className="shutter__wait">{next.wait}</p>}
          <button type="button" onClick={() => navigate('/orders')}>
            <ClipboardList size={16} aria-hidden="true" />
            My orders
          </button>
        </div>
      )}
    </section>
  );
}
