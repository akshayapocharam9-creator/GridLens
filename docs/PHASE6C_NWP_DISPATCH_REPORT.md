# GridLens Phase 6C Report — Weather-Informed Forecast-to-Dispatch Integration

- **Project identity preserved:** *Integration of AI and IoT for Smart Renewable Energy Management*
- **Revision:** **Phase 6C-r1** (supersedes Track A results in commit `762752d` / `checkpoint-phase6c`, preserved in Git history; baseline `7b4eb0b` / `checkpoint-phase6b-final`).
- **Correction applied in `6C-r1`:** The independent Phase 6C audit caught `66` missing-hour gaps (`110` nighttime `0 kW` + `6` daytime hours missing auxiliary POA irradiance) in `762752d`'s filtered `1,038`-row array, which caused `990` future-issued NWP horizon entries (`issued_at > originMs`, up to `+44h`) and compressed multi-hour gaps into `dtHours = 1`. **`scripts/run_phase6c_dispatch_benchmark.js` now replays on the strictly contiguous `1,154`-hour UTC meter timeline with explicit `targetMs = originMs + k * 3_600_000` indexing and 5 hard runtime causality assertions.**

---

## 1. Timeline Integrity & Hard Causality Audit (`6C-r1`)

| Invariant | `762752d` (Before) | `6C-r1` (Verified Now) |
|---|---:|---:|
| Test window (UTC) | `2024-09-15T05:00Z → 2024-11-02T06:00Z` | `2024-09-15T05:00Z → 2024-11-02T06:00Z` |
| Replay rows / clock hours | `1,038 / 1,154` (`66` gaps) | **`1,154 / 1,154` (`0` gaps)** |
| Duplicate timestamps | `0` | **`0`** |
| Auxiliary POA missing hours preserved | `0` (dropped!) | **`113`** (`1,041` present) |
| Horizon entries checked | — | **`164,520`** |
| `issued_at > originMs` causal violations | `990` | **`0`** |
| Horizon entries outside 24h window | `990` | **`0`** |
| NWP fallbacks to seasonal-naive | — | **`0`** (`gfs`, `icon`, `ecmwf`) |

---

## 2. Track A — Pure Real-Data Solar + Battery Results (`PVDAQ 2107`, `n = 1,154` contiguous hrs)

**Configuration:** `1,000 kWh / 250 kW` BESS, `90% RTE`, `15–95% SoC`, `E_init = E_target = 50%`, `maxGridExport = 500 kW`, `loadKw = 0` everywhere (**zero synthetic load**), degradation `$0.015/kWh`, curtailment penalty `$0.01/kWh`, **illustrative** California duck-curve ToU export tariff (`$0.04/$0.18/$0.08/kWh` PDT — *demonstration assumption, NOT an actual utility PPA*).

- **No-Storage Baseline:** `165,445.60 kWh` exported, **`8,916.80 kWh` curtailed**, **`$8,910.56`** net value.

| Strategy | Oracle? | Net Value (USD) | Gain vs No Storage | Value Captured vs Naive* | Curtail. Avoided (kWh) | Valid |
|---|---|---:|---:|---:|---:|---|
| Rolling MILP + `seasonal_naive_24h` | No | **`$12,934.03`** | `+$4,023.47` | `0.00%` | **`7,138.81`** | `true` |
| Rolling MILP + History-Only Ridge | No | `$12,861.57` | `+$3,951.01` | `-47.59%` | `6,225.32` | `true` |
| Rolling MILP + `gfs_seamless` NWP Ridge | No | `$12,813.78` | `+$3,903.22` | `-78.98%` | `5,706.13` | `true` |
| Rolling MILP + `icon_seamless` NWP Ridge | No | `$12,823.57` | `+$3,913.01` | `-72.55%` | `5,844.37` | `true` |
| Rolling MILP + `ecmwf_ifs025` NWP Ridge | No | `$12,812.95` | `+$3,902.39` | `-79.52%` | `5,720.97` | `true` |
| Rolling MILP + `ecmwf_ifs025` + `100 kWh` reserve | No | `$12,263.35` | `+$3,352.79` | `-440.48%` | `3,968.05` | `true` |
| **Perfect-Foresight Oracle MILP** | **YES** | **`$13,086.29`** | `+$4,175.73` | **`100.00%`** | **`8,916.80`** | `true` |

*\*All 7 strategies ended at exact `50.0%` SoC (`0 kWh` terminal delta) with zero solver failures and zero constraint violations.*

---

## 3. Root-Cause Verification: Midday Clipping Bias (`140` Hours Where `actual > 500 kW`)

The core scientific finding held strictly on the repaired zero-leak `1,154`-hour timeline — and across NWP centers, dispatch revenue tracks **midday clipping-hour bias & recall** directly:

| Forecaster | Contiguous RMSE (kW) | Overall Bias (kW) | Clipping Bias (`>500 kW`) | Clipping Recall (`pred > 500 kW`) | Net Value (USD) |
|---|---:|---:|---:|---:|---:|
| **`seasonal_naive_24h`** | `85.374` | `+1.727` | **`-44.69 kW`** | **`110 / 140` (78.6%)** | **`$12,934.03`** |
| History-Only Ridge | `73.881` | `+5.560` | `-59.44 kW` | `94 / 140` (67.1%) | `$12,861.57` |
| `icon_seamless` NWP Ridge | `63.384` | `-8.897` | `-73.81 kW` | `75 / 140` (53.6%) | `$12,823.57` |
| `gfs_seamless` NWP Ridge | `65.760` | `-9.378` | `-81.05 kW` | `64 / 140` (45.7%) | `$12,813.78` |
| **`ecmwf_ifs025` NWP Ridge** | **`62.556`** | `-8.310` | `-77.17 kW` | `66 / 140` (47.1%) | `$12,812.95` |

Horizontal NWP GHI underpredicts PVDAQ `2107`'s tilted POA irradiance during autumn low-elevation sun, reducing `>500 kW` clipping recall from `78.6%` to `45.7–53.6%` and lowering curtailment avoided (`-1,294` to `-1,433 kWh`). A static `100 kWh` reserve forfeited `$549.60` of evening peak-arbitrage headroom.

---

## 4. Track B — Site-Scoped Causal `weather_forecasts` API & UI (Unchanged from `762752d`)

Track B passed all adversarial causality and case-sensitive site-isolation checks during the independent Phase 6C audit (`POST /api/storage/optimize` strictly scopes by `siteId`, rejects future-issued runs with exact `47/47` match on 1h-lead test, and surfaces actual `forecastBasis` and `weatherContext` in `frontend/src/views/storage.js`). Track B code was not modified in `6C-r1`.

---

## 5. Verification Executed (`6C-r1`)

- **Hard causal runtime assertions:** `164,520` checked horizon entries, **`0` violations**, **`0` out-of-horizon targets**, **`0` duplicates**, **`0` NWP fallbacks**.
- **Phase 5, 6A, and 6B integrity:** `benchmark_results.json`, `nwp_benchmark_results.json`, `phase6b_dispatch_results.json`, `nwpBenchmark.js`, `lpOptimizer.js`, and `archive/original-sip-frontend/` untouched vs. `762752d`.
- **Full Node test suite:** verified below (`45 / 45`).
- **Files modified in `6C-r1`:**
  - `scripts/run_phase6c_dispatch_benchmark.js`
  - `data/benchmarks/phase6c_nwp_dispatch_results.json`
  - `tests/phase6c_nwp_dispatch.test.js`
  - `docs/PHASE6C_NWP_DISPATCH_REPORT.md`
