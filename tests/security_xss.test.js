import test from 'node:test';
import assert from 'node:assert/strict';
import { escapeHtml } from '../frontend/src/utils.js';
import { rowsToCsv } from '../backend/src/services/reports.js';

test('escapeHtml neutralizes XSS payloads completely', () => {
  const xss = `<img src=x onerror="alert('xss')">`;
  const escaped = escapeHtml(xss);
  assert.ok(!escaped.includes('<img'));
  assert.ok(!escaped.includes('<'));
  assert.ok(escaped.includes('&lt;img'));
  assert.ok(escaped.includes('&quot;'));
});

test('CSV export neutralizes spreadsheet formula injection', () => {
  const csv = rowsToCsv(['note', 'val'], [{ note: '=CMD|"/C calc"!A0', val: 42 }]);
  assert.ok(csv.includes("'=CMD"), 'Leading = must be neutralized with leading apostrophe');
});
