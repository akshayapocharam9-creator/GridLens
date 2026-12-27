/**
 * Safe HTML escaping helper — eliminates the innerHTML XSS vulnerability present
 * in the original SIP frontend (archive/original-sip-frontend/app.js:148).
 */
export function escapeHtml(value) {
  if (value === null || value === undefined) return '';
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function fmtNum(value, digits = 1) {
  if (value === null || value === undefined || !Number.isFinite(Number(value))) return '—';
  return Number(value).toLocaleString('en-IN', {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  });
}

export function fmtCurrency(value, symbol = '₹') {
  if (value === null || value === undefined || !Number.isFinite(Number(value))) return '—';
  return `${symbol}${Math.round(Number(value)).toLocaleString('en-IN')}`;
}

export function fmtTimeShort(tsIso) {
  if (!tsIso) return '—';
  const d = new Date(tsIso);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleString('en-IN', {
    month: 'short',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
}

export function fmtHourTick(tsIso) {
  const d = new Date(tsIso);
  if (Number.isNaN(d.getTime())) return '';
  return `${String(d.getDate()).padStart(2, '0')}/${String(d.getMonth() + 1).padStart(2, '0')} ${String(d.getHours()).padStart(2, '0')}:00`;
}

export function provenanceLabel(sources = []) {
  const set = new Set(Array.isArray(sources) ? sources : [sources]);
  const parts = [];
  if (set.has('live_iot')) parts.push('Live IoT');
  if (set.has('user_upload')) parts.push('Uploaded CSV');
  if (set.has('simulated_iot')) parts.push('Simulated IoT (Physics Model)');
  if (parts.length === 0) return 'No data yet';
  return parts.join(' + ');
}

export function showToast(message, variant = 'info') {
  const region = document.getElementById('toast-region');
  if (!region) return;
  const el = document.createElement('div');
  el.className = `toast ${variant}`;
  el.textContent = message;
  region.appendChild(el);
  setTimeout(() => {
    el.remove();
  }, 4200);
}

export function triggerDownload(filename, content, mimeType) {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
