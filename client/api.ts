export class ApiError extends Error {
  status: number;
  code: string;
  details: unknown;
  constructor(message: string, status: number, code = 'request_failed', details?: unknown) { super(message); this.name = 'ApiError'; this.status = status; this.code = code; this.details = details; }
}

export async function api<T>(path: string, options: RequestInit = {}, timeoutMs = 25000): Promise<T> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(path, { ...options, credentials: 'same-origin', signal: options.signal || controller.signal, headers: { ...(!(options.body instanceof FormData) && options.body ? { 'Content-Type': 'application/json' } : {}), ...options.headers } });
    const contentType = response.headers.get('content-type') || '';
    const data = contentType.includes('application/json') ? await response.json() : null;
    if (!response.ok) throw new ApiError(data?.error?.message || 'We couldn’t complete that step. Please try again.', response.status, data?.error?.code, data?.error?.details);
    return data as T;
  } catch (error) {
    if (error instanceof ApiError) throw error;
    if (error instanceof DOMException && error.name === 'AbortError') throw new ApiError('This is taking longer than expected. Check the result before trying again.', 0, 'timeout');
    throw new ApiError('You seem to be offline. Your saved progress is safe. Reconnect and try again.', 0, 'network_error');
  } finally { clearTimeout(timeout); }
}
export const post = <T = { ok: boolean }>(path: string, data: unknown = {}, options: { assignment?: string } = {}) => api<T>(path, { method: 'POST', body: JSON.stringify(data), ...(options.assignment ? { headers: { 'X-Saathi-Assignment': options.assignment } } : {}) });

export function getPosition(): Promise<GeolocationPosition> {
  return new Promise((resolve, reject) => {
    if (!navigator.geolocation) return reject(new Error('Location isn’t available in this browser. Open Saathi in Safari and try again.'));
    if (!window.isSecureContext) return reject(new Error('Location needs a secure connection. Open the secure Saathi link.'));
    navigator.geolocation.getCurrentPosition(resolve, error => reject(new ApiError(error.code === 1 ? 'Location permission was not granted. Allow location for this site in Safari, then try again.' : error.code === 3 ? 'We couldn’t get your location in time. Move near a window and try again.' : 'Your location is unavailable right now. Check location settings and try again.', 0, error.code === 1 ? 'permission_denied' : error.code === 3 ? 'timeout' : 'position_unavailable')), { enableHighAccuracy: true, timeout: 15000, maximumAge: 0 });
  });
}

export function locationErrorCode(error: unknown): 'permission_denied' | 'timeout' | 'position_unavailable' {
  return error instanceof ApiError && error.code === 'permission_denied' ? 'permission_denied' : error instanceof ApiError && error.code === 'timeout' ? 'timeout' : 'position_unavailable';
}
