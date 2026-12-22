// Psarema shared forecast: one small file for all phones, so no phone uses up Open-Meteo's free limit. Run about every 3 hours in the psarema-data repo (ocean.yml).
//   node sea.mjs [outDir]        -> outDir/sea.bin (layout: pack-sea.mjs): 3 days back and 7.5 ahead by the hour, on the apps' 0.15 degree grid
//   node sea.mjs --compare       -> how far the sources are apart, nothing written
//   SEA_SKIP=open-meteo,s3       -> leave sources out (names as in WAYS)
// Every group of fields comes whole from ONE source: the first in its list that has it complete. Nothing complete = this program fails and writes nothing, so the last good file stays.
// Credits: Open-Meteo.com (CC BY 4.0; ICON of Deutscher Wetterdienst, IFS of ECMWF, waves and currents of Météo-France); E.U. Copernicus Marine Service Information.
import { mkdirSync, writeFileSync, renameSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { stores, first, blosc, DTYPE } from './arco.mjs';
import { encode, decode, GRID } from './pack-sea.mjs';
export const BACK = 72, AHEAD = 180, LEAST = 120, HOUR = 36e5; // LEAST: hours ahead below which nothing is published
const INLAND = new Set([85, 86, 87, 88, 107, 108, 109, 110, 127, 128, 129, 130, 131, 132, 147, 148, 149, 150, 151, 152, 153, 154, 174, 175]); // grid points with no water beside them: Core.points() (next/src/engine/core.ts) leaves out the same
export const POINTS = [...Array(GRID.nx * GRID.ny).keys()].filter(n => !INLAND.has(n));
const LAT = POINTS.map(n => GRID.lat0 + (n / GRID.nx | 0) * GRID.step), LON = POINTS.map(n => GRID.lon0 + n % GRID.nx * GRID.step), R = Math.PI / 180;
const sleep = ms => new Promise(f => setTimeout(f, ms)), turn = d => (d % 360 + 360) % 360, table = hours => new Float32Array(POINTS.length * hours).fill(NaN);
const mean = (x, y) => x == null || x !== x ? y : y == null || y !== y ? x : (x + y) / 2, meanDir = (x, y) => x == null || x !== x ? y : y == null || y !== y ? x : turn(Math.atan2(Math.sin(x * R) + Math.sin(y * R), Math.cos(x * R) + Math.cos(y * R)) / R); // two models: as blendModels() in js/sources.js
// Currents and sea level come as hourly means stamped with the hour's START (Copernicus and Météo-France alike; five Cyprus tide gauges agree: r .95 as they are, .99 half an hour later).
const onHour = (a, hours) => { const o = table(hours); for (let p = 0; p < POINTS.length; p++) for (let h = 0; h < hours; h++) o[p * hours + h] = (a[p * (hours + 1) + h] + a[p * (hours + 1) + h + 1]) / 2; return o; }; // a starts an hour earlier: the value on the hour is the mean of the two around it
const flow = (u, v) => ({ cur: u.map((x, i) => Math.hypot(x, v[i]) * 3.6), curDir: u.map((x, i) => turn(Math.atan2(x, v[i]) / R)) }); // m/s toward east, north
const km = (a, b, c, d) => Math.hypot((a - c) * 111.2, (b - d) * 111.2 * Math.cos(a * R));

/* ---------- Way 1: Open-Meteo's service ---------- */
const MODELS = ['best_match', 'ecmwf_ifs'], SEA = { wave: 'wave_height', period: 'wave_period', waveDir: 'wave_direction', swell: 'swell_wave_height', swellDir: 'swell_wave_direction', swellPer: 'swell_wave_peak_period', windPer: 'wind_wave_peak_period', sst: 'sea_surface_temperature', cur: 'ocean_current_velocity', curDir: 'ocean_current_direction', level: 'sea_level_height_msl' };
const AIR = { wind: 'wind_speed_10m', windDir: 'wind_direction_10m', gust: 'wind_gusts_10m', press: 'pressure_msl', cloud: 'cloud_cover' };
async function ask(url) { // patience for a busy minute or a hiccup; a used-up hour or day is not waited for: the other way takes over
  for (let k = 0; ; k++) {
    let wait = 15e3, why; try { const r = await fetch(url, { signal: AbortSignal.timeout(45e3) }); if (r.ok) return [].concat(await r.json()); why = `${r.status} ${(await r.text()).slice(0, 150)}`; if (r.status === 429) wait = /minute/i.test(why) ? 65e3 : 0; else if (r.status < 500) wait = 0; } catch (e) { why = e.message; }
    if (!wait || k === 2) throw new Error(`${new URL(url).host}: ${why}`); await sleep(wait);
  }
}
/** a: one service's answer -> table(point, hour) of f(hourly, index) */
function column(a, t0, hours, f) {
  if (a.length !== POINTS.length) throw new Error(`Open-Meteo: ${a.length} points`); const o = table(hours);
  a.forEach(({ hourly: H }, p) => { const i0 = (t0 - Date.parse(H.time[0] + 'Z')) / HOUR; for (const i of [0, H.time.length - 1]) if (Date.parse(H.time[i] + 'Z') !== t0 + (i - i0) * HOUR) throw new Error('Open-Meteo: other hours than asked for'); for (let h = 0; h < hours; h++) o[p * hours + h] = f(H, h + i0) ?? NaN; }); return o;
}
export const seaOf = (a, t0, hours, keys = Object.keys(SEA)) => Object.fromEntries(keys.map(k => [k, column(a, t0, hours, (H, i) => H[SEA[k]]?.[i])]));
export const airOf = (a, t0, hours) => Object.fromEntries(Object.entries(AIR).map(([k, v]) => [k, column(a, t0, hours, (H, i) => { const [x, y] = MODELS.map(m => H[`${v}_${m}`]?.[i]); return k === 'cloud' ? x ?? y : (k === 'windDir' ? meanDir : mean)(x, y); })]));
const query = `latitude=${LAT.map(x => x.toFixed(2))}&longitude=${LON.map(x => x.toFixed(2))}&past_hours=${BACK + 1}&forecast_hours=${AHEAD}&timezone=GMT`;
export function marine(a, t0, hours) {
  const { cur, curDir, level } = seaOf(a, t0 - HOUR, hours + 1, ['cur', 'curDir', 'level']), part = f => onHour(cur.map((v, i) => v / 3.6 * f(curDir[i] * R)), hours);
  return { ...seaOf(a, t0, hours, Object.keys(SEA).filter(k => !['cur', 'curDir', 'level'].includes(k))), ...flow(part(Math.sin), part(Math.cos)), level: onHour(level, hours) };
}
const om = { sea: async (t0, hours) => marine(await ask(`https://marine-api.open-meteo.com/v1/marine?${query}&hourly=${Object.values(SEA)}`), t0, hours), air: async (t0, hours) => airOf(await ask(`https://api.open-meteo.com/v1/forecast?${query}&hourly=${Object.values(AIR)}&cell_selection=sea&models=${MODELS}`), t0, hours) };

/* ---------- Way 3, sea only: the Copernicus Mediterranean models (4 km), read as time series ---------- */
async function get(url, tries = 4) {
  for (let k = 1; ; k++) { try { const r = await fetch(url, { signal: AbortSignal.timeout(90e3) }); if (r.ok) return await r.arrayBuffer(); throw Object.assign(new Error(`${r.status} ${url.split('/').slice(-3).join('/')}`), { gone: r.status === 403 || r.status === 404 }); } catch (e) { if (e.gone || k === tries) throw e; await sleep(3e3 * k); } }
}
async function pool(jobs, n = 8) { const it = jobs[Symbol.iterator](); await Promise.all(Array.from({ length: n }, async () => { for (const j of it) await j(); })); }
async function series(url, vars, t0, hours) { // -> { var: table }, NaN on land and after the model's end
  const meta = JSON.parse(new TextDecoder().decode(await get(`${url}/.zmetadata`))).metadata, dec = (v, b) => new DTYPE[meta[v + '/.zarray'].dtype](blosc(b).buffer);
  const axis = async v => { const a = meta[v + '/.zarray'], out = []; for (let c = 0; c * a.chunks[0] < a.shape[0]; c++) out.push(...Array.from(dec(v, await get(`${url}/${v}/${c}`)), Number)); return out.slice(0, a.shape[0]); };
  const lat = await axis('latitude'), lon = await axis('longitude'), time = await axis('time'), [, unit, since] = meta['time/.zattrs'].units.match(/^(\w+) since (.*)$/), epoch = Date.parse(since.trim().slice(0, 19).replace(' ', 'T').replace(/^(\d{4}-\d\d-\d\d)$/, '$1T00:00:00') + 'Z'), ms = { seconds: 1e3, minutes: 6e4, hours: HOUR, days: 24 * HOUR }[unit];
  const i0 = time.findIndex(t => epoch + t * ms === t0), end = Math.min(hours, time.length - i0); if (i0 < 0 || epoch + time[i0 + end - 1] * ms !== t0 + (end - 1) * HOUR) throw new Error(`${url.split('/').at(-2)}: does not have the hours`);
  const [ct, cy, cx] = meta[vars[0] + '/.zarray'].chunks, raw = {}, near = POINTS.map((_, p) => { const c = []; for (let y = 0; y < lat.length; y++) if (Math.abs(lat[y] - LAT[p]) < .11) for (let x = 0; x < lon.length; x++) if (Math.abs(lon[x] - LON[p]) < .13) c.push([km(LAT[p], LON[p], lat[y], lon[x]), y, x]); return c.filter(c => c[0] < 11).sort((a, b) => a[0] - b[0]); });
  const keys = new Set(); for (const c of near) for (const [, y, x] of c) for (let t = Math.floor(i0 / ct); t <= Math.floor((i0 + end - 1) / ct); t++) keys.add(`${t}.${Math.floor(y / cy)}.${Math.floor(x / cx)}`);
  await pool(vars.flatMap(v => [...keys].map(k => async () => { raw[v + k] = await get(`${url}/${v}/${k}`).then(b => dec(v, b), e => { if (e.gone) return null; throw e; }); }))); // a chunk that was never written = land only
  const at = (v, y, x, i) => { const b = raw[`${v}${Math.floor(i / ct)}.${Math.floor(y / cy)}.${Math.floor(x / cx)}`], A = meta[v + '/.zarray'], q = meta[v + '/.zattrs']; if (!b) return NaN; const r = b[((i % ct) * cy + y % cy) * cx + x % cx]; return r === (A.fill_value == null ? null : Math.fround(A.fill_value)) || !(Math.abs(r) < 1e19) ? NaN : r * (q.scale_factor ?? 1) + (q.add_offset ?? 0); };
  const cell = near.map(c => c.find(([, y, x]) => !Number.isNaN(at(vars[0], y, x, i0)))); // the nearest cell with water within 11 km
  return Object.fromEntries(vars.map(v => { const o = table(hours); cell.forEach((c, p) => { if (c) for (let h = 0; h < end; h++) o[p * hours + h] = at(v, c[1], c[2], i0 + h); }); return [v, o]; }));
}
const PEAK = 1.2; // peak period / mean period (m0/m1) of a JONSWAP sea: ways 2 and 3 give the parts' mean periods, the apps use peak periods
const PHY = 'MEDSEA_ANALYSISFORECAST_PHY_006_013', WAV = 'MEDSEA_ANALYSISFORECAST_WAV_006_017';
const phy = async (re, known, vars, t0, hours) => {
  const s = await first(await stores(PHY, new RegExp(`^cmems_mod_med_phy-${re}_anfc_4\\.2km-2D_PT1H-m_\\d{6}$`), 'geoChunked', `mdl-arco-geo-033/arco/${PHY}/cmems_mod_med_phy-${known}_anfc_4.2km-2D_PT1H-m_202611/geoChunked.zarr`), u => series(u, vars, t0 - HOUR, hours + 1));
  return vars.map(v => onHour(s[v], hours));
};
const cop = {
  waves: async (t0, hours, memo) => {
    const w = await (memo.wav ??= (async () => first(await stores(WAV, /^cmems_mod_med_wav_anfc_4\.2km_PT1H-i_\d{6}$/, 'geoChunked', `mdl-arco-geo-034/arco/${WAV}/cmems_mod_med_wav_anfc_4.2km_PT1H-i_202311/geoChunked.zarr`), u => series(u, ['VHM0', 'VTM10', 'VMDR', 'VHM0_SW1', 'VMDR_SW1', 'VTM01_SW1', 'VTM01_WW'], t0, hours)))());
    const or = (a, b, k = 1) => a.map((v, i) => v === v ? v * k : b[i]), none = w.VHM0.map(v => v * 0); // no swell (or no wind sea) in the model at that hour: height 0, period and direction those of the whole sea
    return { wave: w.VHM0, period: w.VTM10, waveDir: w.VMDR, swell: or(w.VHM0_SW1, none), swellDir: or(w.VMDR_SW1, w.VMDR), peaks: { swellPer: or(w.VTM01_SW1, w.VTM10, PEAK), windPer: or(w.VTM01_WW, w.VTM10, PEAK) } };
  },
  peaks: async (t0, hours, memo) => (await cop.waves(t0, hours, memo)).peaks,
  sst: async (t0, hours) => { const [sst] = await phy('temp?', 'temp', ['thetao'], t0, hours); return { sst }; },
  current: async (t0, hours) => { const [u, v] = await phy('cur', 'cur', ['uo', 'vo'], t0, hours); return flow(u, v); },
  level: async (t0, hours) => { const [level] = await phy('ssh', 'ssh', ['zos'], t0, hours); return { level }; },
};

/* ---------- Way 2: the same models from Open-Meteo's open data on Amazon S3 (AWS Open Data): no account, no daily limit ---------- */
const S3 = 'https://openmeteo.s3.amazonaws.com/data/';
let om3; const omFiles = () => om3 ??= (async () => {
  const { OmHttpBackend, LruBlockCache, OmDataType } = await import('@openmeteo/file-reader'), cache = new LruBlockCache(65536, 4000);
  const open = path => new OmHttpBackend({ url: S3 + path, eTagValidation: false }).asCachedReader(cache);
  const read = async (r, ...x) => { for (let k = 1; ; k++) try { return await r.read({ type: OmDataType.FloatArray, ranges: x.map(([start, end]) => ({ start, end })) }); } catch (e) { if (k === 4) throw e; await sleep(2e3 * k); } };
  const fresh = async (name, most) => { const m = JSON.parse(new TextDecoder().decode(await get(`${S3}${name}/static/meta.json`))), age = (Date.now() / 1e3 - m.last_run_initialisation_time) / 3600; if (!(age < most)) throw new Error(`${name}: last run ${age.toFixed(0)} h old`); return { ...m, run: new Date(m.last_run_initialisation_time * 1e3).toISOString().slice(0, 16) }; };
  return { open, read, fresh };
})();
/** Météo-France's sea on Open-Meteo's 1/12 degree grid: the numbers the service itself answers with, except that hours between the model's steps are read off a straight line. */
async function mf(name, vars, t0, hours) { // vars: [name, direction?, what stands in for a period under 1 s = no such waves at that hour] -> { run, name: table }
  const { open, read, fresh } = await omFiles(), meta = await fresh(name, 48), step = meta.temporal_resolution_seconds / 3600, L = meta.chunk_time_length, i0 = Math.floor(t0 / HOUR / step), i1 = Math.ceil((t0 / HOUR + hours - 1) / step) + 1, out = { run: meta.run };
  const y0 = Math.floor((34.1 + 80) * 12), x0 = Math.floor((31.7 + 180) * 12), ny = 24, nx = 42, box = {};
  for (const [v, , or] of vars) {
    const b = box[v] = new Float32Array(ny * nx * (i1 - i0)).fill(NaN);
    for (let c = Math.floor(i0 / L); c * L < i1; c++) {
      const r = await open(`${name}/${v}/chunk_${c}.om`).catch(e => { if (c * L * step > Date.now() / HOUR) return null; throw e; }); if (!r) continue; const D = r.getDimensions(); if (D.join() !== `2041,4320,${L}`) throw new Error(`${name}: grid ${D}`);
      const a = Math.max(i0, c * L), e = Math.min(i1, (c + 1) * L), z = await read(r, [y0, y0 + ny], [x0, x0 + nx], [a - c * L, e - c * L]); for (let k = 0; k < ny * nx; k++) b.set(z.subarray(k * (e - a), (k + 1) * (e - a)), k * (i1 - i0) + a - i0);
    }
    if (or) b.forEach((x, i) => { if (x < 1) b[i] = box[or][i]; });
  }
  const n = i1 - i0, cell = POINTS.map((_, p) => { let b = [16]; for (let k = 0; k < ny * nx; k++) { const d = km(LAT[p], LON[p], -80 + 1 / 24 + (y0 + (k / nx | 0)) / 12, -180 + 1 / 24 + (x0 + k % nx) / 12); if (d < b[0] && vars.every(([v]) => !Number.isNaN(box[v][k * n]))) b = [d, k]; } return b[1]; });
  for (const [v, dir] of vars) { const o = out[v] = new Float32Array(POINTS.length * hours).fill(NaN); cell.forEach((k, p) => { if (k !== undefined) for (let h = 0; h < hours; h++) { const at = (t0 / HOUR + h) / step - i0, j = Math.floor(at), w = at - j, a = box[v][k * n + j], b = w ? box[v][k * n + j + 1] : a; o[p * hours + h] = dir ? turn(a + ((b - a + 540) % 360 - 180) * w) : a + (b - a) * w; } }); }
  return out;
}
const back = d => turn(d + 180); // these files say where the waves go TO, the service and the apps where they come FROM (checked against saved answers)
const s3 = {
  waves: async (t0, hours) => { const d = await mf('meteofrance_wave', [['wave_height'], ['wave_period'], ['wave_direction', 1], ['swell_wave_height'], ['swell_wave_direction', 1]], t0, hours); return { run: d.run, wave: d.wave_height, period: d.wave_period, waveDir: d.wave_direction.map(back), swell: d.swell_wave_height, swellDir: d.swell_wave_direction.map(back) }; },
  peaks: async (t0, hours) => { const d = await mf('meteofrance_wave', [['wave_period'], ['swell_wave_period', 0, 'wave_period'], ['wind_wave_period', 0, 'wave_period']], t0, hours), k = x => x * PEAK; return { run: d.run, swellPer: d.swell_wave_period.map(k), windPer: d.wind_wave_period.map(k) }; },
  sst: async (t0, hours) => { const d = await mf('meteofrance_sea_surface_temperature', [['sea_surface_temperature']], t0, hours); return { run: d.run, sst: d.sea_surface_temperature }; },
  current: async (t0, hours) => { const d = await mf('meteofrance_currents', [['ocean_u_current'], ['ocean_v_current']], t0 - HOUR, hours + 1); return { run: d.run, ...flow(onHour(d.ocean_u_current, hours), onHour(d.ocean_v_current, hours)) }; },
  level: async (t0, hours) => { const d = await mf('meteofrance_currents', [['sea_level_height_msl']], t0 - HOUR, hours + 1); return { run: d.run, level: onHour(d.sea_level_height_msl, hours) }; },
};
async function bucket(t0, hours) {
  const { open, read, fresh } = await omFiles();
  const IFS = { name: 'ecmwf_ifs', async cells() { // ECMWF's reduced Gaussian grid O1280, rows from the north: 20 + 4 y points in row y
    const o = [], dy = 180 / 2560.5; for (let y = 740; y < 830; y++) { const lat = (1279.5 - y) * dy, n = 20 + 4 * y, at = 2 * y * y + 18 * y; if (lat > 33.9 && lat < 36.2) for (let x = Math.floor(31.5 / 360 * n); x < 35.2 / 360 * n; x++) o.push([at + x, lat, x * 360 / n]); } return o; } };
  const ICON = { name: 'dwd_icon_eu_native', async cells() { // DWD's triangles: positions from the file
    const c = await open('dwd_icon_eu_native/static/coordinates.om'), by = {}; for (let k = 0; k < c.numberOfChildren(); k++) { const v = await c.getChild(k), k2 = v.getName(); if (k2 === 'lat' || k2 === 'lon') by[k2] = await read(v, ...v.getDimensions().map(n => [0, n])); }
    const la = by.lat, lo = by.lon, o = []; for (let i = 0; i < la.length; i++) if (la[i] > 33.9 && la[i] < 36.2 && lo[i] > 31.5 && lo[i] < 35.2) o.push([i, la[i], lo[i]]); return o; } };
  const model = async M => {
    const meta = await fresh(M.name, 24); if (meta.temporal_resolution_seconds !== 3600) throw new Error(`${M.name}: not hourly`);
    const cells = await M.cells(), sf = await open(`${M.name}/static/HSURF.om`); if (cells.length < 500) throw new Error(`${M.name}: ${cells.length} cells`);
    const near = (p, some) => { let b; for (const c of some) { const d = km(LAT[p], LON[p], c[1], c[2]); if (!b || d < b[0]) b = [d, c[0]]; } return b; };
    const i0 = Math.min(...cells.map(c => c[0])), i1 = Math.max(...cells.map(c => c[0])) + 1, land = await read(sf, [0, 1], [i0, i1]), wet = cells.filter(c => land[c[0] - i0] <= -900), pick = POINTS.map((_, p) => { const a = near(p, wet); return a?.[0] < 20 ? a[1] : near(p, cells)[1]; }); // sea cells, as cell_selection=sea
    const L = meta.chunk_time_length, h0 = t0 / HOUR, out = {};
    for (const v of ['wind_u_component_10m', 'wind_v_component_10m', 'wind_gusts_10m', 'pressure_msl', 'cloud_cover']) {
      const o = out[v] = table(hours);
      for (let c = Math.floor(h0 / L); c * L < h0 + hours; c++) {
        const a = Math.max(h0, c * L), b = Math.min(h0 + hours, (c + 1) * L), r = await open(`${M.name}/${v}/chunk_${c}.om`).catch(e => { if (a > Date.now() / HOUR) return null; throw e; }); if (!r) continue; // a chunk all in the future may not exist yet
        await pool([...new Set(pick)].map(i => async () => { const z = await read(r, [0, 1], [i, i + 1], [a - c * L, b - c * L]); pick.forEach((q, p) => { if (q === i) o.set(z, p * hours + a - h0); }); }));
      }
    }
    // ECMWF's pressure is in Pa in these files, DWD's in hPa
    const U = out.wind_u_component_10m, V = out.wind_v_component_10m;
    return { wind: U.map((u, i) => Math.hypot(u, V[i]) * 3.6), windDir: U.map((u, i) => turn(Math.atan2(-u, -V[i]) / R)), gust: out.wind_gusts_10m.map(x => x * 3.6), press: out.pressure_msl.map(x => x > 2000 ? x / 100 : x), cloud: out.cloud_cover, run: meta.run };
  };
  const b = await model(IFS), a = await model(ICON).catch(e => (console.warn('ICON-EU left out:', e.message), null)); if (!a) return { ...b, run: `ecmwf_ifs ${b.run}` };
  return { ...Object.fromEntries(['wind', 'windDir', 'gust', 'press', 'cloud'].map(k => [k, a[k].map((x, i) => k === 'cloud' ? (x === x ? x : b[k][i]) : (k === 'windDir' ? meanDir : mean)(x, b[k][i]))])), run: `icon_eu ${a.run}, ecmwf_ifs ${b.run}` };
}

/* ---------- Checks ---------- */
const RANGE = { wave: [0, 12], period: [.5, 20], waveDir: [0, 360], swell: [0, 12], swellDir: [0, 360], swellPer: [.5, 25], windPer: [.3, 20], sst: [12, 33], cur: [0, 9], curDir: [0, 360], level: [-1.5, 1.5], wind: [0, 150], windDir: [0, 360], gust: [0, 220], press: [960, 1050], cloud: [0, 100] };
/** A point has every hour or none; the group ends where its first point ends. -> hours that are whole. Throws on anything odd. */
export function whole(g, hours) {
  let end = hours, dry = 0; const names = Object.keys(g).filter(k => RANGE[k]);
  for (let p = 0; p < POINTS.length; p++) {
    const n = names.map(k => { let h = 0; while (h < hours && g[k][p * hours + h] === g[k][p * hours + h]) h++; for (let j = h; j < hours; j++) if (g[k][p * hours + j] === g[k][p * hours + j]) throw new Error(`${k}: a gap at point ${POINTS[p]}, hour ${h}`); return h; });
    if (n.every(h => h === 0)) { dry++; continue; } if (n.some(h => h === 0)) throw new Error(`${names[n.indexOf(0)]}: nothing at point ${POINTS[p]}`); end = Math.min(end, ...n);
  }
  if (dry > POINTS.length * .35) throw new Error(`${names[0]}: ${dry} points without data`);
  for (const k of names) { let lo = Infinity, hi = -Infinity, move = 0; for (let p = 0; p < POINTS.length; p++) for (let h = 0; h < end; h++) { const v = g[k][p * hours + h]; if (v !== v) break; if (v < lo) lo = v; if (v > hi) hi = v; if (h) move += Math.abs(v - g[k][p * hours + h - 1]); }
    if (!(lo >= RANGE[k][0] && hi <= RANGE[k][1])) throw new Error(`${k}: ${lo} to ${hi} is out of range`); if (!(move > 0) || (!['cloud', 'swell'].includes(k) && hi === 0)) throw new Error(`${k}: does not change`); }
  if (end < BACK + LEAST) throw new Error(`${names[0]}: ends ${end - BACK} h ahead`); return end;
}
const LEVEL = g => { // m above each point's mean, so the two sources (other zero levels) read alike
  const n = POINTS.length, T = g.level.length / n, o = g.level.slice(); for (let p = 0; p < n; p++) { const a = o.subarray(p * T, (p + 1) * T), s = a.filter(v => v === v), m = s.reduce((x, y) => x + y, 0) / s.length; for (let h = 0; h < T; h++) a[h] -= m; } return { ...g, level: o }; };
const some = (...keys) => async (t0, hours, memo) => { const a = await (memo.sea ??= om.sea(t0, hours)); return Object.fromEntries(keys.map(k => [k, a[k]])); };
const OM = 'open-meteo', AWS = 's3', CO = 'copernicus', FR = 'Météo-France, Open-Meteo marine', S = 'Open-Meteo open data on AWS';
export const WAYS = { // group: [source, what it is, how to get it], best first
  waves: [[OM, `${FR} (MFWAM)`, some('wave', 'period', 'waveDir', 'swell', 'swellDir')], [AWS, `${S}: meteofrance_wave`, s3.waves], [CO, WAV, cop.waves]],
  peaks: [[OM, 'DWD, Open-Meteo marine', some('swellPer', 'windPer')], [AWS, `${S}: meteofrance_wave, mean periods x ${PEAK}`, s3.peaks], [CO, `${WAV}, mean periods x ${PEAK}`, cop.peaks]], // the peak periods end sooner than the rest
  sst: [[OM, FR, some('sst')], [AWS, `${S}: meteofrance_sea_surface_temperature`, s3.sst], [CO, PHY, cop.sst]],
  current: [[OM, FR, some('cur', 'curDir')], [AWS, `${S}: meteofrance_currents`, s3.current], [CO, PHY, cop.current]],
  level: [[OM, FR, some('level')], [AWS, `${S}: meteofrance_currents`, s3.level], [CO, PHY, cop.level]],
  air: [[OM, 'Open-Meteo forecast: mean of best_match and ecmwf_ifs', om.air], [AWS, `${S}: mean of dwd_icon_eu_native and ecmwf_ifs`, bucket]],
};
export async function collect(t0, hours, ways = WAYS, skip = (process.env.SEA_SKIP ?? '').split(',')) {
  const memo = {}, f = {}, src = {}; let T = hours;
  for (const [g, list] of Object.entries(ways)) {
    const why = []; let best = null;
    for (const [id, what, way] of list) {
      if (skip.includes(id)) { why.push(`${id}: left out`); continue; }
      try { let d = await way(t0, hours, memo); if (d.level) d = LEVEL(d); const n = whole(d, hours); if (!best || n > best.n) best = { n, d, id, what, got: new Date().toISOString().slice(0, 16) }; if (n === hours) break; why.push(`${id}: ends ${n - BACK} h ahead`); }
      catch (e) { why.push(`${id}: ${e.message}`); console.warn(`${g}: ${id}: ${e.message}`); }
    }
    if (!best) throw new Error(`${g}: no source has it: ${why.join('; ')}`); // the first source that reaches the end, else the one that reaches furthest
    const { n, d, id, what, got } = best, fields = Object.keys(d).filter(k => RANGE[k]); T = Math.min(T, n); for (const k of fields) f[k] = d[k]; src[g] = { from: id, what, fields, got, ...(d.run && { run: d.run }), ...(why.length && { others: why.join('; ').slice(0, 300) }) };
  }
  for (const k in f) if (T < hours) { const o = table(T); for (let p = 0; p < POINTS.length; p++) o.set(f[k].subarray(p * hours, p * hours + T), p * T); f[k] = o; }
  return { at: Date.now(), t0, hours: T, points: POINTS, src, f };
}
async function compare(t0, hours, skip = (process.env.SEA_SKIP ?? '').split(',')) { // every pair of sources, field by field
  const memo = {};
  for (const [g, list] of Object.entries(WAYS)) {
    const got = []; for (const [id, , way] of list) if (!skip.includes(id)) try { const d = await way(t0, hours, memo); whole(d, hours); got.push([id, d.level ? LEVEL(d) : d]); } catch (e) { console.log(`${g}: ${id}: ${e.message}`); }
    got.forEach(([a, x], i) => got.slice(i + 1).forEach(([b, y]) => { for (const k in x) if (RANGE[k]) console.log(`${k.padEnd(9)} ${a} - ${b}: ${apart(k, x[k], y[k])}`); }));
  }
}
export function apart(k, a, b) { // text: how far two tables of one field are apart
  const d = [], x = [], y = []; a.forEach((v, i) => { const w = b[i]; if (v === v && w === w) { x.push(v); y.push(w); d.push(/Dir$/.test(k) ? (v - w + 540) % 360 - 180 : v - w); } });
  const m = z => z.reduce((s, v) => s + v, 0) / z.length, s = d.map(Math.abs).sort((p, q) => p - q), mx = m(x), my = m(y), r = m(x.map((v, i) => (v - mx) * (y[i] - my))) / Math.sqrt(m(x.map(v => (v - mx) ** 2)) * m(y.map(v => (v - my) ** 2)));
  return `${d.length} values, first minus second ${m(d).toFixed(2)}, half within ${s[s.length >> 1]?.toFixed(2)}, 90 % within ${s[s.length * .9 | 0]?.toFixed(2)}${/Dir$/.test(k) ? '' : `, r ${r.toFixed(3)}, means ${mx.toFixed(2)} / ${my.toFixed(2)}`}`;
}
if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const t0 = Math.floor(Date.now() / HOUR) * HOUR - BACK * HOUR, hours = BACK + AHEAD, start = Date.now();
  if (process.argv[2] === '--compare') await compare(t0, hours);
  else {
    const d = await collect(t0, hours), file = encode(d), back = decode(file), dir = process.argv[2] || '.';
    if (back.hours !== d.hours || back.t0 !== t0 || Object.keys(back.f).length !== Object.keys(RANGE).length) throw new Error('sea.bin does not read back'); for (const s of Object.values(back.src)) whole(Object.fromEntries(s.fields.map(k => [k, back.f[k]])), d.hours); // what a phone will read passes the same checks
    mkdirSync(dir, { recursive: true }); writeFileSync(`${dir}/sea.bin.part`, file); renameSync(`${dir}/sea.bin.part`, `${dir}/sea.bin`);
    console.log(`sea.bin: ${(file.length / 1024).toFixed(0)} kB, ${d.hours} hours from ${new Date(t0).toISOString().slice(0, 16)} (${d.hours - BACK} ahead), ${((Date.now() - start) / 1e3).toFixed(0)} s; ${Object.entries(d.src).map(([g, s]) => `${g}: ${s.from}${s.run ? ` (${s.run})` : ''}`).join(', ')}`);
  }
  process.exit(0); // the .om reader keeps connections open
}
