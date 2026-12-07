import { Redirect, Tabs } from 'expo-router';
import { Text, type ColorValue } from 'react-native';
import { useSession, useBrand } from '../../lib/session';
import { Loading } from '../../components/ui';
import { usePushRegistration } from '../../lib/push';

const icon = (glyph: string) => ({ color }: { color: ColorValue }) => <Text style={{ color, fontSize: 18 }}>{glyph}</Text>;

export default function AppLayout() {
  const { ready, me, business } = useSession();
  const brand = useBrand();
  usePushRegistration();
  if (!ready) return <Loading />;
  if (!me) return <Redirect href="/login" />;
  const can = (p: string) => business?.role === 'owner' || (business?.role === 'manager' && p !== 'team') || p === 'orders';
  return (
    <Tabs screenOptions={{ tabBarActiveTintColor: brand.primary, headerTitle: brand.name, headerTitleStyle: { fontWeight: '700' } }}>
      <Tabs.Screen name="index" options={{ title: 'Dashboard', tabBarIcon: icon('◉') }} />
      <Tabs.Screen name="orders" options={{ title: 'Orders', tabBarIcon: icon('▤') }} />
      <Tabs.Screen name="cloudy" options={{ title: 'Cloudy', tabBarIcon: icon('✦'), href: can('marketing') ? undefined : null }} />
      <Tabs.Screen name="more" options={{ title: 'Account', tabBarIcon: icon('☰') }} />
    </Tabs>
  );
}
