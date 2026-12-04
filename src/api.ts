import { Capacitor } from '@capacitor/core';
import { handleNativeApi, subscribeNativeTelemetry } from './nativeModem';
import type { TelemetrySnapshot } from './types';

const TOKEN_KEY = 'onewifi_token';
const AGENT_URL_KEY = 'onewifi_agent_url';
export const DEFAULT_LOCAL_AGENT_URL = 'http://localhost:4000';

export function isNativeApp(): boolean {
  try {
    return Capacitor.isNativePlatform();
  } catch {
    return false;
  }
}

export function isLocalOrigin(): boolean {
  if (isNativeApp()) return true;
  if (typeof window === 'undefined') return true;
  const host = window.location.hostname;
  if (host === 'localhost' || host === '127.0.0.1' || host === '[::1]') return true;
  if (/^192\.168\.\d+\.\d+$/.test(host) || /^10\.\d+\.\d+\.\d+$/.test(host)) return true;
  if (/^172\.(1[6-9]|2\d|3[0-1])\.\d+\.\d+$/.test(host)) return true;
  return false;
}

export function isHostedMode(): boolean {
  if (isNativeApp()) return false;
  return !isLocalOrigin() || Boolean(localStorage.getItem(AGENT_URL_KEY));
}

export function normalizeAgentUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, '');
  if (!trimmed) return '';
  if (!/^https?:\/\//i.test(trimmed)) return `http://${trimmed}`;
  return trimmed;
}

export function getAgentUrl(): string {
  if (isNativeApp()) return '';
  if (typeof window === 'undefined') return '';
  const params = new URLSearchParams(window.location.search);
  const queryAgent = params.get('agent');
  if (queryAgent) {
    const normalized = normalizeAgentUrl(queryAgent);
    if (normalized) localStorage.setItem(AGENT_URL_KEY, normalized);
  }
  const stored = localStorage.getItem(AGENT_URL_KEY);
  if (stored) return normalizeAgentUrl(stored);
  return isLocalOrigin() ? '' : DEFAULT_LOCAL_AGENT_URL;
}

export function setAgentUrl(url: string) {
  const normalized = normalizeAgentUrl(url);
  if (normalized) localStorage.setItem(AGENT_URL_KEY, normalized);
  else localStorage.removeItem(AGENT_URL_KEY);
}

export function getApiBase(): string {
  const agent = getAgentUrl();
  return agent ? `${agent}/api` : '/api';
}

export function getStreamUrl(token: string | null): string {
  const base = `${getApiBase()}/telemetry/stream`;
  return token ? `${base}?token=${encodeURIComponent(token)}` : base;
}

export function getStoredToken(): string | null {
  return localStorage.getItem(TOKEN_KEY);
}

export function setStoredToken(token: string | null) {
  if (token) localStorage.setItem(TOKEN_KEY, token);
  else localStorage.removeItem(TOKEN_KEY);
}

export async function checkAgentHealth(customUrl?: string): Promise<{ ok: boolean; service?: string; uptime?: number } | null> {
  if (isNativeApp()) return { ok: true, service: 'OneWiFi Android Native' };
  const base = customUrl !== undefined ? normalizeAgentUrl(customUrl) : getAgentUrl();
  const url = base ? `${base}/api/health` : '/api/health';
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(2500) });
    if (!res.ok) return null;
    const data = (await res.json()) as { ok?: boolean; service?: string; uptime?: number };
    return data.ok ? { ok: true, service: data.service, uptime: data.uptime } : null;
  } catch {
    return null;
  }
}

export function subscribeTelemetryStream(
  onSnapshot: (snap: TelemetrySnapshot) => void,
  onLiveChange: (live: boolean) => void
): () => void {
  if (isNativeApp()) {
    return subscribeNativeTelemetry(onSnapshot, onLiveChange);
  }
  const token = getStoredToken();
  const es = new EventSource(getStreamUrl(token));
  es.onopen = () => onLiveChange(true);
  es.onmessage = (ev) => {
    try {
      onSnapshot(JSON.parse(ev.data) as TelemetrySnapshot);
    } catch {}
  };
  es.onerror = () => onLiveChange(false);
  return () => {
    es.close();
    onLiveChange(false);
  };
}

export async function api<T = unknown>(path: string, options: RequestInit = {}): Promise<T> {
  if (isNativeApp()) {
    return handleNativeApi<T>(path, options);
  }

  const token = getStoredToken();
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...(options.headers as Record<string, string> | undefined),
  };
  if (token) headers.Authorization = `Bearer ${token}`;

  let res: Response;
  try {
    res = await fetch(`${getApiBase()}${path}`, {
      ...options,
      headers,
    });
  } catch {
    throw new Error('AGENT_OFFLINE');
  }

  const data = await res.json().catch(() => ({}));

  if (res.status === 401 && path !== '/modem/huawei-login' && path !== '/auth/login') {
    setStoredToken(null);
    throw new Error('UNAUTHORIZED');
  }

  if (!res.ok) {
    throw new Error((data as { error?: string }).error || `Request failed (${res.status})`);
  }
  return data as T;
}

export function formatUptime(sec: number): string {
  const d = Math.floor(sec / 86400);
  const h = Math.floor((sec % 86400) / 3600);
  const m = Math.floor((sec % 3600) / 60);
  if (d > 0) return `${d}d ${h}h ${m}m`;
  if (h > 0) return `${h}h ${m}m`;
  return `${m}m ${sec % 60}s`;
}
