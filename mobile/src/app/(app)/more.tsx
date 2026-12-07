// Account: switch business, integration status, plan status, signed-in devices, sign out, delete account.
// Connecting tools and buying or renewing a plan happen on the website (opened in the secure in-app browser).
import { useCallback, useEffect, useState } from 'react';
import { Alert, Pressable, ScrollView, Text, TextInput, View } from 'react-native';
import { router } from 'expo-router';
import * as WebBrowser from 'expo-web-browser';
import { useSession, useBrand, API_BASE, LOCKED_BUSINESS } from '../../lib/session';
import { ApiError } from '../../lib/api';
import { Button, Card, ErrorText, Muted, Title, colors } from '../../components/ui';

export default function MoreScreen() {
  const { api, me, business, selectBusiness, signOut } = useSession();
  const brand = useBrand();
  const [integrations, setIntegrations] = useState<{ key: string; name: string; status: string; detail: string | null }[] | null>(null);
  const [sub, setSub] = useState<Awaited<ReturnType<typeof api.subscription>> | null>(null);
  const [devices, setDevices] = useState<Awaited<ReturnType<typeof api.devices>>['devices']>([]);
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const isOwnerish = business?.role === 'owner' || business?.role === 'manager';
  const load = useCallback(async () => {
    if (!business) return;
    try {
      setError(null);
      const [s, d] = await Promise.all([api.subscription(business.id), api.devices()]);
      setSub(s); setDevices(d.devices);
      setIntegrations(isOwnerish ? (await api.integrations(business.id)).integrations : null);
    } catch (e) { setError(e instanceof ApiError ? e.message : 'Could not reach Skyfly.'); }
  }, [api, business, isOwnerish]);
  useEffect(() => { load(); }, [load]);
  const out = async () => { await signOut(); router.replace('/login'); };
  const del = async () => {
    try { const r = await api.requestDeletion(password); setPassword(''); Alert.alert('Request sent', r.message); }
    catch (e) { setError(e instanceof ApiError ? e.message : 'Could not send the request.'); }
  };
  return (
    <ScrollView style={{ backgroundColor: colors.bg }} contentContainerStyle={{ padding: 16 }}>
      <Card>
        <Title>{me?.user.name ?? ''}</Title>
        <Muted>{me?.user.email ?? ''}</Muted>
      </Card>
      {!LOCKED_BUSINESS && (me?.businesses.length ?? 0) > 1 && (
        <Card>
          <Title>Businesses</Title>
          {me!.businesses.map((b) => (
            <Pressable key={b.id} onPress={() => selectBusiness(b.id)} accessibilityRole="button" style={{ paddingVertical: 10, flexDirection: 'row', alignItems: 'center', gap: 10 }}>
              <View style={{ width: 28, height: 28, borderRadius: 8, backgroundColor: b.branding.primary_color, alignItems: 'center', justifyContent: 'center' }}><Text style={{ color: '#fff', fontSize: 11, fontWeight: '700' }}>{b.branding.initials}</Text></View>
              <Text style={{ flex: 1, color: colors.text, fontWeight: business?.id === b.id ? '700' : '400' }}>{b.branding.display_name}</Text>
              {business?.id === b.id ? <Text style={{ color: brand.primary }}>✓</Text> : null}
            </Pressable>
          ))}
        </Card>
      )}
      <ErrorText>{error}</ErrorText>
      {integrations && (
        <Card>
          <Title>Connected tools</Title>
          {integrations.map((c) => <View key={c.key} style={{ marginBottom: 6 }}><Text style={{ color: colors.text, fontWeight: '600' }}>{`${c.status === 'connected' ? '●' : '○'} ${c.name}`}</Text>{c.detail ? <Muted>{c.detail}</Muted> : null}</View>)}
          <Button kind="secondary" title="Manage on the website" onPress={() => WebBrowser.openBrowserAsync(`${API_BASE}/businesses/${business!.id}/integrations`)} />
        </Card>
      )}
      {sub && (
        <Card>
          <Title>Plan</Title>
          <Muted>{`${sub.status === 'trial' ? 'Free trial' : sub.status === 'active' ? 'Active' : sub.status}${sub.expires_on ? ` until ${sub.expires_on}` : ''}`}</Muted>
        </Card>
      )}
      <Card>
        <Title>Signed-in devices</Title>
        {devices.map((d) => (
          <View key={d.id} style={{ flexDirection: 'row', alignItems: 'center', marginBottom: 6 }}>
            <Text style={{ flex: 1, color: colors.text }}>{`${d.device_name}${d.current ? ' (this phone)' : ''}`}</Text>
            {!d.current && <Pressable accessibilityRole="button" onPress={async () => { await api.signOutDevice(d.id); load(); }}><Text style={{ color: colors.danger }}>Sign out</Text></Pressable>}
          </View>
        ))}
        <Button kind="secondary" title="Sign out of this phone" onPress={out} />
      </Card>
      <Card>
        <Title>Delete my account</Title>
        <Muted>Sends a deletion request to the Skyfly team, who confirm by email. Enter your password to continue.</Muted>
        <TextInput value={password} onChangeText={setPassword} secureTextEntry placeholder="Password" accessibilityLabel="Password for deletion"
          style={{ borderWidth: 1, borderColor: colors.border, borderRadius: 12, padding: 12, minHeight: 44, marginTop: 8 }} />
        <Button kind="danger" title="Request account deletion" onPress={del} disabled={!password} />
      </Card>
      <Muted>{`Skyfly app · ${API_BASE.replace(/^https?:\/\//, '')}`}</Muted>
    </ScrollView>
  );
}
