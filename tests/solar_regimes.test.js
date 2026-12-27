import test from 'node:test';
import assert from 'node:assert/strict';
import {
  classifyCausalForecastRegime,
  classifyRetrospectiveRegime,
  computeClearnessIndex,
  computeExtraterrestrialHorizontalWm2,
  isForecastErrorSensitiveHour,
} from '../backend/src/services/solarRegimes.js';

test('clearness index handles night, dawn stability, clear sky, and overcast accurately', () => {
  assert.equal(computeExtraterrestrialHorizontalWm2(-5, 172), 0);
  assert.equal(computeClearnessIndex(50, 2, 172), null); // low-sun guard avoids division blowup
  const ktClear = computeClearnessIndex(760, 60, 172);
  assert.ok(ktClear > 0.65 && ktClear < 1.0, `Expected clear k_t > 0.65, got ${ktClear}`);
  const ktCloud = computeClearnessIndex(180, 60, 172);
  assert.ok(ktCloud < 0.45, `Expected cloudy k_t < 0.45, got ${ktCloud}`);
});

test('retrospective and causal classifiers keep label spaces explicitly separated', () => {
  const dayPos = { elevationDeg: 45, zenithDeg: 45, azimuthDeg: 180, dayOfYear: 288 };
  const retro = classifyRetrospectiveRegime({
    obsPowerKw: 540,
    obsPoaWm2: 880,
    prevObsPoaWm2: 750,
    nwpGhiForClearnessWm2: 650,
    nwpCloudCoverPct: 5,
    solarPos: dayPos,
    ratedDcKw: 893,
    exportCapKw: 500,
    localHour: 13,
  });
  assert.equal(retro.labelSpace, 'retrospective_observed');
  assert.equal(retro.primaryRegime, 'export_limited');
  assert.equal(retro.flags.isExportLimited, true);
  assert.equal(retro.flags.isErrorSensitive, true);

  const causal = classifyCausalForecastRegime({
    forecastGhiWm2: 650,
    forecastPoaWm2: 860,
    prevForecastPoaWm2: 640,
    forecastCloudCoverPct: 10,
    forecastBaseAcKw: 470,
    solarPos: dayPos,
    ratedDcKw: 893,
    exportCapKw: 500,
    localHour: 15,
  });
  assert.equal(causal.labelSpace, 'causal_forecast_time');
  assert.equal(causal.routingBucket, 'high_output_or_export_prone');
  assert.equal(causal.flags.isRapidRamp, true);
  assert.equal(causal.flags.isExportProne, true);
  assert.equal(causal.flags.isErrorSensitive, true);
  assert.ok(causal.errorSensitiveReasons.includes('near_export_cap_boundary'));
  assert.ok(causal.errorSensitiveReasons.includes('pre_peak_tou_transition'));
});

test('nighttime, rapid ramp, cloudy, and boundary sensitivity helpers behave deterministically', () => {
  const nightPos = { elevationDeg: -10, zenithDeg: 100, azimuthDeg: 350, dayOfYear: 288 };
  const n = classifyCausalForecastRegime({
    forecastGhiWm2: 0, forecastPoaWm2: 0, forecastBaseAcKw: 0,
    solarPos: nightPos, ratedDcKw: 893, exportCapKw: 500,
  });
  assert.equal(n.routingBucket, 'night');
  assert.equal(n.skyCondition, 'night');
  assert.equal(n.clearnessIndexKt, null);

  const dayPos = { elevationDeg: 40, zenithDeg: 50, azimuthDeg: 150, dayOfYear: 288 };
  const ramp = classifyCausalForecastRegime({
    forecastGhiWm2: 450, forecastPoaWm2: 520, prevForecastPoaWm2: 260,
    forecastCloudCoverPct: 30, forecastBaseAcKw: 300,
    solarPos: dayPos, ratedDcKw: 893, exportCapKw: 500, localHour: 10,
  });
  assert.equal(ramp.flags.isRapidRamp, true);
  assert.equal(ramp.routingBucket, 'cloudy_or_ramp');

  const notSens = isForecastErrorSensitiveHour({ powerEstimateKw: 150, exportCapKw: 500, localHour: 10 });
  assert.equal(notSens.sensitive, false);
});
