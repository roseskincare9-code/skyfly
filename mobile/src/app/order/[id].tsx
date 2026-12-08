// One order: customer, items, history, and changing its status (recorded with the user's name, like the website).
import { useCallback, useEffect, useState } from 'react';
import { Linking, ScrollView, Text, TextInput, View } from 'react-native';
import { useLocalSearchParams } from 'expo-router';
import { useSession } from '../../lib/session';
import { ApiError, money } from '../../lib/api';
import { Button, Card, ErrorText, Loading, Muted, Title, colors } from '../../components/ui';

export default function OrderScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const { api, business } = useSession();
  const [data, setData] = useState<Awaited<ReturnType<typeof api.order>> | null>(null);
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(async () => {
    if (!business) return;
    try { setData(await api.order(business.id, Number(id))); } catch (e) { setError(e instanceof ApiError ? e.message : 'Could not reach Skyfly.'); }
  }, [api, business, id]);
  useEffect(() => { load(); }, [load]);
  if (!data) return error ? <ErrorText>{error}</ErrorText> : <Loading />;
  const o = data.order;
  const change = async (status: string) => {
    setBusy(status); setError(null);
    try { await api.setOrderStatus(business!.id, o.id, status, note || undefined); setNote(''); await load(); }
    catch (e) { setError(e instanceof ApiError ? e.message : 'Could not save.'); } finally { setBusy(null); }
  };
  return (
    <ScrollView style={{ backgroundColor: colors.bg }} contentContainerStyle={{ padding: 16 }}>
      <Card>
        <Title>{o.customer_name}</Title>
        <Muted>{`${o.reference} · ${data.statuses[o.status] ?? o.status}`}</Muted>
        <Text style={{ marginTop: 8, color: colors.text }}>{o.customer_address}</Text>
        <Button kind="secondary" title={`Call ${o.customer_phone}`} onPress={() => Linking.openURL(`tel:${o.customer_phone}`)} />
        <Button kind="secondary" title="WhatsApp" onPress={() => Linking.openURL(`https://wa.me/${o.customer_phone.replace(/\D/g, '')}`)} />
      </Card>
      <Card>
        <Title>Items</Title>
        {data.items.map((it, i) => <Text key={i} style={{ color: colors.text }}>{`${it.quantity} × ${it.product_name} — ${money(it.line_total_minor, o.currency)}`}</Text>)}
        <Text style={{ fontWeight: '700', marginTop: 6, color: colors.text }}>{`Total ${money(o.total_minor, o.currency)}`}</Text>
      </Card>
      <Card>
        <Title>Update status</Title>
        <TextInput value={note} onChangeText={setNote} placeholder="Note (optional)" accessibilityLabel="Note" style={{ borderWidth: 1, borderColor: colors.border, borderRadius: 12, padding: 12, minHeight: 44 }} />
        <ErrorText>{error}</ErrorText>
        <View>{Object.entries(data.statuses).filter(([k]) => k !== o.status).map(([k, label]) => (
          <Button key={k} kind={k === 'cancelled' || k === 'returned' ? 'secondary' : 'primary'} title={label} busy={busy === k} onPress={() => change(k)} />
        ))}</View>
      </Card>
      <Card>
        <Title>History</Title>
        {data.history.length === 0 ? <Muted>No changes yet.</Muted> : data.history.map((h, i) => (
          <Muted key={i}>{`${new Date(h.created_at).toLocaleString()} · ${data.statuses[h.to_status] ?? h.to_status}${h.by ? ` · ${h.by}` : ''}${h.note ? ` · ${h.note}` : ''}`}</Muted>
        ))}
      </Card>
    </ScrollView>
  );
}
