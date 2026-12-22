// The layout of sea.bin (sea.mjs writes it; the apps read it). gzip around: u32 little-endian = header length H, H bytes of JSON (padded with spaces to a
// multiple of 4), then the fields one after another in the header's order, point by point, hour by hour: one signed byte = the difference to the last hour of that point that
// had a value (the first: to 0); the byte -128 = the difference follows as int16 little-endian, and there -32768 = none. value = running sum * scale; wrap: a direction, modulo 360.
import { gzipSync, gunzipSync } from 'node:zlib';
export const NONE = -32768, GRID = { lat0: 34.3, lon0: 31.95, step: .15, nx: 20, ny: 11 }; // G in next/src/feeds/forecast.ts, C in js/core.js
export const FIELDS = { // name: [scale, unit, wrap?]: the names of js/sources.js. Directions: where waves and wind come FROM, where the current goes TO
  wave: [.02, 'm'], period: [.05, 's'], waveDir: [1, 'deg', 1], swell: [.02, 'm'], swellDir: [1, 'deg', 1], swellPer: [.1, 's'], windPer: [.1, 's'], sst: [.05, 'C'], cur: [.05, 'km/h'], curDir: [1, 'deg', 1],
  level: [.002, 'm'], wind: [.1, 'km/h'], windDir: [1, 'deg', 1], gust: [.1, 'km/h'], press: [.1, 'hPa'], cloud: [1, '%'] };
/** d: { at, t0 (ms), hours, points: [grid number], src, f: { name: Float32Array [point * hours + hour], NaN = none } } */
export function encode(d, names = Object.keys(d.f)) {
  const n = d.points.length * d.hours, a = Buffer.alloc(3 * n * names.length); let i = 0; const long = q => { a.writeInt8(-128, i); a.writeInt16LE(q, i + 1); i += 3; };
  for (const k of names) {
    const [s, , wrap] = FIELDS[k], v = d.f[k], turn = wrap ? 360 / s : 0; if (v.length !== n) throw new Error(`${k}: ${v.length} values, not ${n}`);
    for (let p = 0; p < d.points.length; p++) for (let h = 0, last = 0; h < d.hours; h++) {
      const x = v[p * d.hours + h]; if (x !== x) { long(NONE); continue; }
      let q = Math.round(x / s) - last; last += q; if (wrap) q = ((q % turn) + turn * 1.5) % turn - turn / 2;
      if (Math.abs(q) > 32767) throw new Error(`${k}: ${x} does not fit`); if (Math.abs(q) < 128) i = a.writeInt8(q, i); else long(q);
    }
  }
  const head = { v: 1, at: d.at, t0: new Date(d.t0).toISOString().slice(0, 16), hours: d.hours, ...GRID, points: d.points, fields: names.map(k => ({ k, scale: FIELDS[k][0], unit: FIELDS[k][1], ...(FIELDS[k][2] && { wrap: 1 }), ...(k === 'level' && { note: 'rising or falling, and the time of high and low water, only: never show it as a height' }) })), src: d.src };
  let j = JSON.stringify(head); j += ' '.repeat((4 - Buffer.byteLength(j) % 4) % 4); const H = Buffer.byteLength(j), out = Buffer.alloc(4 + H); out.writeUInt32LE(H); out.write(j, 4);
  return gzipSync(Buffer.concat([out, a.subarray(0, i)]), { level: 9 });
}
export function decode(gz) { // the reference reader: the same steps work in a browser
  const u = Uint8Array.from(gunzipSync(gz)), D = new DataView(u.buffer), H = D.getUint32(0, true), d = JSON.parse(new TextDecoder().decode(u.subarray(4, 4 + H))), n = d.points.length * d.hours, f = {}; let i = 4 + H;
  for (const { k, scale, wrap } of d.fields) {
    const o = f[k] = new Float32Array(n);
    for (let j = 0, sum = 0; j < n; j++) {
      if (j % d.hours === 0) sum = 0; let q = D.getInt8(i++); if (q === -128) { q = D.getInt16(i, true); i += 2; if (q === NONE) { o[j] = NaN; continue; } }
      sum += q; o[j] = wrap ? ((sum * scale) % 360 + 360) % 360 : sum * scale;
    }
  }
  if (i !== u.length) throw new Error('sea.bin: wrong length'); return { ...d, t0: Date.parse(d.t0 + 'Z'), f };
}
