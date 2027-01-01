import { resolveOffsetFromTable } from './deadlock-api.js';

const round = n => Math.round(n * 10) / 10;
const median = values => {
  const sorted = [...values].sort((a,b) => a-b);
  return (sorted[(sorted.length-1)>>1] + sorted[sorted.length>>1]) / 2;
};

// Compare elapsed replay time to whole game seconds. A constant tick origin
// cancels out when subtracting two regions. Never use a tick as a VOD timestamp.
export function checkDemoSync(facts, table, samples = []) {
  if (!Array.isArray(table) || !table.length || table.length > 500 ||
      table.some((p,i) => !Number.isFinite(p?.offsetS) || !Number.isFinite(p.fromGameTimeS) ||
        (i && p.fromGameTimeS <= table[i-1].fromGameTimeS)) ||
      !Array.isArray(samples) || samples.length > 64) return null;
  const points = Object.values(facts).filter(f => Number.isFinite(f?.elapsedS) && Number.isFinite(f.time))
    .sort((a,b) => a.time-b.time);
  if (!points.length) return null;

  // Separate known pause boundaries first. Inside one interval a persistent
  // jump can reveal an omitted pause. Its first observed kill is the earliest
  // boundary we can use without guessing where in the gap the pause started.
  const regions = [];
  for (const [i,row] of table.entries()) {
    let region;
    for (const p of points) {
      if (p.time < row.fromGameTimeS || p.time >= (table[i+1]?.fromGameTimeS ?? Infinity)) continue;
      const delta = p.elapsedS - p.time;
      if (!region || Math.abs(delta - region.last) > 1.5) {
        region = {index:i, start:region ? p.time : row.fromGameTimeS, first:p.time, values:new Map()};
        regions.push(region);
      }
      region.last = delta;
      region.end = p.time;
      region.values.set(p.time,delta);
    }
  }
  const reliable = regions.filter(r => {
    const values = [...r.values.values()];
    r.delay = median(values);
    return values.length >= 3 && values.every(n => Math.abs(n-r.delay) <= 1.1);
  });
  const result = {checked:reliable.length, anchored:false, corrections:[], table};
  if (!reliable.length) return result;
  const anchors = [];
  for (const s of samples) {
    if (!Number.isFinite(s?.gameTimeS) || !Number.isFinite(s.vodTimeS) ||
        anchors.some(a => Math.abs(a.t-s.vodTimeS) < 10)) continue;
    const r = reliable.find(r => s.gameTimeS >= r.first && s.gameTimeS <= r.end);
    if (!r) continue;
    const offset = s.vodTimeS - s.gameTimeS;
    anchors.push({t:s.vodTimeS, region:r, offset, base:offset-r.delay});
  }
  // Require independent HUD readings and a strict majority. Keep the existing
  // badge calibration within the supported region, including subsecond trims.
  if (anchors.length < 2) return result;
  const center = median(anchors.map(a => a.base));
  const votes = anchors.filter(a => Math.abs(a.base-center) <= 1.25);
  if (votes.length * 2 <= anchors.length) return result;
  const support = votes.filter(a => Math.abs(a.offset-table[a.region.index].offsetS) <= 2);
  if (support.length < 2) return result;
  result.anchored = true;
  const base = median(support.map(a => table[a.region.index].offsetS-a.region.delay));
  const next = table.map(p => ({...p}));
  for (const r of reliable) {
    const old = table[r.index].offsetS;
    const target = round(base + r.delay);
    if (Math.abs(target-old) <= 1.5 || anchors.some(a => a.region === r &&
        (Math.abs(a.offset-old) <= 2 || Math.abs(a.offset-target) > 2))) continue;
    const boundary = table[r.index].fromGameTimeS;
    if (r.start === boundary) next[r.index].offsetS = target;
    else next.push({fromGameTimeS:r.start, offsetS:target});
    result.corrections.push({fromGameTimeS:r.start,deltaS:round(target-old)});
  }
  next.sort((a,b) => a.fromGameTimeS-b.fromGameTimeS);
  for (let i=1;i<next.length;i++) {
    const delta = round(next[i].offsetS-next[i-1].offsetS);
    if (delta < 0 || next[i].fromGameTimeS === next[i-1].fromGameTimeS) return {...result,corrections:[]};
    next[i].pauseDeltaS = delta;
  }
  if (result.corrections.length) result.table = next;
  return result;
}

export function markerShift(oldTable, newTable, gameTimeS) {
  return round(resolveOffsetFromTable(newTable,0,gameTimeS) - resolveOffsetFromTable(oldTable,0,gameTimeS));
}
