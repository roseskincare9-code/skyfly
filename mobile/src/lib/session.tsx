// App-wide sign-in state: the API client (tokens in the phone's secure storage), the signed-in user, their
// businesses and the business being viewed (remembered on the phone). A branded app (lockedBusinessId) only
// ever shows its own business, and the server still checks membership on every request.
import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { Platform } from 'react-native';
import * as SecureStore from 'expo-secure-store';
import * as Device from 'expo-device';
import Constants from 'expo-constants';
import { SkyflyApi, type BusinessSummary, type Me, type Tokens } from './api';

const KEY = 'skyfly.tokens';
const BIZ = 'skyfly.business';
const extra = (Constants.expoConfig?.extra ?? {}) as { apiBase?: string; lockedBusinessId?: number | null };
export const API_BASE = extra.apiBase ?? 'https://getskyfly.com';
export const LOCKED_BUSINESS = extra.lockedBusinessId ?? null;

const store = {
  async get(): Promise<Tokens | null> { const v = await SecureStore.getItemAsync(KEY); return v ? JSON.parse(v) : null; },
  async set(t: Tokens | null) { if (t) await SecureStore.setItemAsync(KEY, JSON.stringify(t), { keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY }); else await SecureStore.deleteItemAsync(KEY); },
};

type Ctx = {
  api: SkyflyApi; ready: boolean; me: Me | null; business: BusinessSummary | null;
  signIn(email: string, password: string): Promise<void>; signOut(): Promise<void>; reload(): Promise<void>; selectBusiness(id: number): Promise<void>;
};
const SessionContext = createContext<Ctx | null>(null);

export function SessionProvider({ children }: { children: ReactNode }) {
  const [me, setMe] = useState<Me | null>(null);
  const [businessId, setBusinessId] = useState<number | null>(null);
  const [ready, setReady] = useState(false);
  const api = useMemo(() => new SkyflyApi(API_BASE, store, (url, init) => fetch(url, init), () => { setMe(null); }), []);

  const reload = useCallback(async () => {
    if (!(await api.isSignedIn())) { setMe(null); return; }
    const m = await api.me();
    const visible = LOCKED_BUSINESS ? { ...m, businesses: m.businesses.filter((b) => b.id === LOCKED_BUSINESS) } : m;
    setMe(visible);
    const saved = Number(await SecureStore.getItemAsync(BIZ)) || null;
    const pick = visible.businesses.find((b) => b.id === saved) ?? visible.businesses[0] ?? null;
    setBusinessId(pick?.id ?? null);
  }, [api]);

  useEffect(() => { reload().catch(() => setMe(null)).finally(() => setReady(true)); }, [reload]);

  const value: Ctx = {
    api, ready, me,
    business: me?.businesses.find((b) => b.id === businessId) ?? null,
    async signIn(email, password) {
      await api.signIn(email, password, { name: Device.deviceName ?? Device.modelName ?? 'Phone', platform: Platform.OS === 'ios' ? 'ios' : 'android' });
      await reload();
    },
    async signOut() { await api.signOut(); await SecureStore.deleteItemAsync(BIZ); setMe(null); setBusinessId(null); },
    reload,
    async selectBusiness(id) { if (LOCKED_BUSINESS && id !== LOCKED_BUSINESS) return; await SecureStore.setItemAsync(BIZ, String(id)); setBusinessId(id); },
  };
  return <SessionContext.Provider value={value}>{children}</SessionContext.Provider>;
}

export function useSession() {
  const c = useContext(SessionContext);
  if (!c) throw new Error('useSession outside SessionProvider');
  return c;
}

// The business's own colours (Skyfly's when none is open).
export function useBrand() {
  const { business } = useSession();
  return { primary: business?.branding.primary_color ?? '#4f46e5', accent: business?.branding.accent_color ?? '#4f46e5', name: business?.branding.display_name ?? 'Skyfly' };
}
