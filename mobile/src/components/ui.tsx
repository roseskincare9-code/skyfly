// Small shared building blocks, so every screen looks the same and uses the business's colours.
import { useEffect, useState, type ReactNode } from 'react';
import * as SecureStore from 'expo-secure-store';
import { ActivityIndicator, Image, Pressable, StyleSheet, Text, View, type ViewStyle } from 'react-native';
import { useBrand, useSession, API_BASE } from '../lib/session';

export const colors = { bg: '#f5f6fb', card: '#ffffff', text: '#1f2937', muted: '#6b7280', border: '#e5e7ef', danger: '#b42318', ok: '#067647' };

export function Card({ children, style }: { children: ReactNode; style?: ViewStyle }) {
  return <View style={[s.card, style]}>{children}</View>;
}
export function Title({ children }: { children: ReactNode }) { return <Text style={s.title} accessibilityRole="header">{children}</Text>; }
export function Muted({ children }: { children: ReactNode }) { return <Text style={s.muted}>{children}</Text>; }
export function Stat({ label, value }: { label: string; value: string | number }) {
  return <View style={s.stat}><Text style={s.statValue}>{value}</Text><Text style={s.muted}>{label}</Text></View>;
}
export function Button({ title, onPress, kind = 'primary', busy = false, disabled = false }: { title: string; onPress: () => void; kind?: 'primary' | 'secondary' | 'danger'; busy?: boolean; disabled?: boolean }) {
  const brand = useBrand();
  const bg = kind === 'primary' ? brand.primary : kind === 'danger' ? colors.danger : '#fff';
  return (
    <Pressable accessibilityRole="button" onPress={onPress} disabled={busy || disabled}
      style={({ pressed }) => [s.btn, { backgroundColor: bg, opacity: pressed || disabled ? 0.7 : 1, borderWidth: kind === 'secondary' ? 1 : 0 }]}>
      {busy ? <ActivityIndicator color={kind === 'secondary' ? brand.primary : '#fff'} /> : <Text style={[s.btnText, { color: kind === 'secondary' ? brand.primary : '#fff' }]}>{title}</Text>}
    </Pressable>
  );
}
export function ErrorText({ children }: { children?: string | null }) { return children ? <Text style={s.error} accessibilityRole="alert">{children}</Text> : null; }
export function Loading() { const brand = useBrand(); return <View style={s.center}><ActivityIndicator size="large" color={brand.primary} /></View>; }

// The business identity: its logo (fetched with the app's sign-in) or its initials on its colour.
export function BusinessBadge({ size = 44 }: { size?: number }) {
  const { business } = useSession();
  const [token, setToken] = useTokenHeader();
  if (!business) return null;
  const b = business.branding;
  if (b.has_logo && token) {
    return <Image accessibilityLabel={`${b.display_name} logo`} style={{ width: size, height: size, borderRadius: size / 4, backgroundColor: '#fff' }}
      source={{ uri: `${API_BASE}/api/v1/businesses/${business.id}/logo?v=${b.logo_version}`, headers: { Authorization: `Bearer ${token}` } }} onError={() => setToken(null)} />;
  }
  return <View style={{ width: size, height: size, borderRadius: size / 4, backgroundColor: b.primary_color, alignItems: 'center', justifyContent: 'center' }}><Text style={{ color: '#fff', fontWeight: '700', fontSize: size / 2.8 }}>{b.initials}</Text></View>;
}

function useTokenHeader(): [string | null, (v: string | null) => void] {
  const [t, setT] = useState<string | null>(null);
  useEffect(() => { SecureStore.getItemAsync('skyfly.tokens').then((v) => setT(v ? JSON.parse(v).access_token : null)).catch(() => setT(null)); }, []);
  return [t, setT];
}

const s = StyleSheet.create({
  card: { backgroundColor: colors.card, borderRadius: 16, padding: 16, marginBottom: 12, borderWidth: 1, borderColor: colors.border },
  title: { fontSize: 18, fontWeight: '700', color: colors.text, marginBottom: 8 },
  muted: { color: colors.muted, fontSize: 13 },
  stat: { flex: 1, minWidth: 140, padding: 12, borderRadius: 12, backgroundColor: colors.bg, margin: 4 },
  statValue: { fontSize: 20, fontWeight: '700', color: colors.text },
  btn: { minHeight: 48, borderRadius: 12, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 16, marginTop: 8, borderColor: colors.border },
  btnText: { fontSize: 16, fontWeight: '600' },
  error: { color: colors.danger, marginVertical: 8 },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: 24 },
});
