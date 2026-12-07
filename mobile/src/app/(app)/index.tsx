// Dashboard: the business's identity, today's orders, sales (owner/manager), work waiting for approval and the
// plan status. Pull down to refresh. Figures come from the server; nothing is computed on the phone.
import { useCallback, useEffect, useState } from 'react';
import { RefreshControl, ScrollView, Text, View } from 'react-native';
import { router } from 'expo-router';
import { useSession } from '../../lib/session';
import { ApiError, money, type Dashboard } from '../../lib/api';
import { BusinessBadge, Button, Card, ErrorText, Loading, Muted, Stat, Title, colors } from '../../components/ui';

export default function DashboardScreen() {
  const { api, business } = useSession();
  const [d, setD] = useState<Dashboard | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const load = useCallback(async () => {
    if (!business) return;
    try { setError(null); setD(await api.dashboard(business.id)); } catch (e) { setError(e instanceof ApiError ? e.message : 'Could not reach Skyfly.'); }
  }, [api, business]);
  useEffect(() => { setD(null); load(); }, [load]);
  if (!business) return <View style={{ padding: 20 }}><Title>No business yet</Title><Muted>Create your business on getskyfly.com, then come back.</Muted></View>;
  if (!d && !error) return <Loading />;
  return (
    <ScrollView style={{ backgroundColor: colors.bg }} contentContainerStyle={{ padding: 16 }}
      refreshControl={<RefreshControl refreshing={refreshing} onRefresh={async () => { setRefreshing(true); await load(); setRefreshing(false); }} />}>
      <Card>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 12 }}>
          <BusinessBadge size={52} />
          <View style={{ flex: 1 }}>
            <Text style={{ fontSize: 20, fontWeight: '800', color: colors.text }}>{business.branding.display_name}</Text>
            {business.branding.tagline ? <Muted>{business.branding.tagline}</Muted> : null}
            <Muted>{`You are ${business.role === 'owner' ? 'the owner' : `a ${business.role}`}`}</Muted>
          </View>
        </View>
      </Card>
      <ErrorText>{error}</ErrorText>
      {d && (
        <>
          <Card>
            <Title>Orders</Title>
            <View style={{ flexDirection: 'row', flexWrap: 'wrap' }}>
              <Stat label="Today" value={d.orders.today} />
              <Stat label="Waiting for confirmation" value={d.orders.pending} />
              <Stat label="Confirmed" value={d.orders.confirmed} />
              <Stat label="Delivered" value={d.orders.delivered} />
            </View>
            <Button kind="secondary" title="Open orders" onPress={() => router.push('/(app)/orders')} />
          </Card>
          {d.sales && (
            <Card>
              <Title>Sales</Title>
              <View style={{ flexDirection: 'row', flexWrap: 'wrap' }}>
                <Stat label="Confirmed orders" value={money(d.sales.confirmed_minor, d.sales.currency)} />
                <Stat label="Delivered" value={money(d.sales.delivered_minor, d.sales.currency)} />
              </View>
            </Card>
          )}
          {d.waiting && (
            <Card>
              <Title>Waiting for you</Title>
              {d.waiting.approvals_waiting.length + d.waiting.open_tasks.length === 0 ? <Muted>Nothing is waiting for your approval.</Muted> : null}
              {d.waiting.approvals_waiting.map((a) => <Text key={`a${a.id}`} style={{ color: colors.text, marginVertical: 2 }}>• Approve: {a.title}</Text>)}
              {d.waiting.open_tasks.map((t) => <Text key={`t${t.id}`} style={{ color: colors.text, marginVertical: 2 }}>• Task: {t.title}</Text>)}
              <Muted>Approvals that change ads, your store or customer messages are made in Cloudy Command Center.</Muted>
            </Card>
          )}
          <Card>
            <Title>Plan</Title>
            <Muted>{d.subscription.status === 'trial' ? `Free trial${d.subscription.expires_on ? ` until ${d.subscription.expires_on}` : ''}` : d.subscription.status === 'active' ? `Active${d.subscription.expires_on ? ` until ${d.subscription.expires_on}` : ''}` : d.subscription.status === 'internal' ? 'Internal account' : d.subscription.status}</Muted>
          </Card>
        </>
      )}
    </ScrollView>
  );
}
