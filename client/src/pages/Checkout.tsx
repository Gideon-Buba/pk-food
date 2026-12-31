import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { ChevronLeft, CreditCard, MapPin, Phone } from 'lucide-react';
import toast from 'react-hot-toast';
import { api } from '../api/client';
import { lineSavings, lineTotal, useCartStore } from '../store/cart';
import { FLOORS } from '../constants/floors';
import type { FloorValue } from '../constants/floors';
import { nextOpening, useSettings } from '../lib/storeHours';
import { intlPhone, localPhone } from '../lib/phone';
import type { ApiResponse, Order, User } from '../types';
import { PENDING_ORDER_KEY } from '../lib/pendingOrder';

// Shown until the settings load; the server always charges the live admin setting.
const FALLBACK_DELIVERY_FEE = Number(import.meta.env.VITE_DELIVERY_FEE ?? 300);
const FALLBACK_PACKAGING_FEE = Number(import.meta.env.VITE_PACKAGING_FEE ?? 50);

const WINGS = ['A', 'B', 'C'];

interface FlutterwaveInitData { link: string; }

export default function Checkout() {
  const navigate = useNavigate();
  const { items, itemsTotal } = useCartStore();
  const [floor, setFloor] = useState<FloorValue | ''>('');
  const [officeNumber, setOfficeNumber] = useState('');
  const [phone, setPhone] = useState('');
  const [saved, setSaved] = useState<User | null>(null);
  const [remember, setRemember] = useState(true);
  const [loading, setLoading] = useState(false);
  const settings = useSettings();
  const packagingFeePerUnit = settings?.packagingFee ?? FALLBACK_PACKAGING_FEE;
  const deliveryFee = settings?.deliveryFeeCharged ?? FALLBACK_DELIVERY_FEE;
  const closed = settings !== null && !settings.isOpen ? nextOpening(settings) : null;

  // Start from the details on the profile, without replacing anything already typed.
  useEffect(() => {
    api.get<ApiResponse<User>>('/auth/me')
      .then(({ data: { data: me } }) => {
        const wing = me.officeNumber ?? '';
        setSaved(me);
        setFloor(f => f || (me.floor ?? ''));
        setOfficeNumber(w => w || (WINGS.includes(wing) ? wing : ''));
        setPhone(p => p || localPhone(me.phone));
      })
      .catch(() => undefined); // the form still works, just empty
  }, []);

  const detailsChanged = saved !== null && floor !== '' && officeNumber !== '' && phone !== '' &&
    (floor !== saved.floor || officeNumber !== saved.officeNumber || intlPhone(phone) !== saved.phone);

  if (items.length === 0) { navigate('/cart'); return null; }

  const subtotal = itemsTotal();
  const savings = items.reduce((s, ci) => s + lineSavings(ci), 0);
  const packagingUnits = items.reduce((s, ci) => s + (ci.menuItem.requiresPackaging ? ci.quantity : 0), 0);
  const packagingFee = packagingUnits * packagingFeePerUnit;
  const total = subtotal + deliveryFee + packagingFee;

  const apiMessage = (err: unknown): string => {
    const e = err as { response?: { data?: { message?: string } } };
    return e.response?.data?.message ?? 'Something went wrong. Please try again.';
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setLoading(true);
    try {
      // A previous checkout that never got paid is still holding stock — release it.
      const previous = localStorage.getItem(PENDING_ORDER_KEY);
      if (previous) {
        localStorage.removeItem(PENDING_ORDER_KEY);
        await api.delete(`/orders/${previous}`).catch(() => undefined);
      }
      const orderRes = await api.post<ApiResponse<Order>>('/orders', {
        items: items.map(({ menuItem, quantity, selectedSides }) => ({
          menuItemId: menuItem.id,
          quantity,
          sideIds: selectedSides.map((s) => s.id),
        })),
        floor, officeNumber, phone,
      });
      localStorage.setItem(PENDING_ORDER_KEY, orderRes.data.data.id);
      if (remember && detailsChanged) {
        // Best effort: failing to remember the details shouldn't stop the order.
        await api.patch('/auth/profile', {
          name: saved.name || undefined, phone: intlPhone(phone), floor, officeNumber,
        }).catch(() => undefined);
      }
      const payRes = await api.post<ApiResponse<FlutterwaveInitData>>('/payments/initialize', { orderId: orderRes.data.data.id });
      // The cart is cleared only once payment is confirmed, so backing out of
      // Flutterwave doesn't lose it.
      window.location.href = payRes.data.data.link;
    } catch (err: unknown) {
      toast.error(apiMessage(err));
      setLoading(false);
    }
  };

  return (
    <div style={{ minHeight: '100dvh', background: 'var(--gray-50)' }}>
      <header className="nav-header">
        <div className="nav-inner">
          <button className="btn btn-ghost btn-icon-sm" onClick={() => navigate('/cart')}><ChevronLeft size={20} /></button>
          <span style={{ fontWeight: 700, fontSize: 16 }}>Checkout</span>
        </div>
      </header>

      <div className="page-wrap" style={{ maxWidth: 840 }}>
        <div className="checkout-grid" style={{ display: 'grid', gridTemplateColumns: '1fr 340px', gap: 20, alignItems: 'start' }}>
          {/* Left column */}
          <div className="card" style={{ padding: 24 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 20 }}>
              <div style={{ width: 36, height: 36, borderRadius: 'var(--radius-md)', background: 'var(--primary-subtle)', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                <MapPin size={18} color="var(--primary)" />
              </div>
              <h2 style={{ fontSize: 16, fontWeight: 700, letterSpacing: '-0.02em' }}>Delivery details</h2>
            </div>
            <form onSubmit={handleSubmit} style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
              <div className="form-group">
                <label className="label" htmlFor="floor">Floor</label>
                <select id="floor" className="input" value={floor} onChange={e => setFloor(e.target.value as FloorValue)} required>
                  <option value="">Select floor</option>
                  {FLOORS.map(f => <option key={f.value} value={f.value}>{f.label}</option>)}
                </select>
              </div>
              <div className="form-group">
                <label className="label" htmlFor="office">Wing</label>
                <select id="office" className="input" value={officeNumber} onChange={e => setOfficeNumber(e.target.value)} required>
                  <option value="">Select wing</option>
                  {WINGS.map(w => <option key={w} value={w}>Wing {w}</option>)}
                </select>
              </div>
              <div className="form-group">
                <label className="label" htmlFor="phone">
                  <Phone size={13} style={{ display: 'inline', verticalAlign: 'middle', marginRight: 4 }} />
                  Phone number
                </label>
                <input id="phone" className="input" type="tel" placeholder="e.g. 08012345678"
                  value={phone} onChange={e => setPhone(e.target.value)}
                  pattern="^(\+?234|0)[789]\d{9}$" required
                  title="Enter a valid Nigerian phone number (e.g. 08012345678 or +2348012345678)" />
              </div>

              {detailsChanged && (
                <label style={{ display: 'flex', alignItems: 'center', gap: 10, minHeight: 44, fontSize: 14, color: 'var(--gray-600)', cursor: 'pointer' }}>
                  <input type="checkbox" checked={remember} onChange={e => setRemember(e.target.checked)}
                    style={{ width: 20, height: 20, accentColor: 'var(--primary)' }} />
                  Remember these for next time
                </label>
              )}

              <button type="submit" disabled={loading || closed !== null} className="btn btn-primary btn-lg btn-full" style={{ marginTop: 4 }}>
                {loading ? <span className="spinner" /> : <CreditCard size={17} />}
                {loading ? 'Processing…' : closed ? closed.opens : `Pay ₦${total.toLocaleString()} with Flutterwave`}
              </button>
            </form>
          </div>

          {/* Summary */}
          <div className="card" style={{ padding: 20 }}>
            <h3 className="section-title" style={{ marginBottom: 16 }}>Order summary</h3>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 10, marginBottom: 16 }}>
              {items.map(ci => {
                return (
                  <div key={ci.lineId} style={{ display: 'flex', justifyContent: 'space-between', fontSize: 13, gap: 8 }}>
                    <span style={{ color: 'var(--gray-600)', flex: 1 }}>
                      {ci.menuItem.name} <span style={{ color: 'var(--gray-400)' }}>×{ci.quantity}</span>
                      {ci.selectedSides.length > 0 && (
                        <><br /><span style={{ color: 'var(--gray-400)', fontSize: 12 }}>+ {ci.selectedSides.map(s => s.name).join(', ')}</span></>
                      )}
                    </span>
                    <span style={{ fontWeight: 600, flexShrink: 0 }}>₦{lineTotal(ci).toLocaleString()}</span>
                  </div>
                );
              })}
            </div>
            <hr className="divider" style={{ marginBottom: 12 }} />
            <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 13, color: 'var(--gray-500)', marginBottom: 6 }}>
              <span>Subtotal</span><span>₦{subtotal.toLocaleString()}</span>
            </div>
            {savings > 0 && (
              <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 13, color: 'var(--primary)', fontWeight: 600, marginBottom: 6 }}>
                <span>You save</span><span>₦{savings.toLocaleString()}</span>
              </div>
            )}
            {deliveryFee > 0 && (
              <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 13, color: 'var(--gray-500)', marginBottom: packagingUnits > 0 ? 6 : 12 }}>
                <span>Delivery</span><span>₦{deliveryFee.toLocaleString()}</span>
              </div>
            )}
            {packagingUnits > 0 && (
              <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 13, color: 'var(--gray-500)', marginBottom: 12 }}>
                <span>Takeaway packs ({packagingUnits})</span><span>₦{packagingFee.toLocaleString()}</span>
              </div>
            )}
            <hr className="divider" style={{ marginBottom: 12 }} />
            <div style={{ display: 'flex', justifyContent: 'space-between', fontWeight: 800, fontSize: 16, letterSpacing: '-0.02em' }}>
              <span>Total</span><span style={{ color: 'var(--primary)' }}>₦{total.toLocaleString()}</span>
            </div>
          </div>
        </div>

        <style>{`
          @media (max-width: 700px) {
            .checkout-grid { grid-template-columns: 1fr !important; }
            .checkout-grid > *:last-child { order: -1; }
          }
        `}</style>
      </div>
    </div>
  );
}
