// Reading Copernicus Marine's open ARCO Zarr stores (no account): which store is current, and its chunks. Shared by build.mjs and sea.mjs.
/* ---------- Which stores: the newest released dataset version in the Copernicus STAC catalogue ---------- */
// Copernicus re-versions its datasets about once a year (…_202511 → …_202611, and 'tem' became 'temp') and retires the old ones: every
// store this job read on 2026-11-14 retires on 2027-01-12. So each run asks the open STAC catalogue for the versions it lists, newest
// released first, falls back to the next one when a store fails, and to the store known to work when the catalogue is down.
const STAC = 'https://stac.marine.copernicus.eu/metadata/', CM = 'https://s3.waw3-1.cloudferro.com/';
export async function stores(product, re, kind, known) { // -> [store URL], newest version first
  const urls = [];
  try {
    const p = await fetch(`${STAC}${product}/product.stac.json`).then(r => r.json());
    const ids = p.links.filter(l => l.rel === 'item').map(l => l.href.split('/')[0]).filter(id => re.test(id)).sort((a, b) => b.slice(-6).localeCompare(a.slice(-6)));
    for (const id of ids) {
      const d = await fetch(`${STAC}${product}/${id}/dataset.stac.json`).then(r => r.json()), pr = d.properties || {};
      if (!pr.admp_in_preparation && !(Date.parse(pr.admp_released_date) > Date.now()) && d.assets?.[kind]?.href) urls.push(d.assets[kind].href);
    }
  } catch (e) { console.warn(`${product}: STAC catalogue unavailable (${e.message}), using the known store`); }
  return [...new Set([...urls, CM + known])];
}
export async function first(urls, f) { // f(url) on each store in turn until one works
  for (const [k, u] of urls.entries()) {
    try { return await f(u); } catch (e) { if (k === urls.length - 1) throw e; console.warn(`${u.split('/').at(-2)}: ${e.message}; trying the next version`); }
  }
}

/* ---------- Zarr blosc/lz4 chunks (the same decoder as js/sources.js) ---------- */
function lz4(src, dst, d, end) {
  let s = 0;
  while (s < src.length) {
    const tok = src[s++]; let lit = tok >> 4;
    if (lit === 15) { let b; do { b = src[s++]; lit += b; } while (b === 255); }
    for (let i = 0; i < lit; i++) dst[d++] = src[s++];
    if (s >= src.length) break;
    const off = src[s] | (src[s + 1] << 8); s += 2;
    let ml = tok & 15; if (ml === 15) { let b; do { b = src[s++]; ml += b; } while (b === 255); }
    for (ml += 4; ml > 0; ml--, d++) dst[d] = dst[d - off];
  }
  if (d !== end) throw new Error('lz4 size mismatch');
}
export function blosc(buf) {
  const u = new Uint8Array(buf), dv = new DataView(buf), flags = u[2], ts = u[3], nbytes = dv.getUint32(4, true), bsize = dv.getUint32(8, true);
  const out = new Uint8Array(nbytes);
  if (flags & 2) { out.set(u.subarray(16, 16 + nbytes)); return out; }
  if ((flags >> 5) !== 1 || flags & 4) throw new Error('unsupported blosc codec');
  const tmp = new Uint8Array(bsize);
  for (let b = 0; b * bsize < nbytes; b++) {
    const bs = Math.min(bsize, nbytes - b * bsize);
    let p = dv.getInt32(16 + 4 * b, true);
    const ns = !(flags & 0x10) && ts <= 16 && bsize / ts >= 128 && bs === bsize ? ts : 1, neb = bs / ns;
    const target = flags & 1 && ts > 1 ? tmp : out, base = target === tmp ? 0 : b * bsize;
    for (let k = 0; k < ns; k++) {
      const cb = dv.getInt32(p, true); p += 4;
      if (cb === neb) target.set(u.subarray(p, p + cb), base + k * neb); else lz4(u.subarray(p, p + cb), target, base + k * neb, base + (k + 1) * neb);
      p += cb;
    }
    if (target === tmp) {
      const n = Math.floor(bs / ts), o = b * bsize;
      for (let i = 0; i < n; i++) for (let j = 0; j < ts; j++) out[o + i * ts + j] = tmp[j * n + i];
      for (let i = n * ts; i < bs; i++) out[o + i] = tmp[i];
    }
  }
  return out;
}
export const DTYPE = { '<f4': Float32Array, '<f8': Float64Array, '<i2': Int16Array, '<i4': Int32Array, '<i8': BigInt64Array };
