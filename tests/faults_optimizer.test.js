import test from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../backend/src/db/database.js';
import { seedDatabase } from '../backend/src/db/seed.js';
import { evaluateReadingFaults, listFaults, updateFaultStatus } from '../backend/src/services/faults.js';
import { runStorageSimulation } from '../backend/src/services/storageOptimizer.js';

test('fault engine detects PV underperformance, battery overtemp, and supports acknowledge/resolve lifecycle', () => {
  const db = openDatabase(':memory:');
  seedDatabase(db, { reset: true, hours: 120, seed: 99 });

  const pv = db.prepare('SELECT * FROM assets WHERE id = ?').get('PV-NORTH-01');
  const inserted = evaluateReadingFaults(db, pv, {
    ts: '2026-12-27T07:00:00.000Z',
    power_kw: 15,
    expected_power_kw: 35,
    irradiance_wm2: 780,
    quality_flags: [],
  });
  assert.equal(inserted, 1);

  // Re-evaluating identical timestamp must not duplicate
  const dup = evaluateReadingFaults(db, pv, {
    ts: '2026-12-27T07:00:00.000Z',
    power_kw: 15,
    expected_power_kw: 35,
    irradiance_wm2: 780,
    quality_flags: [],
  });
  assert.equal(dup, 0);

  const [fault] = listFaults(db, { assetId: 'PV-NORTH-01', limit: 1 });
  const ack = updateFaultStatus(db, fault.id, { status: 'acknowledged', note: 'Checking inverter' });
  assert.equal(ack.status, 'acknowledged');
  assert.ok(ack.acknowledged_at);

  const res = updateFaultStatus(db, fault.id, { status: 'resolved', note: 'Cleaned string' });
  assert.equal(res.status, 'resolved');
  assert.ok(res.resolved_at);
  db.close();
});

test('storage optimizer keeps SoC within bounds and reduces peak demand & curtailment', () => {
  const db = openDatabase(':memory:');
  seedDatabase(db, { reset: true, hours: 168, seed: 123, endTimeMs: Date.UTC(2026, 4, 10, 12) });

  const sim = runStorageSimulation(db, {
    windowHours: 168,
    batteryCapacityKwh: 160,
    maxPowerKw: 50,
    minSocPct: 15,
    maxSocPct: 95,
    roundTripEfficiencyPct: 90,
    tariffMode: 'tou',
    peakShaveTargetKw: 40,
  });

  assert.ok(sim.timeline.length === 168);
  for (const pt of sim.timeline) {
    assert.ok(pt.socPct >= 14.9 && pt.socPct <= 95.1, `SoC out of bounds: ${pt.socPct}`);
  }
  assert.ok(sim.optimized.peakGridKw <= sim.baseline.peakGridKw);
  assert.ok(sim.impact.curtailmentAvoidedKwh >= 0);
  assert.ok(sim.optimized.conversionLossesKwh >= 0);
  assert.ok(sim.assumptions.length >= 3);
  assert.ok(Number.isFinite(sim.impact.terminalEnergyDeltaKwh));
  assert.ok(Number.isFinite(sim.impact.socAdjustedCostSavings));
  db.close();
});

test('fault escalation regression: warning to critical fires during 6h cooldown while duplicate warning is suppressed', () => {
  const db = openDatabase(':memory:');
  seedDatabase(db, { reset: true, hours: 96, seed: 7 });
  db.exec('DELETE FROM faults');
  const pv = db.prepare('SELECT * FROM assets WHERE id = ?').get('PV-NORTH-01');

  assert.equal(evaluateReadingFaults(db, pv, { ts: '2027-01-01T03:00:00Z', power_kw: 20, expected_power_kw: 30, irradiance_wm2: 700, quality_flags: [] }), 1);
  assert.equal(evaluateReadingFaults(db, pv, { ts: '2027-01-01T04:00:00Z', power_kw: 20, expected_power_kw: 30, irradiance_wm2: 700, quality_flags: [] }), 0);
  assert.equal(evaluateReadingFaults(db, pv, { ts: '2027-01-01T05:00:00Z', power_kw: 5, expected_power_kw: 30, irradiance_wm2: 700, quality_flags: [] }), 1);
  assert.equal(evaluateReadingFaults(db, pv, { ts: '2027-01-01T06:00:00Z', power_kw: 5, expected_power_kw: 30, irradiance_wm2: 700, quality_flags: [] }), 0);
  db.close();
});

test('optimizer regression: uncapped large battery off-peak charging never exceeds baseline peak demand', () => {
  const db = openDatabase(':memory:');
  seedDatabase(db, { reset: true, hours: 168, seed: 20260416, endTimeMs: Date.UTC(2026, 11, 27, 10) });
  const sim = runStorageSimulation(db, {
    windowHours: 168,
    batteryCapacityKwh: 400,
    maxPowerKw: 120,
    tariffMode: 'tou',
    enableOffPeakCharge: true,
    peakShaveTargetKw: null,
  });
  assert.ok(
    sim.optimized.peakGridKw <= sim.baseline.peakGridKw + 0.01,
    `Optimized peak ${sim.optimized.peakGridKw} exceeded baseline peak ${sim.baseline.peakGridKw}`
  );
  db.close();
});
