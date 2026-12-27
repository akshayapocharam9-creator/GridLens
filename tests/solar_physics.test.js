import test from 'node:test';
import assert from 'node:assert/strict';
import {
  computeAngleOfIncidenceCos,
  computeFaimanCellTempC,
  computeSolarPosition,
  convertNwpToPvAcKw,
  transposeToPoa,
} from '../backend/src/services/solarPhysics.js';
import { computeCellTemperature } from '../backend/src/services/physics.js';

const approx = (actual, expected, tol, msg = '') => {
  assert.ok(Math.abs(actual - expected) <= tol, `${msg}: expected ${expected}, got ${actual} (diff ${Math.abs(actual - expected)})`);
};

// Arbuckle, CA reference coordinates (test fixture only; not hardcoded in solarPhysics.js)
const LAT = 38.996306;
const LON = -122.134111;

test('solar position matches independent astronomical reference dates & locations', () => {
  // 1. Solar noon near summer solstice in Arbuckle CA (2024-06-21 ~20:10Z)
  // Independent expected max elevation: 90 - |38.996 - 23.44| = 74.44°
  const noonJun = computeSolarPosition(Date.parse('2024-06-21T20:10:00Z'), LAT, LON);
  approx(noonJun.elevationDeg, 74.44, 0.5, 'Arbuckle summer solstice noon elevation');
  approx(noonJun.azimuthDeg, 180, 2.5, 'Northern hemisphere noon azimuth ~South (180°)');
  approx(noonJun.elevationDeg + noonJun.zenithDeg, 90, 0.01, 'elevation + zenith = 90°');

  // 2. Equinox sunrise/sunset at equator (0°, 0°) — 2024-03-20
  const eqNoon = computeSolarPosition(Date.parse('2024-03-20T12:07:00Z'), 0, 0);
  approx(eqNoon.elevationDeg, 90, 0.6, 'Equator equinox noon near zenith');
  const eqAm = computeSolarPosition(Date.parse('2024-03-20T06:10:00Z'), 0, 0);
  approx(eqAm.azimuthDeg, 90, 2.0, 'Equinox morning azimuth due East (90°)');
  const eqPm = computeSolarPosition(Date.parse('2024-03-20T18:05:00Z'), 0, 0);
  approx(eqPm.azimuthDeg, 270, 2.0, 'Equinox evening azimuth due West (270°)');

  // 3. Southern hemisphere solar noon (Sydney -33.87°, 151.21°) in Dec -> due North (0°/360°)
  const sydNoon = computeSolarPosition(Date.parse('2024-12-21T01:55:00Z'), -33.87, 151.21);
  assert.ok(sydNoon.azimuthDeg < 5 || sydNoon.azimuthDeg > 355, `Expected Sydney noon ~North, got ${sydNoon.azimuthDeg}`);
  approx(sydNoon.elevationDeg, 90 - Math.abs(-33.87 - -23.44), 0.6, 'Sydney Dec solstice elevation');

  // 4. Continuity check across 1-hour steps on clear day
  let prev = computeSolarPosition(Date.parse('2024-06-15T14:00:00Z'), LAT, LON);
  for (let h = 15; h <= 23; h += 1) {
    const cur = computeSolarPosition(Date.parse(`2024-06-15T${String(h).padStart(2, '0')}:00:00Z`), LAT, LON);
    assert.ok(Math.abs(cur.elevationDeg - prev.elevationDeg) < 15, 'Elevation jump too large');
    assert.ok(cur.azimuthDeg >= prev.azimuthDeg, `Azimuth should increase monotonically clockwise: ${prev.azimuthDeg} -> ${cur.azimuthDeg}`);
    prev = cur;
  }

  // 5. Invalid coordinate throws RangeError
  assert.throws(() => computeSolarPosition(Date.now(), 95, 0), RangeError);
});

