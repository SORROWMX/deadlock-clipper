export const BADGE_PROFILE = {
  red: { minR: 150, maxG: 92, maxB: 82, minRG: 82, minRB: 88 },
  core: { minR: 185, maxG: 65, maxB: 58, minRG: 120, minRB: 125 },
};

// Inside the 32x32 central HUD crop, the red emblem appears above a cyan
// reward. Looking for both reduces false positives from explosions and walls.
export function scoreKillHud(buf, offset = 0) {
  return { ...scoreRgbFrame(buf, offset, 32 * 32, BADGE_PROFILE), ...badgeColors(buf, offset, 32, 16) };
}

function badgeColors(buf, offset, width, center) {
  let emblem = 0, reward = 0;
  for (let y = 5; y < 23; y++) {
    for (let x = center - 6; x < center + 6; x++) {
      const i = offset + 3 * (width * y + x);
      const r = buf[i], g = buf[i + 1], b = buf[i + 2];
      if (y <= 15 && r > 150 && r - g > 85 && r - b > 85) emblem++;
      if (y >= 13 && g > 95 && b > 85 && g - r > 35 && b - r > 25) reward++;
    }
  }
  return { emblem, reward };
}

// New rewards enter to the right of existing kills/assists and slide to the
// centre. Merge observations of the same animation across adjacent positions.
export function clipHudOnsets(buf, fps, start) {
  const stride = 64 * 32 * 3;
  const times = [];
  for (const center of [32, 40, 47]) {
    const frames = [];
    for (let i = 0; i + stride <= buf.length; i += stride) {
      frames.push({ t: start + i / stride / fps, ...badgeColors(buf, i, 64, center) });
    }
    times.push(...killHudOnsets(frames));
  }
  const unique = [];
  for (const t of times.sort((a, b) => a - b)) {
    if (!unique.length || t - unique.at(-1) > 0.9) unique.push(t);
  }
  return unique;
}

// Require a transition, two supporting frames, and a burst of colour.
// A badge already visible at the left edge has an unknown onset.
export function killHudOnsets(frames) {
  const hits = [];
  let last = -Infinity;
  for (let i = 1; i < frames.length - 1; i++) {
    const f = frames[i];
    if (f.emblem < 10 || f.reward < 2) continue;
    const prior = last;
    last = f.t;
    if (f.t - prior < 0.4 || (i === 1 && frames[0].emblem >= 10 && frames[0].reward >= 2)) continue;
    const burst = frames.slice(i, i + 5).filter(p => p.emblem >= 10 && p.reward >= 2);
    if (burst.length < 2 || !burst.some(p => p.reward >= 7 && p.emblem >= 14)) continue;
    hits.push(f.t);
  }
  return hits;
}

function matchesRed(r, g, b, profile) {
  return r >= profile.minR && g <= profile.maxG && b <= profile.maxB
    && r - g >= profile.minRG && r - b >= profile.minRB;
}

export function scoreRgbFrame(buf, offset, totalPixels, profile) {
  let redCount = 0;
  let pureCount = 0;
  let weightedSum = 0;
  const { red, core } = profile;

  for (let i = 0; i < totalPixels; i++) {
    const idx = offset + i * 3;
    const r = buf[idx];
    const g = buf[idx + 1];
    const b = buf[idx + 2];

    // Deadlock kill confirmation orb (УБИЙСТВО) is a pure crimson-red circle dead-center
    // (excludes orange map walls and yellow weapon/ability sparks where G is high)
    if (matchesRed(r, g, b, red)) {
      redCount++;
      const purity = Math.min(r - g, r - b) / 255;
      weightedSum += purity;
      if (matchesRed(r, g, b, core)) {
        pureCount++;
      }
    }
  }

  const ratio = redCount / totalPixels;
  const coreRatio = pureCount / totalPixels;
  const meanWeight = weightedSum / totalPixels;
  return {
    pure: pureCount,
    ratio,
    coreRatio,
    score: meanWeight + coreRatio * 2.2,
  };
}
