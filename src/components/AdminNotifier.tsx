import React, { useEffect, useRef } from 'react';
import { useAuth } from '../lib/firebase';
import { ordersSince } from '../lib/orderAdmin';
import toast from 'react-hot-toast';
import { Bell } from 'lucide-react';

/**
 * How often to ask for new orders. This was a Firestore live listener; orders
 * live in Supabase now, and a staff Firebase sign-in cannot open a Supabase
 * realtime channel that row-level security would let through, so it asks the
 * staff-only order route instead (orderAdmin.ts, op 'since'). Half a minute is
 * quick enough for a shop and costs one small query per open admin tab.
 */
const POLL_MS = 30_000;

export function AdminNotifier() {
  const { user } = useAuth();
  const isAdmin = user?.role === 'admin';
  const userId = user?.uid;
  // Only orders placed after the dashboard opened, as before. Moves forward
  // with each order seen, so none is announced twice.
  const seenUntil = useRef(Date.now());

  useEffect(() => {
    if (!isAdmin || !userId) return;

    let isMounted = true;
    let reconnectTimeout: ReturnType<typeof setTimeout> | undefined;

    // Request notification permission if needed
    if ('Notification' in window && Notification.permission === 'default') {
      Notification.requestPermission().catch(err => {
        console.debug('Notifications permission check:', err);
      });
    }

    const announce = (data: { orderNumber?: string; totalAmount: number }) => {
      // Browser native notification (works if tab is in background)
      if ('Notification' in window && Notification.permission === 'granted') {
        try {
          new Notification('Fresh&Local - New Order!', {
            body: `Order ${data.orderNumber || ''} for ₹${data.totalAmount || 0} received.`,
            icon: '/icon.png',
          });
        } catch (e) {
          console.debug("Native notification skipped:", e);
        }
      }

      // Play a simple notification sound using Audio API
      try {
        const AudioCtx = window.AudioContext || (window as any).webkitAudioContext;
        if (AudioCtx) {
          const context = new AudioCtx();
          const oscillator = context.createOscillator();
          const gainNode = context.createGain();
          
          oscillator.type = 'sine';
          oscillator.frequency.setValueAtTime(500, context.currentTime);
          oscillator.frequency.exponentialRampToValueAtTime(800, context.currentTime + 0.1);
          
          gainNode.gain.setValueAtTime(0, context.currentTime);
          gainNode.gain.linearRampToValueAtTime(0.5, context.currentTime + 0.05);
          gainNode.gain.linearRampToValueAtTime(0, context.currentTime + 0.2);
          
          oscillator.connect(gainNode);
          gainNode.connect(context.destination);
          
          oscillator.start(context.currentTime);
          oscillator.stop(context.currentTime + 0.2);
        }
      } catch (e) {
        console.debug("Audio notification skipped:", e);
      }

      toast((t) => (
        <div className="flex items-center gap-3 w-full">
          <div className="w-8 h-8 rounded-full bg-primary/20 text-primary flex items-center justify-center shrink-0">
            <Bell className="w-4 h-4 animate-pulse" />
          </div>
          <div className="flex flex-col gap-0.5">
            <span className="font-extrabold text-[10px] text-foreground uppercase tracking-widest">New Order Placed</span>
            <span className="text-[9px] font-mono text-muted-foreground">{data.orderNumber} • ₹{data.totalAmount}</span>
          </div>
        </div>
      ), {
        duration: 5000,
        style: {
          background: '#fff',
          border: '2px solid #00b853',
          padding: '12px 16px',
        }
      });
    };

    const poll = async () => {
      if (!isMounted) return;
      try {
        const fresh = await ordersSince(seenUntil.current);
        if (!isMounted) return;
        for (const order of fresh) {
          seenUntil.current = Math.max(seenUntil.current, order.createdAt);
          announce(order);
        }
      } catch (err) {
        // A missed poll is retried on the next tick; nothing to tell the admin.
        console.debug('[NEW ORDERS] check failed, retrying shortly:', err);
      } finally {
        if (isMounted) reconnectTimeout = setTimeout(poll, POLL_MS);
      }
    };

    reconnectTimeout = setTimeout(poll, POLL_MS);

    return () => {
      isMounted = false;
      if (reconnectTimeout) clearTimeout(reconnectTimeout);
    };
  }, [isAdmin, userId]);

  return null; // This component does not render anything
}
