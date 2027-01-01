export const queries = [
  'SELECT tick, entindex_attacker, entindex_victim, killer_ability_id FROM HeroKilledEvent ORDER BY tick',
  'SELECT tick, entindex_victim, entindex_attacker, ability_id, hitgroup_id, health_lost, victim_health_new, victim_health_max FROM DamageEvent WHERE entindex_victim IN (SELECT entindex_victim FROM HeroKilledEvent) AND health_lost > 0 ORDER BY tick',
  'SELECT tick, hit_entindex FROM MeleeHitEvent WHERE heavy = true',
  'SELECT tick, entindex_victim, entindex_interrupter, ability_id_interrupted FROM AbilityInterruptedEvent',
  'SELECT k.tick, k.entindex_attacker, last_value(p."m_iHealth" ORDER BY p.tick) AS hp, last_value(p."m_iMaxHealth" ORDER BY p.tick) AS max_hp FROM HeroKilledEvent k JOIN CCitadelPlayerPawn p ON p.entity_index=k.entindex_attacker AND p.tick BETWEEN k.tick-128 AND k.tick WHERE p."m_iHealth" IS NOT NULL AND p."m_iMaxHealth" > 0 GROUP BY k.tick,k.entindex_attacker'
];
