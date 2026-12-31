import { useEffect, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { CheckCircle, XCircle, ClipboardList, UtensilsCrossed } from 'lucide-react';
import { api } from '../api/client';
import type { ApiResponse } from '../types';
import { NotifyCard } from '../components/NotifyCard';
import { useCartStore } from '../store/cart';
import { PENDING_ORDER_KEY, orderIdFromTxRef } from '../lib/pendingOrder';

type State = 'loading' | 'success' | 'failed' | 'processing';

interface VerifyResult { paid: boolean; status: string; }

export default function OrderConfirmation() {
  const [searchParams] = useSearchParams();
  const [state, setState] = useState<State>('loading');
  const [message, setMessage] = useState('');
  const navigate = useNavigate();
  const clearCart = useCartStore(s => s.clearCart);

  // Flutterwave appends ?status=successful&tx_ref=...&transaction_id=<numeric>
  const transactionId = searchParams.get('transaction_id');
  const flwStatus = searchParams.get('status');
  const txRef = searchParams.get('tx_ref');

  useEffect(() => {
    // Did this payment start from the current cart (Checkout), or from "Pay now" in My Orders?
    const orderId = txRef ? orderIdFromTxRef(txRef) : null;
    const fromCheckout = orderId !== null && localStorage.getItem(PENDING_ORDER_KEY) === orderId;
    const forgetPendingOrder = () => { if (fromCheckout) localStorage.removeItem(PENDING_ORDER_KEY); };
    const clearCartIfFromCheckout = () => { if (fromCheckout) clearCart(); };

    // Flutterwave sends no transaction_id when the customer backs out, so check this first.
    if (flwStatus === 'cancelled') {
      setState('failed');
      if (fromCheckout) {
        forgetPendingOrder();
        // Release the unpaid order's stock now instead of waiting for it to expire.
        void api.delete(`/orders/${orderId}`).catch(() => undefined);
        setMessage('Payment was cancelled. Your cart is still saved, so you can try again.');
      } else {
        setMessage('Payment was cancelled. Your order is still waiting — you can pay for it from My Orders for a little while.');
      }
      return;
    }

    if (!transactionId) {
      setState('failed');
      setMessage('No transaction ID found.');
      return;
    }

    const verify = async (attempt: number): Promise<void> => {
      try {
        const { data } = await api.get<ApiResponse<VerifyResult>>(`/payments/verify/${transactionId}`);
        const { paid, status } = data.data;
        if (paid) {
          forgetPendingOrder();
          clearCartIfFromCheckout();
          setState('success');
        } else if (status === 'pending') {
          if (attempt < 4) {
            await new Promise(r => setTimeout(r, attempt * 1500));
            return verify(attempt + 1);
          }
          // Still settling (e.g. a bank transfer). The server confirms it automatically.
          forgetPendingOrder();
          clearCartIfFromCheckout();
          setState('processing');
        } else {
          forgetPendingOrder();
          setState('failed');
          setMessage(
            status === 'amount_mismatch' || status === 'refunded'
              ? "We couldn't accept this payment for your order, so it's being refunded to you. "
              : `Payment ${status}. You were not charged for this order.`,
          );
        }
      } catch (err: unknown) {
        const e = err as { response?: { data?: { message?: string } } };
        setState('failed');
        setMessage(e.response?.data?.message ?? 'Could not verify payment.');
      }
    };

    verify(1);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  if (state === 'loading') {
    return (
      <div style={{ minHeight: '100dvh', display: 'flex', alignItems: 'center', justifyContent: 'center', background: 'var(--gray-50)' }}>
        <div style={{ textAlign: 'center' }}>
          <span className="spinner spinner-primary" style={{ width: 32, height: 32, margin: '0 auto 16px' }} />
          <p style={{ color: 'var(--gray-500)', fontSize: 14 }}>Verifying your payment…</p>
        </div>
      </div>
    );
  }

  if (state === 'processing') {
    return (
      <div style={{ minHeight: '100dvh', display: 'flex', alignItems: 'center', justifyContent: 'center', background: 'var(--gray-50)', padding: 24 }}>
        <div className="card fade-up" style={{ padding: 40, maxWidth: 420, width: '100%', textAlign: 'center' }}>
          <h2 style={{ fontSize: 22, fontWeight: 800, marginBottom: 8, letterSpacing: '-0.03em' }}>Payment processing</h2>
          <p style={{ color: 'var(--gray-500)', fontSize: 14, lineHeight: 1.6, marginBottom: 28 }}>
            Your payment hasn't settled yet. We'll confirm your order automatically as soon as it does — check My Orders in a few minutes.
          </p>
          <button className="btn btn-primary btn-full" onClick={() => navigate('/orders')}>
            <ClipboardList size={15} />
            Go to my orders
          </button>
        </div>
      </div>
    );
  }

  return (
    <div style={{ minHeight: '100dvh', display: 'flex', alignItems: 'center', justifyContent: 'center', background: 'var(--gray-50)', padding: 24 }}>
      <div className="card fade-up" style={{ padding: 40, maxWidth: 420, width: '100%', textAlign: 'center' }}>
        {state === 'success' ? (
          <>
            <div style={{ width: 72, height: 72, borderRadius: '50%', background: 'var(--primary-light)', display: 'flex', alignItems: 'center', justifyContent: 'center', margin: '0 auto 20px' }}>
              <CheckCircle size={36} color="var(--primary)" />
            </div>
            <h2 style={{ fontSize: 22, fontWeight: 800, marginBottom: 8, letterSpacing: '-0.03em' }}>Order confirmed!</h2>
            <p style={{ color: 'var(--gray-500)', fontSize: 14, lineHeight: 1.6, marginBottom: 6 }}>
              Your order is being prepared. A runner will deliver it to your floor shortly.
            </p>
            <p style={{ color: 'var(--gray-400)', fontSize: 12, fontFamily: 'monospace', marginBottom: 28 }}>Ref: {txRef}</p>
            <NotifyCard />
            <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              <button className="btn btn-primary btn-full" onClick={() => navigate('/orders')}>
                <ClipboardList size={15} />
                Track my order
              </button>
              <button className="btn btn-secondary btn-full" onClick={() => navigate('/menu')}>
                <UtensilsCrossed size={15} />
                Back to menu
              </button>
            </div>
          </>
        ) : (
          <>
            <div style={{ width: 72, height: 72, borderRadius: '50%', background: 'var(--error-light)', display: 'flex', alignItems: 'center', justifyContent: 'center', margin: '0 auto 20px' }}>
              <XCircle size={36} color="var(--error)" />
            </div>
            <h2 style={{ fontSize: 22, fontWeight: 800, marginBottom: 8, letterSpacing: '-0.03em' }}>Payment not confirmed</h2>
            <p style={{ color: 'var(--gray-500)', fontSize: 14, marginBottom: 28 }}>{message}</p>
            <div style={{ display: 'flex', gap: 10, justifyContent: 'center' }}>
              <button className="btn btn-secondary" onClick={() => navigate('/cart')}>Back to cart</button>
              <button className="btn btn-primary" onClick={() => navigate('/menu')}>Browse menu</button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
