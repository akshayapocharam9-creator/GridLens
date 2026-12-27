import { escapeHtml, fmtHourTick, fmtNum } from './utils.js';

const SVG_NS = 'http://www.w3.org/2000/svg';

function el(tag, attrs = {}) {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v !== undefined && v !== null) node.setAttribute(k, String(v));
  }
  return node;
}

/**
 * Interactive, zero-dependency SVG multi-series line/area chart with optional
 * confidence/prediction interval band, accessible aria-label, and hover crosshair tooltip.
 */
export function renderLineChart(container, {
  labels = [],
  series = [], // [{ name, color, data, fillOpacity?, dash?, width? }]
  band = null, // { lower: [], upper: [], color, name }
  unit = 'kW',
  height = 250,
  ariaLabel = 'Time series chart',
}) {
  container.innerHTML = '';
  if (!labels.length || !series.some((s) => s.data.length > 0)) {
    const empty = document.createElement('div');
    empty.className = 'empty-state';
    empty.textContent = 'No data available for the selected range.';
    container.appendChild(empty);
    return;
  }

  const width = 820;
  const pad = { top: 18, right: 20, bottom: 32, left: 54 };
  const plotW = width - pad.left - pad.right;
  const plotH = height - pad.top - pad.bottom;

  let minY = Infinity;
  let maxY = -Infinity;
  for (const s of series) {
    for (const v of s.data) {
      if (Number.isFinite(v)) {
        if (v < minY) minY = v;
        if (v > maxY) maxY = v;
      }
    }
  }
  if (band) {
    for (const v of [...band.lower, ...band.upper]) {
      if (Number.isFinite(v)) {
        if (v < minY) minY = v;
        if (v > maxY) maxY = v;
      }
    }
  }
  if (!Number.isFinite(minY) || !Number.isFinite(maxY)) {
    minY = 0;
    maxY = 10;
  }
  if (minY > 0) minY = 0;
  if (Math.abs(maxY - minY) < 1e-6) maxY = minY + 10;
  const yPad = (maxY - minY) * 0.08;
  maxY += yPad;
  if (minY < 0) minY -= yPad * 0.4;

  const n = labels.length;
  const xAt = (i) => pad.left + (n === 1 ? plotW / 2 : (i / (n - 1)) * plotW);
  const yAt = (v) => pad.top + ((maxY - v) / (maxY - minY)) * plotH;

  const svg = el('svg', {
    viewBox: `0 0 ${width} ${height}`,
    role: 'img',
    'aria-label': ariaLabel,
  });

  // Horizontal grid lines + y-axis ticks
  const yTicks = 5;
  for (let t = 0; t <= yTicks; t += 1) {
    const val = minY + ((maxY - minY) * t) / yTicks;
    const y = yAt(val);
    svg.appendChild(el('line', {
      x1: pad.left, y1: y, x2: width - pad.right, y2: y,
      stroke: '#e2e8f0', 'stroke-width': 1,
    }));
    const txt = el('text', {
      x: pad.left - 8, y: y + 4,
      'text-anchor': 'end', fill: '#64748b', 'font-size': 11,
      'font-family': 'ui-monospace, monospace',
    });
    txt.textContent = fmtNum(val, Math.abs(maxY - minY) > 20 ? 0 : 1);
    svg.appendChild(txt);
  }

  // Unit caption
  const unitTxt = el('text', {
    x: pad.left - 8, y: 11, 'text-anchor': 'end', fill: '#94a3b8', 'font-size': 10,
  });
  unitTxt.textContent = unit;
  svg.appendChild(unitTxt);

  // X-axis ticks (max 6 labels)
  const xStep = Math.max(1, Math.ceil(n / 6));
  for (let i = 0; i < n; i += xStep) {
    const x = xAt(i);
    const txt = el('text', {
      x, y: height - 10, 'text-anchor': 'middle', fill: '#64748b', 'font-size': 10.5,
      'font-family': 'ui-monospace, monospace',
    });
    txt.textContent = labels[i].includes('T') ? fmtHourTick(labels[i]) : labels[i];
    svg.appendChild(txt);
  }

  // Optional zero baseline if negative values exist
  if (minY < 0) {
    svg.appendChild(el('line', {
      x1: pad.left, y1: yAt(0), x2: width - pad.right, y2: yAt(0),
      stroke: '#94a3b8', 'stroke-width': 1, 'stroke-dasharray': '3 3',
    }));
  }

  // Optional prediction interval band
  if (band && band.upper.length === n && band.lower.length === n) {
    const pts = [];
    for (let i = 0; i < n; i += 1) pts.push(`${xAt(i).toFixed(1)},${yAt(band.upper[i]).toFixed(1)}`);
    for (let i = n - 1; i >= 0; i -= 1) pts.push(`${xAt(i).toFixed(1)},${yAt(band.lower[i]).toFixed(1)}`);
    svg.appendChild(el('polygon', {
      points: pts.join(' '),
      fill: band.color,
      opacity: 0.16,
    }));
  }

  // Series paths
  for (const s of series) {
    const dParts = [];
    let firstValid = null;
    let lastValid = null;
    for (let i = 0; i < s.data.length; i += 1) {
      const v = s.data[i];
      if (!Number.isFinite(v)) continue;
      const x = xAt(i).toFixed(1);
      const y = yAt(v).toFixed(1);
      dParts.push(`${dParts.length === 0 ? 'M' : 'L'}${x},${y}`);
      if (firstValid === null) firstValid = x;
      lastValid = x;
    }
    if (!dParts.length) continue;

    if (s.fillOpacity && firstValid !== null) {
      const base = yAt(Math.max(0, minY)).toFixed(1);
      svg.appendChild(el('path', {
        d: `${dParts.join(' ')} L${lastValid},${base} L${firstValid},${base} Z`,
        fill: s.color,
        opacity: s.fillOpacity,
      }));
    }

    svg.appendChild(el('path', {
      d: dParts.join(' '),
      fill: 'none',
      stroke: s.color,
      'stroke-width': s.width ?? 2,
      'stroke-dasharray': s.dash || null,
      'stroke-linejoin': 'round',
      'stroke-linecap': 'round',
    }));
  }

  // Hover crosshair + tooltip
  const hoverLine = el('line', {
    y1: pad.top, y2: pad.top + plotH, stroke: '#94a3b8', 'stroke-width': 1,
    'stroke-dasharray': '3 3', visibility: 'hidden',
  });
  svg.appendChild(hoverLine);

  const hitRect = el('rect', {
    x: pad.left, y: pad.top, width: plotW, height: plotH, fill: 'transparent',
  });
  svg.appendChild(hitRect);

  const tooltip = document.createElement('div');
  tooltip.className = 'chart-tooltip';
  tooltip.hidden = true;

  hitRect.addEventListener('pointermove', (ev) => {
    const rect = svg.getBoundingClientRect();
    const relX = ((ev.clientX - rect.left) / rect.width) * width;
    const frac = (relX - pad.left) / plotW;
    const idx = Math.max(0, Math.min(n - 1, Math.round(frac * (n - 1))));
    const x = xAt(idx);
    hoverLine.setAttribute('x1', String(x));
    hoverLine.setAttribute('x2', String(x));
    hoverLine.setAttribute('visibility', 'visible');

    const title = labels[idx].includes('T') ? fmtHourTick(labels[idx]) : labels[idx];
    const lines = [title];
    for (const s of series) {
      if (Number.isFinite(s.data[idx])) {
        lines.push(`${s.name}: ${fmtNum(s.data[idx], 2)} ${unit}`);
      }
    }
    tooltip.textContent = lines.join('\n');
    tooltip.hidden = false;

    const tipX = Math.min(rect.width - 170, Math.max(8, ev.clientX - rect.left + 12));
    const tipY = Math.max(6, ev.clientY - rect.top - 10);
    tooltip.style.left = `${tipX}px`;
    tooltip.style.top = `${tipY}px`;
  });

  hitRect.addEventListener('pointerleave', () => {
    hoverLine.setAttribute('visibility', 'hidden');
    tooltip.hidden = true;
  });

  container.appendChild(svg);
  container.appendChild(tooltip);

  // Legend
  const legend = document.createElement('div');
  legend.className = 'chart-legend';
  const items = series.map(
    (s) => `<span class="legend-item"><span class="legend-swatch" style="background:${escapeHtml(s.color)}"></span>${escapeHtml(s.name)}</span>`
  );
  if (band) {
    items.push(`<span class="legend-item"><span class="legend-swatch band" style="background:${escapeHtml(band.color)}"></span>${escapeHtml(band.name)}</span>`);
  }
  legend.innerHTML = items.join('');
  container.appendChild(legend);
}

