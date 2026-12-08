// Skyfly API client for the mobile app (talks to /api/v1 on getskyfly.com).
// - Tokens live only in the phone's secure storage (Keychain / Keystore) through the TokenStore given in.
// - An expired access token is renewed once with the refresh token (one renewal at a time, shared by
//   concurrent calls); if renewal fails the user is signed out (onSignedOut).
// - No business logic here: every rule (roles, isolation, subscription) is enforced by the server.

export type Tokens = { access_token: string; refresh_token: string; expires_in: number; session_id: number };
export interface TokenStore {
  get(): Promise<Tokens | null>;
  set(t: Tokens | null): Promise<void>;
}
export class ApiError extends Error {
  status: number; code: string;
  constructor(status: number, code: string, message: string) { super(message); this.status = status; this.code = code; }
}

export type Branding = { display_name: string; initials: string; tagline: string | null; primary_color: string; accent_color: string; has_logo: boolean; logo_version: number };
export type BusinessSummary = { id: number; name: string; currency: string; role: 'owner' | 'manager' | 'staff'; subscription_status: string; expires_on: string | null; branding: Branding };
export type Me = { user: { id: number; name: string; email: string }; businesses: BusinessSummary[] };
export type Dashboard = {
  business: { id: number; name: string; currency: string; timezone: string; role: string; branding: Branding };
  subscription: { status: string; expires_on: string | null };
  orders: { today: number; pending: number; confirmed: number; delivered: number; by_status: Record<string, number> };
  sales?: { currency: string; confirmed_minor: number; delivered_minor: number };
  waiting?: { approvals_waiting: { id: number; title: string }[]; open_tasks: { id: number; title: string }[]; pending_orders: number };
  permissions: string[];
};
export type Order = { id: number; reference: string; status: string; payment_status: string; customer_name: string; customer_phone: string; customer_state: string | null; total_minor: number; currency: string; created_at: string };

type FetchLike = (url: string, init?: { method?: string; headers?: Record<string, string>; body?: string }) => Promise<{ status: number; json(): Promise<any> }>;

export class SkyflyApi {
  private refreshing: Promise<boolean> | null = null;
  private base: string; private store: TokenStore; private fetcher: FetchLike; private onSignedOut: () => void;
  constructor(base: string, store: TokenStore, fetcher: FetchLike, onSignedOut: () => void = () => {}) {
    this.base = base; this.store = store; this.fetcher = fetcher; this.onSignedOut = onSignedOut;
  }

  private async raw(path: string, method: string, body: unknown, token: string | null) {
    const res = await this.fetcher(`${this.base}/api/v1${path}`, {
      method,
      headers: { Accept: 'application/json', ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const data = await res.json().catch(() => ({}));
    return { status: res.status, data };
  }

  private async refresh(): Promise<boolean> {
    if (!this.refreshing) {
      this.refreshing = (async () => {
        const t = await this.store.get();
        if (!t) return false;
        const r = await this.raw('/auth/refresh', 'POST', { refresh_token: t.refresh_token }, null);
        if (r.status !== 200) { await this.store.set(null); this.onSignedOut(); return false; }
        await this.store.set(r.data as Tokens);
        return true;
      })().finally(() => { this.refreshing = null; });
    }
    return this.refreshing;
  }

  async request<T>(path: string, { method = 'GET', body }: { method?: string; body?: unknown } = {}): Promise<T> {
    let t = await this.store.get();
    if (!t) throw new ApiError(401, 'signed_out', 'Sign in to continue.');
    let r = await this.raw(path, method, body, t.access_token);
    if (r.status === 401 && await this.refresh()) {
      t = await this.store.get();
      r = await this.raw(path, method, body, t!.access_token);
    }
    if (r.status >= 400) throw new ApiError(r.status, r.data?.error ?? 'error', r.data?.message ?? 'Something went wrong. Try again.');
    return r.data as T;
  }

  async signIn(email: string, password: string, device: { name: string; platform: 'ios' | 'android' }) {
    const r = await this.raw('/auth/login', 'POST', { email: email.trim(), password, device_name: device.name, platform: device.platform }, null);
    if (r.status !== 200) throw new ApiError(r.status, r.data?.error ?? 'error', r.data?.message ?? 'Sign-in failed.');
    const { user, ...tokens } = r.data;
    await this.store.set(tokens as Tokens);
    return user as Me['user'];
  }
  async signOut() {
    const t = await this.store.get();
    if (t) await this.raw('/auth/logout', 'POST', {}, t.access_token).catch(() => {});
    await this.store.set(null);
  }
  async isSignedIn() { return Boolean(await this.store.get()); }

  me() { return this.request<Me>('/me'); }
  dashboard(id: number) { return this.request<Dashboard>(`/businesses/${id}`); }
  orders(id: number, opts: { status?: string; before?: number } = {}) {
    const q = new URLSearchParams(Object.entries(opts).filter(([, v]) => v != null).map(([k, v]) => [k, String(v)])).toString();
    return this.request<{ orders: Order[]; next_before: number | null; statuses: Record<string, string> }>(`/businesses/${id}/orders${q ? `?${q}` : ''}`);
  }
  order(id: number, orderId: number) { return this.request<{ order: Order & { customer_address: string; customer_notes: string | null }; items: { product_name: string; quantity: number; line_total_minor: number }[]; history: { to_status: string; note: string | null; created_at: string; by: string | null }[]; statuses: Record<string, string> }>(`/businesses/${id}/orders/${orderId}`); }
  setOrderStatus(id: number, orderId: number, status: string, note?: string) { return this.request<{ ok: true }>(`/businesses/${id}/orders/${orderId}/status`, { method: 'POST', body: { status, note } }); }
  cloudy(id: number) { return this.request<{ ai_ready: boolean; agents: { name: string; role: string }[]; messages: { role: string; content: string }[] }>(`/businesses/${id}/cloudy`); }
  askCloudy(id: number, message: string) { return this.request<{ steps: { kind: string; text?: string; tool?: string }[] }>(`/businesses/${id}/cloudy`, { method: 'POST', body: { message } }); }
  integrations(id: number) { return this.request<{ integrations: { key: string; name: string; status: string; detail: string | null }[] }>(`/businesses/${id}/integrations`); }
  subscription(id: number) { return this.request<{ status: string; open: boolean; expires_on: string | null; plans: { key: string; label: string; price_minor: number; currency: string }[]; manage_url: string }>(`/businesses/${id}/subscription`); }
  devices() { return this.request<{ devices: { id: number; device_name: string; platform: string; last_used_at: string; current: boolean }[] }>('/me/devices'); }
  signOutDevice(deviceId: number) { return this.request<{ ok: true }>(`/me/devices/${deviceId}`, { method: 'DELETE' }); }
  setPushToken(token: string | null) { return this.request<{ ok: true }>('/me/push-token', { method: 'PUT', body: { token } }); }
  requestDeletion(password: string) { return this.request<{ ok: true; message: string }>('/me/deletion-request', { method: 'POST', body: { password } }); }
}

// Money in minor units → "₦15,000.00" (the business's own currency).
export function money(minor: number, currency: string) {
  try { return new Intl.NumberFormat('en-NG', { style: 'currency', currency }).format(minor / 100); } catch { return `${currency} ${(minor / 100).toFixed(2)}`; }
}
