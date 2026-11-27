// In-memory Admin session token store (never persisted in localStorage or sessionStorage)
let adminBearerToken: string | null = null;
const sessionExpiredListeners = new Set<() => void>();

export class AdminSessionExpiredError extends Error {
  constructor(message = 'Sesi Admin telah berakhir. Silakan masuk Admin kembali.') {
    super(message);
    this.name = 'AdminSessionExpiredError';
  }
}

export interface AdminAuthStatus {
  configured: boolean;
  source: 'env' | 'claimed' | 'unclaimed';
  authenticated: boolean;
}

export function getAdminSessionToken(): string | null {
  return adminBearerToken;
}

export function setAdminSessionToken(token: string | null): void {
  adminBearerToken = token && token.trim() ? token.trim() : null;
}

export function notifyAdminSessionExpired(): void {
  adminBearerToken = null;
  for (const listener of sessionExpiredListeners) {
    try {
      listener();
    } catch {
      // Ignore listener errors
    }
  }
}

export function onAdminSessionExpired(listener: () => void): () => void {
  sessionExpiredListeners.add(listener);
  return () => {
    sessionExpiredListeners.delete(listener);
  };
}

export async function fetchAdminStatus(): Promise<AdminAuthStatus> {
  const headers: Record<string, string> = {};
  if (adminBearerToken) {
    headers.Authorization = `Bearer ${adminBearerToken}`;
  }
  try {
    const resp = await fetch('/api/admin/status', {headers});
    if (!resp.ok) {
      return {configured: false, source: 'unclaimed', authenticated: false};
    }
    const data = (await resp.json()) as Partial<AdminAuthStatus>;
    if (!data.authenticated && adminBearerToken) {
      adminBearerToken = null;
    }
    return {
      configured: Boolean(data.configured),
      source:
        data.source === 'env' || data.source === 'claimed' || data.source === 'unclaimed'
          ? data.source
          : 'unclaimed',
      authenticated: Boolean(data.authenticated),
    };
  } catch {
    return {configured: false, source: 'unclaimed', authenticated: Boolean(adminBearerToken)};
  }
}

export async function setupInitialAdminPasscode(passcode: string): Promise<{ok: boolean; error?: string}> {
  try {
    const resp = await fetch('/api/admin/setup', {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({passcode}),
    });
    const data = (await resp.json().catch(() => ({}))) as {token?: string; error?: string};
    if (!resp.ok || !data.token) {
      return {ok: false, error: data.error || 'Gagal menyimpan sandi Admin.'};
    }
    setAdminSessionToken(data.token);
    return {ok: true};
  } catch {
    return {ok: false, error: 'Gagal menghubungi server.'};
  }
}

export async function loginAdminPasscode(passcode: string): Promise<{ok: boolean; error?: string}> {
  try {
    const resp = await fetch('/api/admin/login', {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({passcode}),
    });
    const data = (await resp.json().catch(() => ({}))) as {token?: string; error?: string};
    if (!resp.ok || !data.token) {
      return {ok: false, error: data.error || 'Sandi Admin tidak sesuai.'};
    }
    setAdminSessionToken(data.token);
    return {ok: true};
  } catch {
    return {ok: false, error: 'Gagal menghubungi server.'};
  }
}

export async function changeAdminPasscode(
  currentPasscode: string,
  newPasscode: string
): Promise<{ok: boolean; error?: string}> {
  const token = adminBearerToken;
  if (!token) {
    notifyAdminSessionExpired();
    return {ok: false, error: 'Sesi Admin telah berakhir. Silakan masuk kembali.'};
  }
  try {
    const resp = await fetch('/api/admin/change-passcode', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({currentPasscode, newPasscode}),
    });
    if (resp.status === 401 || resp.status === 403) {
      const data = (await resp.json().catch(() => ({}))) as {error?: string};
      // Only expire session if token itself was rejected (not wrong current passcode)
      if (data.error && data.error.toLowerCase().includes('sesi')) {
        notifyAdminSessionExpired();
      }
      return {ok: false, error: data.error || 'Sandi Admin saat ini tidak sesuai.'};
    }
    const data = (await resp.json().catch(() => ({}))) as {token?: string; error?: string};
    if (!resp.ok || !data.token) {
      return {ok: false, error: data.error || 'Gagal mengubah sandi Admin.'};
    }
    setAdminSessionToken(data.token);
    return {ok: true};
  } catch {
    return {ok: false, error: 'Gagal menghubungi server.'};
  }
}

export async function logoutAdminSession(): Promise<void> {
  const token = adminBearerToken;
  adminBearerToken = null;
  if (!token) return;
  try {
    await fetch('/api/admin/logout', {
      method: 'POST',
      headers: {Authorization: `Bearer ${token}`},
    });
  } catch {
    // Ignore logout network failures
  }
}
