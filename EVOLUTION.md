# Original SIP Project vs. GridLens Evolution

This document maintains strict academic and engineering transparency by separating what existed in the original university SIP submission from the engineering enhancements introduced in **GridLens**.

**Original SIP Topic:** *"Integration of AI and IoT for Smart Renewable Energy Management"*

---

## Preserved Original Snapshot

A byte-for-byte untouched archive of the available original SIP frontend files lives in:
- `archive/original-sip-frontend/index.html` (5,135 bytes)
- `archive/original-sip-frontend/style.css` (9,860 bytes)
- `archive/original-sip-frontend/app.js` (6,103 bytes)

The source folder `OneDrive\Desktop\energy.project` was **never modified or deleted**.

*(Note: A separate `backend/` folder was not present inside `OneDrive\Desktop\energy.project` at audit time; GridLens's `POST /ai` shim preserves the original frontend's `{ message } -> { reply }` contract.)*

---

## Side-by-Side Comparison

| Capability | Original SIP Submission (Verified) | GridLens Evolution (Newly Engineered) |
|---|---|---|
| **Domain Identity** | SmartEnergy AI Command Center (single simulated node: battery, power, efficiency, load, AI chat) | Preserved core identity: **AI + IoT Renewable Energy Management** expanded to Solar PV, Wind, Battery BMS, Load Feeder, Fault Detection, Forecasting & Optimization |
| **Telemetry Source** | Browser-side `Math.random()` loop with random "voltage drop for drama" (`app.js:90-98`) | Physics-driven continuous Solar/Wind/Battery/Load simulation persisted in SQLite + real CSV/JSON IoT ingestion endpoint |
| **Data Storage** | None (ephemeral 20-point in-memory array) | Normalized relational SQLite schema (`assets`, `telemetry`, `faults`, `ingestion_runs`, `settings`, `assistant_messages`) with WAL mode & foreign keys |
| **Data Validation** | None | Physical bounds checks, stuck-sensor detection, timestamp deduplication, gap auditing, and flagged imputation |
| **AI Forecasting** | Not present | Strict chronological train/test evaluation comparing Standardized Ridge Regression (weather + cyclical time + lags) vs. 3 baselines with MAE, RMSE, nMAE%, safe MAPE%, R², Skill Score & 90% intervals |
| **Battery Management** | Random `%` + hardcoded `< 15%` banner | Energy-conserving BMS simulation (SoC floor/ceiling, C-rate, round-trip efficiency, self-discharge), ToU/Flat dispatch optimizer, demand-charge-capped pre-charging, payback & EFC estimate |
| **Fault Detection** | Single hardcoded `BATTERY < 15%` banner | Weather-adjusted PV/wind underperformance, storm cut-out, BMS cell temp/SoC, feeder overload, stuck/out-of-range sensors, 6h cooldown & operator lifecycle (`open → acknowledged → resolved`) |
| **AI Assistant** | Hardcoded `fetch('http://localhost:5000/ai')` with unescaped `innerHTML` | Context-grounded assistant reading live SQLite metrics/faults/forecasts/storage; OpenAI adapter + deterministic offline rule-based fallback; legacy `POST /ai` shim kept |
| **Security** | Stored/Reflected XSS in `appendMessage()`, unpinned CDN Chart.js | `textContent` / `escapeHtml()`, CSP & security headers, path traversal guard, parameterized SQL, rate limiter, CSV formula-injection neutralization |
| **UI & Accessibility** | Cyberpunk neon theme, 1.5s fake loader, dead nav links, hidden mobile menu, missing ARIA | Clean industrial light/dark operator workspace, 7 working views, mobile drawer, zero-CDN accessible SVG charts with hover tooltips, `role="alert"`, `role="progressbar"`, `:focus-visible`, `prefers-reduced-motion` |
| **Testing** | None | 18 automated tests (`node:test`) covering physics, ingestion, forecasting leakage, faults, optimizer peak-shaving, XSS/CSV security, and full HTTP API integration |