test('angle of incidence and south-facing 25° geometry behave physically', () => {
  // Sun directly normal to a 25°-tilted due-South panel (zenith=25°, elevation=65°, azimuth=180°) -> cos(0)=1
  approx(computeAngleOfIncidenceCos({ zenithDeg: 25, azimuthDeg: 180 }, 25, 180), 1.0, 1e-5, 'exact normal incidence');
  // Sun directly behind panel (north, azimuth=0°, low elevation 15° -> zenith=75°) -> cos < 0
  const behind = computeAngleOfIncidenceCos({ zenithDeg: 75, azimuthDeg: 0 }, 25, 180);
  assert.ok(behind < 0, `Expected negative cosAoi when sun is behind south-tilted panel, got ${behind}`);
  // Horizontal surface (tilt=0°) ignores surface azimuth: cosAoi = cos(zenith)
  const horiz = computeAngleOfIncidenceCos({ zenithDeg: 30, azimuthDeg: 112 }, 0, 270);
  approx(horiz, Math.cos(30 * (Math.PI / 180)), 1e-5, 'horizontal cosAoi = cos(zenith)');
});

test('transposition satisfies horizontal, vertical, night, missing, negative, and Hay-Davies vs isotropic physics', () => {
  const noonOct = computeSolarPosition(Date.parse('2024-10-15T19:55:00Z'), LAT, LON);
  // 1. Horizontal surface exact identity: ground = 0, diffuse = DHI, beam = DNI * cos(zenith)
  const hSol = transposeToPoa({
    ghiWm2: 675, dniWm2: 871, dhiWm2: 91, solarPos: noonOct, tiltDeg: 0, surfaceAzimuthDeg: 180, albedo: 0.25,
  });
  approx(hSol.poaGroundWm2, 0, 1e-6, 'horizontal ground = 0');
  approx(hSol.poaDiffuseWm2, 91, 1e-3, 'horizontal diffuse = DHI');
  approx(hSol.poaBeamWm2, 871 * Math.cos(noonOct.zenithDeg * Math.PI / 180), 0.2, 'horizontal beam');

  // 2. Vertical south-facing surface (tilt=90°): skyView = 0.5, groundView = 0.5
  const vIso = transposeToPoa({
    ghiWm2: 600, dniWm2: 700, dhiWm2: 100, solarPos: noonOct, tiltDeg: 90, surfaceAzimuthDeg: 180, albedo: 0.2, model: 'isotropic',
  });
  approx(vIso.poaGroundWm2, 600 * 0.2 * 0.5, 0.05, 'vertical ground reflected = 60');
  approx(vIso.poaDiffuseWm2, 100 * 0.5, 0.05, 'vertical isotropic diffuse = 50');

  // 3. South-tilted 25° in October noon: Hay-Davies circumsolar diffuse > isotropic diffuse & total POA >> GHI
  const hd = transposeToPoa({
    ghiWm2: 675, dniWm2: 871, dhiWm2: 91, solarPos: noonOct, tiltDeg: 25, surfaceAzimuthDeg: 180, model: 'hay_davies',
  });
  const iso = transposeToPoa({
    ghiWm2: 675, dniWm2: 871, dhiWm2: 91, solarPos: noonOct, tiltDeg: 25, surfaceAzimuthDeg: 180, model: 'isotropic',
  });
  assert.ok(hd.poaTotalWm2 > 850, `Expected autumn tilted POA >> 675 GHI, got ${hd.poaTotalWm2}`);
  assert.ok(hd.poaDiffuseWm2 > iso.poaDiffuseWm2, 'Hay-Davies circumsolar term should exceed isotropic when facing high-DNI sun');

  // 4. Nighttime returns exact 0
  const nightPos = computeSolarPosition(Date.parse('2024-10-15T06:00:00Z'), LAT, LON);
  const nSol = transposeToPoa({ ghiWm2: 50, dniWm2: 50, dhiWm2: 20, solarPos: nightPos, tiltDeg: 25 });
  assert.equal(nSol.isNight, true);
  assert.equal(nSol.poaTotalWm2, 0);

  // 5. Missing all irradiance returns null (isValid: false), never fakes 0
  const miss = transposeToPoa({ ghiWm2: NaN, dniWm2: undefined, dhiWm2: null, solarPos: noonOct, tiltDeg: 25 });
  assert.equal(miss.isValid, false);
  assert.equal(miss.poaTotalWm2, null);

  // 6. Negative irradiance clamped safely with flags
  const neg = transposeToPoa({ ghiWm2: -5, dniWm2: 100, dhiWm2: -2, solarPos: noonOct, tiltDeg: 25 });
  assert.equal(neg.isValid, true);
  assert.ok(neg.poaTotalWm2 >= 0);
  assert.ok(neg.flags?.includes('negative_ghi_clamped'));

  // 7. Low-sun stability (elevation ~1.5°): finite, non-explosive, triggers lowSunDiffuseOnly
  const lowPos = { elevationDeg: 1.5, zenithDeg: 88.5, azimuthDeg: 110, dayOfYear: 288 };
  const lowSol = transposeToPoa({ ghiWm2: 40, dniWm2: 250, dhiWm2: 30, solarPos: lowPos, tiltDeg: 25, surfaceAzimuthDeg: 180, model: 'hay_davies' });
  assert.equal(lowSol.lowSunDiffuseOnly, true);
  assert.ok(Number.isFinite(lowSol.poaTotalWm2) && lowSol.poaTotalWm2 < 400);
});