/**
 * Crisp horizontal bar chart for model RMSE comparison, feature importance, or residuals.
 */
export function renderBarChart(container, {
  items = [], // [{ label, value, color, display? }]
  unit = '',
  ariaLabel = 'Bar chart',
  signed = false,
}) {
  container.innerHTML = '';
  if (!items.length) {
    const empty = document.createElement('div');
    empty.className = 'empty-state';
    empty.textContent = 'No comparison data available.';
    container.appendChild(empty);
    return;
  }

  const rowH = 30;
  const labelW = 210;
  const valW = 86;
  const width = 620;
  const barAreaW = width - labelW - valW - 12;
  const height = Math.max(90, items.length * rowH + 18);

  const maxAbs = Math.max(0.001, ...items.map((d) => Math.abs(Number(d.value) || 0)));
  const zeroX = signed ? labelW + barAreaW / 2 : labelW;

  const svg = el('svg', { viewBox: `0 0 ${width} ${height}`, role: 'img', 'aria-label': ariaLabel });

  if (signed) {
    svg.appendChild(el('line', {
      x1: zeroX, y1: 6, x2: zeroX, y2: height - 8, stroke: '#94a3b8', 'stroke-width': 1,
    }));
  }

  items.forEach((item, idx) => {
    const y = 10 + idx * rowH;
    const lbl = el('text', { x: labelW - 10, y: y + 15, 'text-anchor': 'end', fill: '#334155', 'font-size': 11.5 });
    lbl.textContent = item.label.length > 28 ? `${item.label.slice(0, 27)}…` : item.label;
    svg.appendChild(lbl);

    const v = Number(item.value) || 0;
    const len = (Math.abs(v) / maxAbs) * (signed ? barAreaW / 2 - 4 : barAreaW);
    const barX = signed && v < 0 ? zeroX - len : zeroX;

    svg.appendChild(el('rect', {
      x: barX, y: y + 4, width: Math.max(2, len), height: 14,
      rx: 3, fill: item.color || '#2563eb',
    }));

    const valTxt = el('text', {
      x: width - 6, y: y + 15, 'text-anchor': 'end', fill: '#0f172a',
      'font-size': 11.5, 'font-family': 'ui-monospace, monospace',
    });
    valTxt.textContent = item.display ?? `${fmtNum(v, 2)}${unit ? ` ${unit}` : ''}`;
    svg.appendChild(valTxt);
  });

  container.appendChild(svg);
}
