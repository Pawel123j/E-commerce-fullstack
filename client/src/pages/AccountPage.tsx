import { useEffect, useState } from 'react';
import { api } from '../lib/api';
import { useAuth } from '../state/AuthContext';
import type { Order } from '../types';

export function AccountPage() {
  const { user } = useAuth();
  const [orders, setOrders] = useState<Order[]>([]);
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading');
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let active = true;
    setStatus('loading');
    api.get('/orders/my')
      .then((res) => {
        if (!active) return;
        if (!Array.isArray(res.data?.orders)) {
          setStatus('error');
          return;
        }
        setOrders(res.data.orders);
        setStatus('ready');
      })
      .catch(() => {
        // Never show "No orders yet" when the history simply could not be loaded.
        if (active) setStatus('error');
      });
    return () => { active = false; };
  }, [attempt]);

  return (
    <section className="section container">
      <div className="section-head">
        <div>
          <h2>My account</h2>
          <p className="muted">Signed in as {user?.email}</p>
        </div>
      </div>

      <div className="info-grid">
        <div className="card">
          <h3>Profile</h3>
          <p className="muted compact-top">{user?.name}</p>
          <p className="muted">Role: {user?.role}</p>
        </div>
        <div className="card">
          <h3>Orders</h3>
          <p className="muted compact-top">
            {status === 'ready' ? `You have ${orders.length} order(s).` : status === 'loading' ? 'Loading orders...' : 'Order history is unavailable.'}
          </p>
        </div>
      </div>

      <div className="stack-list top-gap">
        {orders.map((order) => (
          <div className="card" key={order.id}>
            <div className="order-head">
              <div>
                <h3>Order #{order.id}</h3>
                <p className="muted">{new Date(order.createdAt).toLocaleString()}</p>
              </div>
              <span className="pill">{order.status}</span>
            </div>
            <div className="order-items compact-top">
              {order.items.map((item) => (
                <div className="summary-row" key={item.id}>
                  <span>{item.productName} × {item.quantity}</span>
                  <strong>{item.total.toFixed(2)} zł</strong>
                </div>
              ))}
            </div>
            {order.discount > 0 ? (
              <div className="summary-row top-gap-small">
                <span>Discount{order.couponCode ? ` (${order.couponCode})` : ''}</span>
                <strong>-{order.discount.toFixed(2)} zł</strong>
              </div>
            ) : null}
            <div className="summary-row total top-gap-small">
              <span>Total</span>
              <strong>{order.total.toFixed(2)} zł</strong>
            </div>
          </div>
        ))}
        {status === 'error' ? (
          <div className="card" role="alert">
            <p>Your order history could not be loaded. Your orders are still saved.</p>
            <button className="button secondary" type="button" onClick={() => setAttempt((value) => value + 1)}>Retry loading orders</button>
          </div>
        ) : null}
        {status === 'ready' && orders.length === 0 ? <div className="card">No orders yet.</div> : null}
      </div>
    </section>
  );
}