test('Faiman cell temperature responds to wind and irradiance and differs cleanly from NOCT', () => {
  const calm = computeFaimanCellTempC({ ambientTempC: 30, poaWm2: 900, windSpeedMs: 0.5 });
  const windy = computeFaimanCellTempC({ ambientTempC: 30, poaWm2: 900, windSpeedMs: 8.0 });
  const noct = computeCellTemperature(30, 900, 45);

  assert.equal(calm.isMeasured, false);
  assert.ok(calm.cellTempC > 30, 'Irradiance must heat cell above ambient');
  assert.ok(windy.cellTempC < calm.cellTempC, 'Higher wind must cool PV module');
  assert.ok(windy.moduleWindSpeedMs < 8.0, '10m wind must be reduced at 2m module height');
  // At 900 W/m2, NOCT(45)=30+25/800*900=58.1°C; wind-cooled Faiman should be within realistic band (~40–66°C)
  assert.ok(Math.abs(calm.cellTempC - noct) < 12, `Expected calm Faiman (${calm.cellTempC}) near NOCT (${noct})`);
});

test('convertNwpToPvAcKw enforces DC rating, AC ceiling, and separates inverter clipping from export curtailment', () => {
  // High irradiance drives pre-clip AC above inverter ceiling (705 kW) and way above export cap (500 kW)
  const out = convertNwpToPvAcKw({
    poaWm2: 1050,
    ambientTempC: 18,
    windSpeedMs: 4,
    dcCapacityKw: 893,
    acCeilingKw: 705,
    maxGridExportKw: 500,
    tempModel: 'faiman',
  });
  assert.equal(out.cellTempIsMeasured, false);
  assert.ok(out.acPreClipKw > 705, `Expected pre-clip AC > 705 kW, got ${out.acPreClipKw}`);
  assert.equal(out.acPowerKw, 705, 'AC output must clip at inverter ceiling');
  approx(out.inverterClippedKw, out.acPreClipKw - 705, 0.01, 'inverter clipping separated cleanly');
  assert.equal(out.exportLimitedKw, 500, 'Export limited strictly at grid cap');
  assert.equal(out.gridCurtailedKw, 205, 'Grid curtailment = 705 - 500 = 205 kW');

  // Night / zero irradiance returns exact 0
  const zero = convertNwpToPvAcKw({ poaWm2: 0, dcCapacityKw: 893, acCeilingKw: 705, maxGridExportKw: 500 });
  assert.equal(zero.acPowerKw, 0);
  assert.equal(zero.inverterClippedKw, 0);
  assert.equal(zero.gridCurtailedKw, 0);
});
