import { synthesizeSiteWeather } from './physics.js';
import { persistForecastRun } from './weatherStore.js';

/**
 * Weather & solar irradiance integration service.
 * Uses Open-Meteo (no API key required) when WEATHER_API_ENABLED=true and network is reachable.
 * Caches responses, persists immutable versioned NWP forecast snapshots separately from telemetry,
 * and cleanly falls back to deterministic site climatology when offline (never stored as NWP).
 */
export function createWeatherService({ config, logger, db = null, fetchImpl = globalThis.fetch }) {
  let cache = {
    key: null,
    expiresAt: 0,
    data: null,
  };

  function buildClimatologyForecast(lat, lon, hours = 48, reason = 'offline_fallback') {
    const nowHour = Math.floor(Date.now() / 3_600_000) * 3_600_000;
    const hourly = [];
    for (let i = 0; i < hours; i += 1) {
      const tsMs = nowHour + i * 3_600_000;
      const w = synthesizeSiteWeather(tsMs, { latitude: lat });
      hourly.push({
        ts: new Date(tsMs).toISOString(),
        irradianceWm2: w.irradianceWm2,
        windSpeedMs: w.windSpeedMs,
        ambientTempC: w.ambientTempC,
        cloudCoverPct: w.cloudCoverPct,
      });
    }
    return {
      source: 'climatology_fallback',
      model: null,
      issuedAt: null,
      isActualNwpForecast: false,
      fallbackReason: reason,
      fetchedAt: new Date().toISOString(),
      location: { latitude: lat, longitude: lon, name: config.site.name },
      current: hourly[0],
      hourly,
    };
  }

  async function getWeather({
    latitude = config.site.latitude,
    longitude = config.site.longitude,
    hours = 48,
    siteId = 'default_site',
  } = {}) {
    const cacheKey = `${latitude.toFixed(3)}:${longitude.toFixed(3)}:${hours}`;
    if (cache.key === cacheKey && cache.data && Date.now() < cache.expiresAt) {
      return { ...cache.data, cached: true };
    }

    if (!config.weatherApiEnabled || typeof fetchImpl !== 'function') {
      const fallback = buildClimatologyForecast(latitude, longitude, hours, 'weather_api_disabled');
      cache = { key: cacheKey, expiresAt: Date.now() + 60_000, data: fallback };
      return { ...fallback, cached: false };
    }

    const url = new URL('https://api.open-meteo.com/v1/forecast');
    url.searchParams.set('latitude', String(latitude));
    url.searchParams.set('longitude', String(longitude));
    url.searchParams.set(
      'hourly',
      'shortwave_radiation,shortwave_radiation_instant,direct_normal_irradiance,diffuse_radiation,temperature_2m,wind_speed_10m,cloud_cover'
    );
    url.searchParams.set('wind_speed_unit', 'ms');
    url.searchParams.set('timezone', 'UTC');
    url.searchParams.set('forecast_days', String(Math.max(1, Math.min(7, Math.ceil(hours / 24)))));

    try {
      const res = await fetchImpl(url.toString(), {
        method: 'GET',
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(5000),
      });
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }
      const json = await res.json();
      const times = json?.hourly?.time;
      if (!Array.isArray(times) || times.length === 0) {
        throw new Error('Unexpected Open-Meteo response schema');
      }

      const fetchedAt = new Date().toISOString();
      const issuedAt = new Date(Math.floor(Date.now() / 3_600_000) * 3_600_000).toISOString();
      const nowMs = Date.now() - 3_600_000;
      const hourly = [];
      const snapshots = [];

      for (let i = 0; i < times.length && hourly.length < hours; i += 1) {
        const rawTs = times[i];
        if (typeof rawTs !== 'string') continue;
        const tsMs = Date.parse(/Z$|[+-]\d{2}:?\d{2}$/i.test(rawTs) ? rawTs : `${rawTs}Z`);
        if (!Number.isFinite(tsMs) || tsMs < nowMs) continue;
        const validIso = new Date(tsMs).toISOString();
        const optNum = (arr) => {
          const v = arr?.[i];
          return v === null || v === undefined || !Number.isFinite(Number(v)) ? null : Number(v);
        };
        const ghi = optNum(json.hourly.shortwave_radiation);
        const ghiInst = optNum(json.hourly.shortwave_radiation_instant);
        const dni = optNum(json.hourly.direct_normal_irradiance);
        const dhi = optNum(json.hourly.diffuse_radiation);
        const tempC = optNum(json.hourly.temperature_2m);
        const windMs = optNum(json.hourly.wind_speed_10m);
        const cloudPct = optNum(json.hourly.cloud_cover);

        if (ghi === null && tempC === null && windMs === null) {
          continue; // Never substitute missing NWP points with constants
        }

        hourly.push({
          ts: validIso,
          irradianceWm2: ghi,
          ghiInstantWm2: ghiInst,
          dniWm2: dni,
          diffuseWm2: dhi,
          windSpeedMs: windMs,
          ambientTempC: tempC,
          cloudCoverPct: cloudPct,
        });

        const leadHours = Math.max(0, (tsMs - Date.parse(issuedAt)) / 3_600_000);
        snapshots.push({
          issuedAt,
          validAt: validIso,
          leadHours,
          irradianceWm2: ghi,
          ghiInstantWm2: ghiInst,
          dniWm2: dni,
          diffuseWm2: dhi,
          windSpeedMs: windMs,
          ambientTempC: tempC,
          cloudCoverPct: cloudPct,
        });
      }

      if (hourly.length === 0) {
        throw new Error('No complete upcoming hourly points returned');
      }

      if (db && snapshots.length > 0) {
        try {
          persistForecastRun(db, {
            siteId,
            latitude,
            longitude,
            source: 'live_weather_open_meteo',
            model: 'open_meteo_best_match',
            provenance: 'Open-Meteo Forecast API (CC BY 4.0 data attribution; non-commercial free API tier)',
            retrievedAt: fetchedAt,
            snapshots,
          });
        } catch (storeErr) {
          logger.warn('weather_snapshot_persist_failed', { err: storeErr.message });
        }
      }

      const live = {
        source: 'live_weather_open_meteo',
        model: 'open_meteo_best_match',
        issuedAt,
        isActualNwpForecast: true,
        fallbackReason: null,
        fetchedAt,
        location: { latitude, longitude, name: config.site.name },
        current: hourly[0],
        hourly,
      };
      cache = { key: cacheKey, expiresAt: Date.now() + config.weatherCacheTtlMs, data: live };
      return { ...live, cached: false };
    } catch (err) {
      logger.warn('weather_api_fallback', { err: err.message, latitude, longitude });
      const fallback = buildClimatologyForecast(latitude, longitude, hours, err.message || 'network_unavailable');
      cache = { key: cacheKey, expiresAt: Date.now() + 120_000, data: fallback };
      return { ...fallback, cached: false };
    }
  }

  return { getWeather };
}
