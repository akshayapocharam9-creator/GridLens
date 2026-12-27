import test from 'node:test';
import assert from 'node:assert/strict';
import {
  computeCellTemperature,
  computeSolarPowerKw,
  computeWindPowerKw,
  deriveElectricals,
  stepBatteryState,
} from '../backend/src/services/physics.js';

test('solar PV produces zero output at night and obeys temperature derating', () => {
  const night = computeSolarPowerKw({ ratedCapacityKw: 50, irradianceWm2: 0, ambientTempC: 24 });
  assert.equal(night.powerKw, 0);
  assert.equal(night.efficiencyPct, 0);

  const cool = computeSolarPowerKw({ ratedCapacityKw: 50, irradianceWm2: 1000, ambientTempC: 20 });
  const hot = computeSolarPowerKw({ ratedCapacityKw: 50, irradianceWm2: 1000, ambientTempC: 45 });
  assert.ok(cool.powerKw > hot.powerKw, 'Hotter ambient temp must reduce PV AC output');
  assert.ok(cool.powerKw <= 50 && hot.powerKw > 0);

  const tCell = computeCellTemperature(25, 800, 45);
  assert.equal(tCell, 50); // 25 + ((45 - 20)/800)*800 = 50
});

test('wind power curve honors cut-in, cubic ramp, rated plateau, and storm cut-out', () => {
  const low = computeWindPowerKw({ ratedCapacityKw: 50, windSpeedMs: 2.5 });
  assert.equal(low.powerKw, 0);
  assert.equal(low.belowCutIn, true);

  const midLow = computeWindPowerKw({ ratedCapacityKw: 50, windSpeedMs: 6.0 });
  const midHigh = computeWindPowerKw({ ratedCapacityKw: 50, windSpeedMs: 9.0 });
  assert.ok(midHigh.powerKw > midLow.powerKw * 2.5, 'Cubic wind ramp should increase super-linearly');

  const rated = computeWindPowerKw({ ratedCapacityKw: 50, windSpeedMs: 14.0 });
  assert.ok(rated.powerKw > 40 && rated.powerKw <= 50);

  const storm = computeWindPowerKw({ ratedCapacityKw: 50, windSpeedMs: 26.5 });
  assert.equal(storm.powerKw, 0);
  assert.equal(storm.cutOut, true);
});

test('battery step conserves energy and enforces SoC & C-rate limits', () => {
  // Charge test
  const chg = stepBatteryState({
    socPct: 50,
    energyCapacityKwh: 100,
    ratedPowerKw: 40,
    requestedNetKw: 60, // exceeds rated 40 kW
    dtHours: 1,
    chargeEfficiency: 0.9,
    dischargeEfficiency: 0.9,
    selfDischargePerHour: 0,
  });
  assert.equal(chg.actualPowerKw, 40);
  // Stored energy = 50 + 40 * 0.9 = 86 kWh
  assert.equal(chg.energyStoredKwh, 86);
  assert.equal(chg.nextSocPct, 86);
  assert.equal(chg.conversionLossKwh, 4);

  // Discharge floor test
  const dis = stepBatteryState({
    socPct: 20,
    energyCapacityKwh: 100,
    ratedPowerKw: 40,
    requestedNetKw: -50,
    dtHours: 1,
    minSocPct: 15,
    chargeEfficiency: 0.9,
    dischargeEfficiency: 0.9,
    selfDischargePerHour: 0,
  });
  assert.ok(dis.nextSocPct >= 14.999, 'Battery must not violate reserve SoC floor');
  assert.ok(Math.abs(dis.actualPowerKw) <= 5.01, 'Discharge limited to available energy above 15% floor');
});

test('deriveElectricals satisfies P ≈ V * I * pf', () => {
  const e = deriveElectricals(20, 415, { powerFactor: 0.95, driftRatio: 0 });
  const reconKw = (e.voltageV * e.currentA * e.powerFactor) / 1000;
  assert.ok(Math.abs(reconKw - 20) < 0.05);
});

test('physics boundary regression: zero dtHours, NaN irradiance, and negative-zero power', () => {
  const zeroDt = stepBatteryState({ socPct: 50, energyCapacityKwh: 100, ratedPowerKw: 40, requestedNetKw: 20, dtHours: 0 });
  assert.equal(zeroDt.actualPowerKw, 0);
  assert.equal(zeroDt.energyThroughputKwh, 0);
  assert.equal(zeroDt.nextSocPct, 50);

  const nanPv = computeSolarPowerKw({ ratedCapacityKw: 50, irradianceWm2: NaN, ambientTempC: 25 });
  assert.equal(nanPv.powerKw, 0);
  assert.equal(nanPv.cellTempC, 25);

  const atFloor = stepBatteryState({ socPct: 10, energyCapacityKwh: 100, ratedPowerKw: 40, requestedNetKw: -20, dtHours: 1, minSocPct: 15 });
  assert.equal(Object.is(atFloor.actualPowerKw, -0), false);
  assert.equal(atFloor.actualPowerKw, 0);
});
