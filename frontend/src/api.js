/**
 * Centralized API client using relative same-origin URLs, explicit timeouts,
 * Content-Type checking, and normalized error handling.
 */
async function request(path, { method = 'GET', body = undefined, timeoutMs = 12000 } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const headers = { Accept: 'application/json' };
  const init = { method, headers, credentials: 'same-origin', signal: controller.signal };

  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(body);
  }

  try {
    const res = await fetch(path, init);
    const contentType = res.headers.get('content-type') || '';
    const isJson = contentType.includes('application/json');
    const data = isJson ? await res.json() : await res.text();

    if (!res.ok) {
      const msg = isJson && data?.error?.message
        ? data.error.message
        : `Request failed (HTTP ${res.status})`;
      const err = new Error(msg);
      err.status = res.status;
      err.code = isJson ? data?.error?.code : 'HTTP_ERROR';
      throw err;
    }
    return data;
  } catch (err) {
    if (err.name === 'AbortError') {
      throw new Error('Request timed out. Verify the backend server is responsive.');
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

export const api = {
  health: () => request('/api/health'),
  authMe: () => request('/api/auth/me'),
  authRegister: (payload) => request('/api/auth/register', { method: 'POST', body: payload }),
  authLogin: (payload) => request('/api/auth/login', { method: 'POST', body: payload }),
  authLogout: () => request('/api/auth/logout', { method: 'POST' }),
  adminUsers: ({ search = '', role = 'all', status = 'all', limit = 10, offset = 0 } = {}) => {
    const qs = new URLSearchParams({ role, status, limit: String(limit), offset: String(offset) });
    if (search) qs.set('search', search);
    return request(`/api/admin/users?${qs.toString()}`);
  },
  adminUpdateUserRole: (id, role) =>
    request(`/api/admin/users/${encodeURIComponent(id)}/role`, { method: 'PATCH', body: { role } }),
  adminAudit: ({ action = 'all', q = '', from = '', to = '', limit = 15, offset = 0 } = {}) => {
    const qs = new URLSearchParams({ limit: String(limit), offset: String(offset) });
    if (action && action !== 'all') qs.set('action', action);
    if (q) qs.set('q', q);
    if (from) qs.set('from', from);
    if (to) qs.set('to', to);
    return request(`/api/admin/audit?${qs.toString()}`);
  },
  overview: (hours = 168) => request(`/api/overview?hours=${encodeURIComponent(hours)}`),
  assets: () => request('/api/assets'),
  assetDetail: (id) => request(`/api/assets/${encodeURIComponent(id)}`),
  telemetry: ({ assetId, limit = 168 }) =>
    request(`/api/telemetry?assetId=${encodeURIComponent(assetId)}&limit=${encodeURIComponent(limit)}`),
  ingestReading: (payload) => request('/api/telemetry/ingest', { method: 'POST', body: payload }),
  uploadCsv: (payload) => request('/api/telemetry/upload-csv', { method: 'POST', body: payload, timeoutMs: 25000 }),
  ingestionRuns: () => request('/api/ingestion/runs'),
  simulateTick: () => request('/api/simulator/tick', { method: 'POST' }),
  weather: (hours = 48) => request(`/api/weather?hours=${encodeURIComponent(hours)}`),
  benchmarks: () => request('/api/benchmarks'),
  intelligenceMaintenance: (hours = 168) => request(`/api/intelligence/maintenance?hours=${encodeURIComponent(hours)}`),
  intelligenceForecastBenchmarks: () => request('/api/intelligence/forecast-benchmarks'),
  intelligencePhase8b: () => request('/api/intelligence/phase8b'),
  intelligenceBatch2: (hours = 168) => request(`/api/intelligence/batch2?hours=${encodeURIComponent(hours)}`),
  reliabilityOverview: () => request('/api/reliability/overview'),
  reliabilityDrift: ({ assetId, normalization = 'standardized_baseline', windowHours = 72, baselineHours = 96, persist = false }) =>
    request(`/api/reliability/drift?assetId=${encodeURIComponent(assetId)}&normalization=${encodeURIComponent(normalization)}&windowHours=${encodeURIComponent(windowHours)}&baselineHours=${encodeURIComponent(baselineHours)}&persist=${persist ? '1' : '0'}`),
  reliabilityDriftHistory: ({ assetId = '', limit = 20 } = {}) =>
    request(`/api/reliability/drift/history?${assetId ? `assetId=${encodeURIComponent(assetId)}&` : ''}limit=${encodeURIComponent(limit)}`),
  reliabilityShadow: ({ assetId, targetCoverage = 0.9, persist = false }) =>
    request(`/api/reliability/shadow?assetId=${encodeURIComponent(assetId)}&targetCoverage=${encodeURIComponent(targetCoverage)}&persist=${persist ? '1' : '0'}`),
  reliabilityExplain: (payload) => request('/api/reliability/explain', { method: 'POST', body: payload }),
  forecast: ({ assetId, trainRatio = 0.75, lambda = 1.5 }) =>
    request(`/api/forecast?assetId=${encodeURIComponent(assetId)}&trainRatio=${encodeURIComponent(trainRatio)}&lambda=${encodeURIComponent(lambda)}`),
  simulateStorage: (params) => request('/api/storage/simulate', { method: 'POST', body: params }),
  optimizeStorage: (params) => request('/api/storage/optimize', { method: 'POST', body: params, timeoutMs: 30000 }),
  faults: ({ status = 'all', severity = 'all', assetId = 'all' } = {}) =>
    request(`/api/faults?status=${encodeURIComponent(status)}&severity=${encodeURIComponent(severity)}&assetId=${encodeURIComponent(assetId)}`),
  updateFault: (id, payload) => request(`/api/faults/${encodeURIComponent(id)}`, { method: 'PATCH', body: payload }),
  assistantHistory: () => request('/api/assistant/history'),
  askAssistant: (message) => request('/api/assistant', { method: 'POST', body: { message }, timeoutMs: 18000 }),
  getSettings: () => request('/api/settings'),
  updateSettings: (patch) => request('/api/settings', { method: 'PATCH', body: patch }),
  auditReport: (hours = 168) => request(`/api/reports/audit?hours=${encodeURIComponent(hours)}`),
};
