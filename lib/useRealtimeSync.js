import { useEffect, useRef } from 'react';
import { supabase } from './supabaseClient';

/**
 * Custom React Hook to subscribe to Supabase Realtime changes across multiple tables.
 *
 * @param {Array<string|Object>} tables - Array of table names e.g. ['roster_transactions', 'leave_requests']
 *                                       or objects: [{ table: 'roster_transactions', event: '*', filter: 'status=eq.PUBLISHED' }]
 * @param {Function} onEvent - Callback triggered when a realtime event occurs: ({ schema, table, eventType, new, old }) => void
 *                             With options.debounceMs it is called once per burst as onEvent(lastPayload, payloads),
 *                             where payloads holds every event of the burst in arrival order.
 * @param {Array} deps - React dependency array to re-subscribe if changed (e.g. [currentUser?.id, selectedDate])
 * @param {Object} [options]
 * @param {number} [options.debounceMs=0] - wait this long after the last event before calling onEvent (0 = call per event)
 */
export function useRealtimeSync(tables = [], onEvent, deps = [], options = {}) {
  const onEventRef = useRef(onEvent);
  useEffect(() => {
    onEventRef.current = onEvent;
  }, [onEvent]);

  const debounceMs = Math.max(0, Number(options?.debounceMs) || 0);
  const debounceRef = useRef(debounceMs);
  useEffect(() => {
    debounceRef.current = debounceMs;
  }, [debounceMs]);

  useEffect(() => {
    if (!tables || tables.length === 0 || !supabase) return;

    // Generate unique channel name
    const channelId = `realtime_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
    const channel = supabase.channel(channelId);

    let timer = null;
    let batch = [];
    let closed = false;

    const deliver = (payload) => {
      if (closed) return;
      const wait = debounceRef.current;
      if (!wait) {
        if (typeof onEventRef.current === 'function') onEventRef.current(payload);
        return;
      }
      batch.push(payload);
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = null;
        const events = batch;
        batch = [];
        if (!closed && typeof onEventRef.current === 'function') {
          onEventRef.current(events[events.length - 1], events);
        }
      }, wait);
    };

    tables.forEach((item) => {
      const config = typeof item === 'string' ? { table: item, event: '*' } : item;
      const { table, event = '*', schema = 'public', filter } = config;

      const subscriptionConfig = {
        event,
        schema,
        table,
        ...(filter ? { filter } : {})
      };

      channel.on('postgres_changes', subscriptionConfig, deliver);
    });

    channel.subscribe((status, err) => {
      if (err) {
        console.warn(`[Supabase Realtime] Channel subscribe error on ${channelId}:`, err);
      }
    });

    return () => {
      closed = true;
      if (timer) clearTimeout(timer);
      batch = [];
      supabase.removeChannel(channel);
    };
    // Re-subscribe only when the caller's deps change (callers pass inline table arrays).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);
}

export default useRealtimeSync;
