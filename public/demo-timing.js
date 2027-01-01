const round = value => Math.round(value * 10) / 10;

// Move each marker separately: a pause can split a multi-kill. Retain the
// existing subsecond video alignment and never partially apply a match.
export function planDemoTiming(clips, oldTable, newTable, duration) {
  function offset(rows,t) {
    return rows.findLast(row => row.fromGameTimeS <= t)?.offsetS ?? rows[0].offsetS;
  }
  const changes = [];
  for (const clip of clips) {
    const victims = clip.victims.map(v => ({
      ...v, vodEventS: round(v.vodEventS + offset(newTable,v.gameTimeS) - offset(oldTable,v.gameTimeS)),
    }));
    if (victims.every((v,i) => v.vodEventS === clip.victims[i].vodEventS)) continue;
    if (clip.manuallyTrimmed || clip.exported || !victims.length || victims.some((v,i) =>
      !Number.isFinite(v.vodEventS) || v.vodEventS < 0 || v.vodEventS >= duration ||
      (i && v.vodEventS < victims[i-1].vodEventS))) return null;
    const vodEventS = victims[0].vodEventS;
    const vodLastEventS = victims.at(-1).vodEventS;
    const vodStartS = Math.max(0,round(clip.vodStartS + vodEventS - clip.vodEventS));
    const vodEndS = Math.min(duration,round(clip.vodEndS + vodLastEventS - clip.vodLastEventS));
    if (!(vodEndS-vodStartS >= 1)) return null;
    changes.push({clip, patch:{victims,vodEventS,vodLastEventS,vodStartS,vodEndS,spanS:round(vodLastEventS-vodEventS)}});
  }
  return changes;
}
