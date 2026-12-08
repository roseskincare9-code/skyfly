// Cloudy, the AI business director: the same Command Center as the website, with the same permission levels.
// Work that changes ads, the store or customer messages is only prepared here and waits for approval.
import { useCallback, useEffect, useState } from 'react';
import { KeyboardAvoidingView, Platform, ScrollView, Text, TextInput, View } from 'react-native';
import { useSession, useBrand } from '../../lib/session';
import { ApiError } from '../../lib/api';
import { Button, Card, ErrorText, Loading, Muted, Title, colors } from '../../components/ui';

type Data = Awaited<ReturnType<ReturnType<typeof useSession>['api']['cloudy']>>;

export default function CloudyScreen() {
  const { api, business } = useSession();
  const brand = useBrand();
  const [data, setData] = useState<Data | null>(null);
  const [msg, setMsg] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(async () => {
    if (!business) return;
    try { setData(await api.cloudy(business.id)); } catch (e) { setError(e instanceof ApiError ? e.message : 'Could not reach Skyfly.'); }
  }, [api, business]);
  useEffect(() => { load(); }, [load]);
  if (!data) return error ? <ErrorText>{error}</ErrorText> : <Loading />;
  const send = async () => {
    setBusy(true); setError(null);
    try { await api.askCloudy(business!.id, msg); setMsg(''); await load(); }
    catch (e) { setError(e instanceof ApiError ? e.message : 'Could not reach Skyfly.'); } finally { setBusy(false); }
  };
  return (
    <KeyboardAvoidingView style={{ flex: 1, backgroundColor: colors.bg }} behavior={Platform.OS === 'ios' ? 'padding' : undefined} keyboardVerticalOffset={90}>
      <ScrollView contentContainerStyle={{ padding: 16 }}>
        {!data.ai_ready && <Card><Muted>Cloudy's AI is not switched on for Skyfly yet. Your agents are listed below; you can still use every other part of the app.</Muted></Card>}
        <Card>
          <Title>Your AI team</Title>
          {data.agents.map((a) => <View key={a.name} style={{ marginBottom: 6 }}><Text style={{ fontWeight: '600', color: colors.text }}>{a.name}</Text><Muted>{a.role}</Muted></View>)}
        </Card>
        {data.messages.map((m, i) => (
          <View key={i} style={{ alignSelf: m.role === 'user' ? 'flex-end' : 'flex-start', maxWidth: '88%', backgroundColor: m.role === 'user' ? brand.primary : '#fff', borderRadius: 14, padding: 12, marginBottom: 8, borderWidth: m.role === 'user' ? 0 : 1, borderColor: colors.border }}>
            <Text style={{ color: m.role === 'user' ? '#fff' : colors.text }}>{m.content}</Text>
          </View>
        ))}
      </ScrollView>
      <View style={{ padding: 12, borderTopWidth: 1, borderColor: colors.border, backgroundColor: '#fff' }}>
        <ErrorText>{error}</ErrorText>
        <TextInput value={msg} onChangeText={setMsg} placeholder="Ask Cloudy, e.g. How were sales this week?" multiline accessibilityLabel="Message to Cloudy"
          style={{ borderWidth: 1, borderColor: colors.border, borderRadius: 12, padding: 12, minHeight: 48, maxHeight: 120 }} />
        <Button title="Send" onPress={send} busy={busy} disabled={!msg.trim() || !data.ai_ready} />
      </View>
    </KeyboardAvoidingView>
  );
}
