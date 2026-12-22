// Psarema thunder: storm.json, the hours with thunder ahead at five places of the coast, for all phones. Run with sea.mjs, about every 3 hours (ocean.yml).
//   node storm.mjs [outDir]   -> outDir/storm.json { at, t0, code: [place][hour] }; the places are those of next/src/store/storm.ts, in its order
// The weather code (WMO; 95 to 99 = thunder) of DWD's ICON-EU, and of the global ICON after it ends, from Open-Meteo's open data on Amazon S3 (no daily
// limit). The highest code within 20 km counts: a storm is never forecast to the kilometre. Anything odd = fails and writes nothing: the last file stays.
// Credits: Open-Meteo.com (CC BY 4.0; ICON of Deutscher Wetterdienst).
import { mkdirSync, writeFileSync, renameSync } from 'node:fs';
import { OmHttpBackend, LruBlockCache, OmDataType } from '@openmeteo/file-reader';
const PLACES = [[34.75, 32.4], [35.08, 32.45], [34.62, 33.05], [34.85, 33.65], [34.98, 34.08]], HOUR = 36e5, HOURS = 168, LEAST = 96, NEAR = 20, S3 = 'https://openmeteo.s3.amazonaws.com/data/', cache = new LruBlockCache(65536, 2000);
const MODELS = ['dwd_icon_eu_native', 'dwd_icon_global_native']; // their folders without "native" stopped at the end of November 2026
const t0 = Math.floor(Date.now() / HOUR) * HOUR;
const open = path => new OmHttpBackend({ url: S3 + path, eTagValidation: false }).asCachedReader(cache), read = (f, ...x) => f.read({ type: OmDataType.FloatArray, ranges: x.map(([start, end]) => ({ start, end })) });
async function codes(name) { // -> [place][hour], null where the model has nothing
  const m = await (await fetch(`${S3}${name}/static/meta.json`, { signal: AbortSignal.timeout(3e4) })).json(), age = Date.now() / HOUR - m.last_run_initialisation_time / 3600, L = m.chunk_time_length, h0 = t0 / HOUR;
  if (!(age < 24) || m.temporal_resolution_seconds !== 3600) throw new Error(`${name}: last run ${age} h old, step ${m.temporal_resolution_seconds} s`);
  const c = await open(`${name}/static/coordinates.om`), by = {}; for (let k = 0; k < c.numberOfChildren(); k++) { const v = await c.getChild(k), n = v.getName(); if (n === 'lat' || n === 'lon') by[n] = await read(v, ...v.getDimensions().map(n => [0, n])); } // DWD's triangles
  const near = PLACES.map(([lat, lon]) => { const o = []; by.lat.forEach((y, i) => { if (Math.hypot(y - lat, (by.lon[i] - lon) * .82) * 111.2 < NEAR) o.push(i); }); if (o.length < 3) throw new Error(`${name}: ${o.length} cells near ${lat}`); return o; });
  const out = PLACES.map(() => Array(HOURS).fill(null));
  for (let c = Math.floor(h0 / L); c * L < h0 + HOURS; c++) {
    const a = Math.max(h0, c * L), b = Math.min(h0 + HOURS, (c + 1) * L), f = await open(`${name}/weather_code/chunk_${c}.om`).catch(e => { if (a > h0) return null; throw e; }); if (!f) continue; // a chunk all in the future may not exist yet
    await Promise.all(near.flatMap((cells, k) => cells.map(async i => (await read(f, [0, 1], [i, i + 1], [a - c * L, b - c * L])).forEach((v, h) => { h += a - h0; if (v === v) out[k][h] = Math.max(out[k][h] ?? 0, v); }))));
  }
  return out;
}
const got = [], src = []; for (const M of MODELS) try { got.push(await codes(M)); src.push(M); } catch (e) { console.warn(e.message); }
const code = PLACES.map((_, k) => Array.from({ length: HOURS }, (_, h) => got.map(g => g[k][h]).find(v => v != null) ?? null)), end = Math.min(...code.map(c => { const n = c.indexOf(null); return n < 0 ? HOURS : n; })), all = code.flatMap(c => c.slice(0, end));
if (end < LEAST) throw new Error(`thunder: only ${end} h ahead`); if (!all.every(v => Number.isInteger(v) && v >= 0 && v <= 99) || new Set(all).size < 2) throw new Error('thunder: these are no weather codes');
const dir = process.argv[2] ?? '.'; mkdirSync(dir, { recursive: true }); writeFileSync(`${dir}/storm.json.part`, JSON.stringify({ at: Date.now(), t0, src, code: code.map(c => c.slice(0, end)) })); renameSync(`${dir}/storm.json.part`, `${dir}/storm.json`);
console.log(`storm.json: ${end} h from ${src}, thunder hours by place: ${code.map(c => c.filter(v => v >= 95).length)}`);
