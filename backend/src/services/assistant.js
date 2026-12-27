import { computeFleetOverview } from './analytics.js';
import { listFaults } from './faults.js';
import { runForecastEvaluation } from './forecasting.js';
import { runStorageSimulation } from './storageOptimizer.js';

/**
 * Deterministic, context-grounded diagnostic response engine (used when OPENAI_API_KEY
 * is absent or the upstream LLM API fails/times out). Always truthful and traceable.
 */
function generateRuleBasedReply(message, ctx) {
  const q = message.toLowerCase();
  const { overview, faults, solarForecast, sim } = ctx;
  const k = overview.kpis;
  const c = overview.current;

  if (/(fault|alert|error|problem|issue|warn|anomal|soiling|health|status)/.test(q)) {
    const open = faults.filter((f) => f.status === 'open');
    if (open.length === 0) {
      return `All assets are currently healthy with 0 open faults. Data completeness over the last ${overview.window.hours}h is ${overview.dataQuality.completenessPct}%.`;
    }
    const top = open.slice(0, 4).map(
      (f) => `• [${f.severity.toUpperCase()}] ${f.title} (${f.ts.slice(0, 16).replace('T', ' ')} UTC) — ${f.recommended_action}`
    );
    return `There are ${overview.faults.open} open fault(s) (${overview.faults.openCritical} critical, ${overview.faults.openWarning} warning).\n\nTop diagnostic items:\n${top.join('\n')}`;
  }

  if (/(battery|soc|storage|charge|discharge|bess|peak|shav|payback)/.test(q)) {
    const bText = `Current BESS SoC is ${c.batterySocPct ?? 'N/A'}% (cell temp ${c.batteryTempC ?? 'N/A'} °C, instantaneous power ${c.batteryKw} kW where + charges and − discharges).`;
    if (sim && !sim.error) {
      return `${bText}\n\n7-day Optimization (${sim.config.batteryCapacityKwh} kWh / ${sim.config.maxPowerKw} kW, ${sim.config.tariffMode.toUpperCase()} tariff):\n• Peak grid demand reduced: ${sim.impact.peakReductionKw} kW (${sim.baseline.peakGridKw} → ${sim.optimized.peakGridKw} kW)\n• Curtailment avoided: ${sim.impact.curtailmentAvoidedKwh} kWh\n• Estimated cost saved (window): ${sim.config.currencySymbol}${sim.impact.costSavedWindow.toLocaleString()}\n• Annualized savings: ${sim.config.currencySymbol}${sim.impact.annualizedCostSavings.toLocaleString()} (simple payback: ${sim.impact.simplePaybackYears ?? 'N/A'} yrs)\n• Equivalent full cycles: ${sim.optimized.equivalentFullCycles}`;
    }
    return bText;
  }

  if (/(forecast|predict|model|rmse|mae|accuracy|ml|ridge|baseline|solar forecast)/.test(q)) {
    if (solarForecast) {
      const bm = solarForecast.bestModel;
      const lines = solarForecast.leaderboard.map(
        (m) => `• ${m.name}: RMSE ${m.rmse} kW, MAE ${m.mae} kW, nMAE ${m.nmaePct}%, R² ${m.r2}${m.skillScore !== null ? `, Skill ${m.skillScore}` : ''}`
      );
      return `Forecast evaluation for ${solarForecast.assetId} (${solarForecast.split.trainSamples} train / ${solarForecast.split.testSamples} held-out test hours, chronological split):\n${lines.join('\n')}\n\nBest model: ${bm.name}. Note: open the Forecasting tab to compare Wind and Load assets as well.`;
    }
    return 'Forecast metrics are available under the Forecasting tab with strict chronological train/test splits comparing Ridge Regression against Persistence, Seasonal Naive (24h), and Moving Average baselines.';
  }

  if (/(solar|pv|irradiance|wind|turbine|generation|output|renewable)/.test(q)) {
    const pvAssets = overview.assets.filter((a) => a.type === 'solar');
    const wtAssets = overview.assets.filter((a) => a.type === 'wind');
    const pvDetails = pvAssets.map((a) => `• ${a.id}: ${a.window.totalKwh} kWh, PR ${a.window.performanceRatioPct ?? 'N/A'}%, CF ${a.window.capacityFactorPct ?? 'N/A'}%, status: ${a.status}`).join('\n');
    const wtDetails = wtAssets.map((a) => `• ${a.id}: ${a.window.totalKwh} kWh, PR ${a.window.performanceRatioPct ?? 'N/A'}%, CF ${a.window.capacityFactorPct ?? 'N/A'}%, status: ${a.status}`).join('\n');
    return `Over the last ${overview.window.hours}h, renewable generation totaled ${k.totalGenerationKwh} kWh (Solar: ${k.totalSolarKwh} kWh, Wind: ${k.totalWindKwh} kWh), covering ${k.renewableSharePct}% of ${k.totalLoadKwh} kWh demand.\n\nSolar:\n${pvDetails}\n\nWind:\n${wtDetails}`;
  }

  if (/(co2|carbon|emission|cost|saving|tariff|efficiency|summary|overview|report)/.test(q)) {
    return `Executive Microgrid Summary (${overview.window.hours}h window, provenance: ${overview.dataProvenance.join(', ')}):\n• Total Renewable Generation: ${k.totalGenerationKwh} kWh (Solar ${k.totalSolarKwh}, Wind ${k.totalWindKwh})\n• Total Site Load: ${k.totalLoadKwh} kWh (Peak ${k.peakLoadKw} kW, Load Factor ${k.loadFactorPct}%)\n• Grid Import: ${k.gridImportKwh} kWh | Surplus/Export: ${k.gridExportOrCurtailmentKwh} kWh\n• Renewable Penetration: ${k.renewableSharePct}%\n• CO₂ Avoided: ${k.co2AvoidedKg} kg (factor: ${k.emissionFactorKgPerKwh} kg CO₂/kWh)\n• Open Faults: ${overview.faults.open} (${overview.faults.openCritical} critical, ${overview.faults.openWarning} warning)\n• Data Completeness: ${overview.dataQuality.completenessPct}%`;
  }

  return `I'm grounded in GridLens's live SQLite telemetry for ${overview.site.name} (${overview.window.hours}h window). Current state: Solar ${c.solarKw} kW, Wind ${c.windKw} kW, Load ${c.loadKw} kW, Battery SoC ${c.batterySocPct ?? 'N/A'}%, ${overview.faults.open} open fault(s), ${k.renewableSharePct}% renewable share.\n\nTry asking about:\n• "Active faults and recommended actions"\n• "Battery optimization and peak shaving savings"\n• "Forecast model accuracy vs baselines"\n• "Solar vs wind performance ratio"\n• "CO₂ avoided and efficiency summary"`;
}

