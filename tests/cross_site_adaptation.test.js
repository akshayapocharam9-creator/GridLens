import test from 'node:test';
import assert from 'node:assert/strict';
import { fitRidgeRegression } from '../backend/src/services/forecasting.js';
import {
  diagnoseTransferAsymmetry,
  fitAffineCalibration,
  fitOffsetCalibration,
  fitPriorAnchoredRidge,
} from '../backend/src/services/crossSiteAdaptation.js';

function makeData(n, w0, w1, bias, xShift = 0, seed = 1) {
  let s = seed >>> 0;
  const rnd = () => { s = (s * 1664525 + 1013904223) >>> 0; return (s / 4294967296) - 0.5; };
  const X = [], y = [];
  for (let i = 0; i < n; i += 1) {
    const x0 = 0.5 + xShift + rnd();
    const x1 = 0.5 + rnd();
    X.push([x0, x1]);
    y.push(bias + w0 * x0 + w1 * x1 + rnd() * 0.02);
  }
  return { X, y };
}

test('prior-anchored Ridge interpolates cleanly between zero-shot and target fit', () => {
  const src = makeData(200, 0.8, 0.2, 0.0, 0.0, 1);
  const tgtTr = makeData(120, 0.5, 0.4, 0.15, 0.1, 2);
  const tgtTe = makeData(100, 0.5, 0.4, 0.15, 0.1, 3);
  const srcM = fitRidgeRegression(src.X, src.y, 0.5);

  const mse = (fn) => tgtTe.y.reduce((s, y, i) => s + (fn(tgtTe.X[i]) - y) ** 2, 0) / tgtTe.y.length;
  const mseZero = mse((x) => srcM.predict(x));

  const hugeAlpha = fitPriorAnchoredRidge(tgtTr.X, tgtTr.y, srcM, { lambda: 1e9, adaptIntercept: false });
  assert.ok(Math.abs(mse((x) => hugeAlpha.predict(x)) - mseZero) < 1e-6);

  const adapted = fitPriorAnchoredRidge(tgtTr.X, tgtTr.y, srcM, { lambda: 1.0 });
  const mseAdapt = mse((x) => adapted.predict(x));
  assert.ok(mseAdapt < mseZero * 0.05, `Expected huge MSE drop: zero=${mseZero}, adapt=${mseAdapt}`);

  // Calibration-only methods
  const srcPredTr = tgtTr.X.map((x) => srcM.predict(x));
  const offCal = fitOffsetCalibration(srcPredTr, tgtTr.y);
  const affCal = fitAffineCalibration(srcPredTr, tgtTr.y, { lambdaSlope: 0.5 });
  assert.ok(mse((x) => offCal.predict(srcM.predict(x))) < mseZero);
  assert.ok(mse((x) => affCal.predict(srcM.predict(x))) < mse((x) => offCal.predict(srcM.predict(x))));
});

test('diagnoseTransferAsymmetry satisfies exact algebraic shift identity', () => {
  const src = makeData(200, 0.9, -0.3, 0.1, 0.0, 11);
  const tgtTr = makeData(100, 0.7, -0.1, 0.05, 0.4, 12);
  const tgtTe = makeData(100, 0.7, -0.1, 0.05, 0.4, 13);
  const srcM = fitRidgeRegression(src.X, src.y, 1.0);
  const tgtM = fitRidgeRegression(tgtTr.X, tgtTr.y, 1.0);

  const diag = diagnoseTransferAsymmetry({
    sourceName: 'src',
    targetName: 'tgt',
    sourceTrainX: src.X,
    targetTrainX: tgtTr.X,
    targetTestX: tgtTe.X,
    sourceTrainY: src.y,
    targetTestY: tgtTe.y,
    featureNames: ['ghi', 'temp'],
    sourceModel: srcM,
    targetModel: tgtM,
  });
  assert.ok(diag.identityResidual < 1e-4, `Algebraic identity violated: ${diag.identityResidual}`);
  assert.equal(diag.topDrivers[0].name, 'ghi');
});
