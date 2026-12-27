import { synthesizeSiteWeather } from './physics.js';

/**
 * Weather & solar irradiance integration service.
 * Uses Open-Meteo (no API key required) when WEATHER_API_ENABLED=true and network is reachable.
 * Caches responses and cleanly falls back to deterministic site climatology when offline.
 */
export function createWeatherService({ config, logger, fetchImpl = globalThis.fetch }) {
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
      fallbackReason: reason,
      fetchedAt: new Date().toISOString(),
      location: { latitude: lat, longitude: lon, name: config.site.name },
      current: hourly[0],
      hourly,
    };
  }

  async function getWeather({ latitude = config.site.latitude, longitude = config.site.longitude, hours = 48 } = {}) {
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
    url.searchParams.set('hourly', 'shortwave_radiation,temperature_2m,wind_speed_10m,cloud_cover');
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

      const nowMs = Date.now() - 3_600_000;
      const hourly = [];
      for (let i = 0; i < times.length && hourly.length < hours; i += 1) {
        const tsMs = Date.parse(`${times[i]}Z`);
        if (!Number.isFinite(tsMs) || tsMs < nowMs) continue;
        hourly.push({
          ts: new Date(tsMs).toISOString(),
          irradianceWm2: Number(json.hourly.shortwave_radiation?.[i] ?? 0),
          windSpeedMs: Number(json.hourly.wind_speed_10m?.[i] ?? 0),
          ambientTempC: Number(json.hourly.temperature_2m?.[i] ?? 25),
          cloudCoverPct: Number(json.hourly.cloud_cover?.[i] ?? 0),
        });
      }

      if (hourly.length === 0) {
        throw new Error('No upcoming hourly points returned');
      }

      const live = {
        source: 'live_weather_open_meteo',
        fallbackReason: null,
        fetchedAt: new Date().toISOString(),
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