export function createAssistantService({ config, logger, fetchImpl = globalThis.fetch }) {
  async function ask({ db, message, userId = null }) {
    const overview = computeFleetOverview(db, { windowHours: 168 });
    const faults = listFaults(db, { status: 'open', limit: 10 });
    let solarForecast = null;
    try {
      solarForecast = runForecastEvaluation(db, { assetId: 'PV-NORTH-01' });
    } catch {
      solarForecast = null;
    }
    const sim = runStorageSimulation(db, { windowHours: 168, tariffMode: 'tou' });

    const contextSummary = `site=${overview.site.name}; solar=${overview.current.solarKw}kW; wind=${overview.current.windKw}kW; load=${overview.current.loadKw}kW; soc=${overview.current.batterySocPct}%; open_faults=${overview.faults.open}; ren_share=${overview.kpis.renewableSharePct}%`;
    const now = new Date().toISOString();

    db.prepare(`
      INSERT INTO assistant_messages (role, content, mode, context_summary, user_id, created_at)
      VALUES ('user', ?, NULL, ?, ?, ?)
    `).run(message, contextSummary, userId, now);

    let reply;
    let mode = 'rule_based_offline';
    let providerNote = 'Deterministic analytical engine (set OPENAI_API_KEY in .env to enable LLM synthesis)';

    if (config.openaiApiKey && typeof fetchImpl === 'function') {
      const systemPrompt = [
        'You are GridLens Operator Assistant for renewable microgrid engineers.',
        'Answer strictly using the grounded telemetry context below. Never invent numbers.',
        'Flag clearly that current seeded telemetry is physics-simulated unless marked live_iot/user_upload.',
        `Context:\n${JSON.stringify({
          site: overview.site.name,
          provenance: overview.dataProvenance,
          windowHours: overview.window.hours,
          current: overview.current,
          kpis: overview.kpis,
          dataQuality: overview.dataQuality,
          assets: overview.assets.map((a) => ({
            id: a.id, type: a.type, status: a.status, prPct: a.window.performanceRatioPct, cfPct: a.window.capacityFactorPct, openFaults: a.openFaults,
          })),
          openFaults: faults.slice(0, 5).map((f) => ({ id: f.id, asset: f.asset_id, severity: f.severity, title: f.title, action: f.recommended_action })),
          solarForecastLeaderboard: solarForecast?.leaderboard?.slice(0, 3),
          storageImpact: sim?.impact,
        })}`,
      ].join('\n');

      try {
        const res = await fetchImpl('https://api.openai.com/v1/chat/completions', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${config.openaiApiKey}`,
          },
          body: JSON.stringify({
            model: config.openaiModel,
            temperature: 0.2,
            max_tokens: 450,
            messages: [
              { role: 'system', content: systemPrompt },
              { role: 'user', content: message },
            ],
          }),
          signal: AbortSignal.timeout(10000),
        });
        if (!res.ok) {
          throw new Error(`OpenAI HTTP ${res.status}`);
        }
        const json = await res.json();
        const content = json?.choices?.[0]?.message?.content?.trim();
        if (!content) throw new Error('Empty OpenAI response');
        reply = content;
        mode = 'llm_openai';
        providerNote = `OpenAI ${config.openaiModel} grounded in live SQLite telemetry`;
      } catch (err) {
        logger.warn('assistant_openai_fallback', { err: err.message });
        reply = generateRuleBasedReply(message, { overview, faults, solarForecast, sim });
        mode = 'rule_based_fallback';
        providerNote = `LLM unavailable (${err.message}); answered via deterministic rule-based engine`;
      }
    } else {
      reply = generateRuleBasedReply(message, { overview, faults, solarForecast, sim });
    }

    db.prepare(`
      INSERT INTO assistant_messages (role, content, mode, context_summary, user_id, created_at)
      VALUES ('assistant', ?, ?, ?, ?, ?)
    `).run(reply, mode, contextSummary, userId, new Date().toISOString());

    return { reply, mode, providerNote, contextSummary };
  }

  function history(db, limit = 40, userId = null) {
    if (userId) {
      return db.prepare(`
        SELECT id, role, content, mode, created_at FROM (
          SELECT * FROM assistant_messages WHERE user_id = ? ORDER BY id DESC LIMIT ?
        ) sub ORDER BY id ASC
      `).all(userId, limit);
    }
    return db.prepare(`
      SELECT id, role, content, mode, created_at FROM (
        SELECT * FROM assistant_messages WHERE user_id IS NULL ORDER BY id DESC LIMIT ?
      ) sub ORDER BY id ASC
    `).all(limit);
  }

  return { ask, history };
}
