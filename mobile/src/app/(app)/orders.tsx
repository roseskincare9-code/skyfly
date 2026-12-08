import { useCallback, useEffect, useState } from 'react';
import { FlatList, Pressable, RefreshControl, ScrollView, Text, View } from 'react-native';
import { router } from 'expo-router';
import { useSession, useBrand } from '../../lib/session';
import { ApiError, money, type Order } from '../../lib/api';
import { ErrorText, Loading, Muted, colors } from '../../components/ui';

const FILTERS: [string | undefined, string][] = [[undefined, 'All'], ['pending', 'Pending'], ['confirmed', 'Confirmed'], ['dispatched', 'Dispatched'], ['delivered', 'Delivered'], ['cancelled', 'Cancelled']];

export default function OrdersScreen() {
  const { api, business } = useSession();
  const brand = useBrand();
  const [status, setStatus] = useState<string | undefined>(undefined);
  const [orders, setOrders] = useState<Order[] | null>(null);
  const [labels, setLabels] = useState<Record<string, string>>({});
  const [next, setNext] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(async (before?: number) => {
    if (!business) return;
    try {
      setError(null);
      const r = await api.orders(business.id, { status, before });
      setLabels(r.statuses); setNext(r.next_before);
      setOrders((prev) => (before && prev ? [...prev, ...r.orders] : r.orders));
    } catch (e) { setError(e instanceof ApiError ? e.message : 'Could not reach Skyfly.'); }
  }, [api, business, status]);
  useEffect(() => { setOrders(null); load(); }, [load]);
  return (
    <View style={{ flex: 1, backgroundColor: colors.bg }}>
      <ScrollView horizontal showsHorizontalScrollIndicator={false} style={{ flexGrow: 0 }} contentContainerStyle={{ padding: 12, gap: 8 }}>
        {FILTERS.map(([v, l]) => (
          <Pressable key={l} onPress={() => setStatus(v)} accessibilityRole="button" accessibilityState={{ selected: status === v }}
            style={{ paddingHorizontal: 14, minHeight: 36, justifyContent: 'center', borderRadius: 18, backgroundColor: status === v ? brand.primary : '#fff', borderWidth: 1, borderColor: colors.border }}>
            <Text style={{ color: status === v ? '#fff' : colors.text }}>{l}</Text>
          </Pressable>
        ))}
      </ScrollView>
      <ErrorText>{error}</ErrorText>
      {!orders ? <Loading /> : (
        <FlatList data={orders} keyExtractor={(o) => String(o.id)} contentContainerStyle={{ padding: 12 }}
          refreshControl={<RefreshControl refreshing={false} onRefresh={() => load()} />}
          onEndReached={() => next && load(next)}
          ListEmptyComponent={<Muted>No orders here yet.</Muted>}
          renderItem={({ item: o }) => (
            <Pressable onPress={() => router.push({ pathname: '/order/[id]', params: { id: String(o.id) } })} accessibilityRole="button"
              style={{ backgroundColor: '#fff', borderRadius: 14, padding: 14, marginBottom: 10, borderWidth: 1, borderColor: colors.border }}>
              <View style={{ flexDirection: 'row', justifyContent: 'space-between' }}>
                <Text style={{ fontWeight: '700', color: colors.text }}>{o.customer_name}</Text>
                <Text style={{ fontWeight: '700', color: colors.text }}>{money(o.total_minor, o.currency)}</Text>
              </View>
              <Muted>{`${o.reference} · ${labels[o.status] ?? o.status} · ${new Date(o.created_at).toLocaleString()}`}</Muted>
            </Pressable>
          )} />
      )}
    </View>
  );
}
