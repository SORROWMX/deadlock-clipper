import { extractKillsForPlayer, scoreClipHighlight } from './deadlock-api.js';

const TICKS = 64;
const key = (time, victim) => time + ':' + victim;

// Pawn indices are assigned anew in each replay. Learn a bijection from isolated
// deaths, then verify both participants even for deaths in the same game second.
export function alignDeaths(info, events) {
  const deaths = info.players.flatMap(p => (p.death_details || []).map(d => ({
    time: d.game_time_s, victim: p.player_slot, attacker: d.killer_player_slot,
  }))).sort((a,b) => a.time - b.time);
  if (!events.length || deaths.length !== events.length) return [];
  const votes = new Map();
  function vote(slot, entity) {
    if (!Number.isInteger(slot) || !entity) return;
    if (!votes.has(slot)) votes.set(slot, new Map());
    const row = votes.get(slot);
    row.set(entity, (row.get(entity) || 0) + 1);
  }
  deaths.forEach((d,i) => {
    if (deaths[i-1]?.time === d.time || deaths[i+1]?.time === d.time) return;
    vote(d.victim, events[i].entindex_victim);
    vote(d.attacker, events[i].entindex_attacker);
  });
  const entities = new Map();
  for (const [slot,row] of votes) {
    const [entity,n] = [...row].sort((a,b) => b[1]-a[1])[0];
    if (n >= 2 && n > [...row.values()].reduce((a,b) => a+b,0)/2) entities.set(slot,entity);
  }
  if (new Set(entities.values()).size !== entities.size) return [];
  const aligned = [];
  for (let i=0; i<deaths.length;) {
    let end=i+1;
    while (deaths[end]?.time === deaths[i].time) end++;
    const group = events.slice(i,end);
    for (const d of deaths.slice(i,end)) {
      if (!entities.has(d.attacker) || !entities.has(d.victim)) continue;
      const matches = group.filter(e => e.entindex_attacker === entities.get(d.attacker)
        && e.entindex_victim === entities.get(d.victim));
      if (matches.length === 1) aligned.push({ ...d, event: matches[0] });
    }
    i=end;
  }
  return aligned;
}

export function summarizeDemo(info, [events, damage, heavy, interrupts, health], items) {
  const catalog = new Map(items.map(item => [item.id,item]));
  const aligned = alignDeaths(info,events);
  // Metadata truncates both deaths to the same second. Only a strictly
  // earlier death tick proves that the attacker was already dead.
  const deathTicks = new Map(aligned.map(d => [key(d.time,d.victim),d.event.tick]));
  const heroes = new Set(aligned.flatMap(({event:e}) => [e.entindex_victim,e.entindex_attacker]));
  const hits = new Map();
  for (const d of damage) {
    if (!hits.has(d.entindex_victim)) hits.set(d.entindex_victim,[]);
    hits.get(d.entindex_victim).push(d);
  }
  const facts = {};
  for (const {time,victim,attacker,event:e} of aligned) {
    const {tick,entindex_victim:v,entindex_attacker:a} = e;
    const recent = (hits.get(v) || []).filter(d => d.tick <= tick && d.tick > tick-10*TICKS);
    const lethal = recent.filter(d => d.tick === tick && d.entindex_attacker === a &&
      d.victim_health_new === 0 && d.ability_id === e.killer_ability_id);
    if (lethal.length !== 1) continue;
    const item = catalog.get(e.killer_ability_id);
    let method;
    if (item?.ability_type === 'melee') {
      method = heavy.some(h => h.hit_entindex === v && h.tick === tick) ? 'heavy' : 'melee';
    } else if (item?.ability_type === 'ultimate') method = 'ultimate';
    else if (item?.type === 'weapon') method = lethal[0].hitgroup_id === 1 ? 'headshot' : 'weapon';
    else if (item?.type === 'ability') method = 'ability';
    const hp = health.find(h => h.tick === tick && h.entindex_attacker === a);
    let total=0, own=0;
    for (const d of recent) {
      if (!heroes.has(d.entindex_attacker) || d.entindex_attacker === v) continue;
      total += d.health_lost;
      if (d.entindex_attacker === a) own += d.health_lost;
    }
    const interrupted = interrupts.some(h => h.entindex_victim === v && h.entindex_interrupter === a &&
      h.tick <= tick && h.tick >= tick-3*TICKS && catalog.get(h.ability_id_interrupted)?.ability_type === 'ultimate');
    facts[key(time,victim)] = {
      time, elapsedS: tick / TICKS,
      diedEarlierThisSecond: deathTicks.get(key(time,attacker)) < tick,
      attacker, method, interrupted, lowHp: hp?.hp > 0 && hp.hp < hp.max_hp * 0.1,
      share: total > 0 && total >= lethal[0].victim_health_max/2 ? own/total : null,
    };
  }
  return facts;
}

export function rescore(metadata, accountId, groups, facts) {
  const {player,kills} = extractKillsForPlayer(metadata, accountId);
  if (!player) return [];
  const byVictim = new Map(kills.map(k => [key(k.gameTimeS,k.victimAccountId),k]));
  const results = [];
  for (const {id,victims} of groups) {
    const group = victims.map(v => byVictim.get(key(v.gameTimeS,v.accountId)));
    if (!group.length || group.some(k => !k)) continue;
    const enriched = group.map(k => {
      const demo = facts[key(k.gameTimeS,k.victimSlot)];
      if (demo?.attacker !== player.player_slot) return k;
      return {...k,demo,killMethod:demo.method ?? k.killMethod,
        isPostDeath:k.isPostDeath || demo.diedEarlierThisSecond};
    });
    const demoKills = enriched.filter(k => k.demo).length;
    if (demoKills) results.push({id,demoKills,...scoreClipHighlight({},enriched)});
  }
  return results;
}
