// The wide export crop contains more scene pixels than the native badge crop.
// Keep the stricter red and core thresholds on that path.
export const BADGE_PROFILE = {
  red: { minR: 150, maxG: 92, maxB: 82, minRG: 82, minRB: 88 },
  core: { minR: 185, maxG: 65, maxB: 58, minRG: 120, minRB: 125 },
};
export const MARKER_PROFILE = {
  red: { minR: 165, maxG: 80, maxB: 72, minRG: 95, minRB: 100 },
  core: { minR: 195, maxG: 60, maxB: 55, minRG: 130, minRB: 135 },
};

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
