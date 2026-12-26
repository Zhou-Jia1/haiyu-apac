(() => {
  'use strict';

  const list = value => Array.isArray(value) ? value : [];
  const positive = n => Number.isFinite(n) && n > 0;
  const amount = n => Number.isFinite(n) && n >= 0 ? n : null;
  const timestamp = at => Number.isSafeInteger(at) && at > 0 && at <= 8640000000000000 ? at : 0;
  function validDay(day) {
    return typeof day === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(day) &&
      Number.isFinite(Date.parse(day)) && new Date(day).toISOString().slice(0, 10) === day;
  }
  // The engine may price a decision using the last close before activation.
  const inGoal = (day, start) => validDay(day) && (!start || day >= start);

  function history(goal, book) {
    const byDay = new Map(), failedScans = new Map();
    for (const v of list(book.valuations)) {
      if (!v || (v.goalId != null && v.goalId !== goal.id)) continue;
      const day = v.valuationDay ?? v.marketDay, at = timestamp(v.at);
      // A failed scan has no known exchange date. Never let it replace a price or vice versa.
      if (!day && v.complete === false && inGoal(v.day, goal.createdDay)) {
        failedScans.set(v.day, Math.max(at, failedScans.get(v.day) ?? 0));
        continue;
      }
      if (!inGoal(day, goal.createdDay)) continue;
      const nav = v.complete === true ? amount(v.nav) : null;
      const entry = byDay.get(day) ?? { at: 0, nav: null, firstPricedAt: Infinity };
      if (nav !== null && at) entry.firstPricedAt = Math.min(entry.firstPricedAt, at);
      if (at >= entry.at) Object.assign(entry, { at, nav });
      byDay.set(day, entry);
    }
    for (const [day, at] of failedScans) {
      if (!byDay.has(day)) byDay.set(day, { at, nav: null });
    }
    const points = [...byDay.keys()].sort().map((day, index, days) => {
      const { nav, at } = byDay.get(day), previous = byDay.get(days[index - 1]);
      const failedAt = failedScans.get(day);
      // Only a newly priced intermediate session fills the gap, not replaying an old close.
      if (nav !== null && previous?.nav != null && previous.firstPricedAt < failedAt && failedAt < at) {
        return { day, nav, breakBefore: true };
      }
      return { day, nav };
    });
    const day = book.valuationDay, sameDay = byDay.get(day);
    // A later scan can recover an earlier trading day's price after a failed scan.
    const stale = (sameDay && (sameDay.nav !== book.nav || failedScans.get(day) > sameDay.at)) || points.some(p =>
      p.day > day && (p.nav !== null || byDay.get(p.day).at >= (sameDay?.at ?? 0)));
    return { points, stale };
  }

  function settlementDay(settlement, goal) {
    // Strategy settlement can precede the benchmark's, even while state is EXIT_PENDING.
    if (amount(settlement?.nav) === null || !timestamp(settlement.at) ||
        settlement.at < timestamp(goal.createdAt)) return null;
    const mode = goal.config?.mode;
    const offset = mode === 'jp' || mode === 'kr' ? 9 : 8;
    const local = new Date(settlement.at + offset * 3600000);
    const day = Number.isFinite(local.getTime()) ? local.toISOString().slice(0, 10) : null;
    return inGoal(day, goal.createdDay) ? day : null;
  }

  function snapshot(account) {
    const goal = account?.goal;
    const config = goal?.config ?? {}, book = goal?.book ?? {};
    const capital = positive(config.capital) ? config.capital : null;
    const target = capital !== null && positive(config.targetPct) ? capital * config.targetPct / 100 : null;
    const { points, stale } = history(goal, book);
    const finalDay = settlementDay(book.settlement, goal);
    const settled = finalDay !== null;
    const current = !stale && book.complete === true && inGoal(book.valuationDay, goal?.createdDay)
      ? amount(book.nav) : null;
    const nav = settled ? book.settlement.nav : current;
    const day = finalDay ?? (nav !== null ? book.valuationDay : null);
    const previous = day && points.findLast(p => p.day < day && p.nav !== null);
    const profit = nav !== null && capital !== null ? nav - capital : null;
    const comparable = profit !== null && target !== null;
    const rounds = goal?.id ? list(account.rounds).filter(r => r?.goalId === goal.id)
      .sort((a, b) => String(b.day).localeCompare(String(a.day)) || timestamp(b.at) - timestamp(a.at)) : [];
    return {
      capital, nav, profit, returnPct: profit === null ? null : profit * 100 / capital, target,
      remaining: comparable ? target - profit : null, progress: comparable ? profit * 100 / target : null,
      day, delta: previous ? nav - previous.nav : null, previousDay: previous?.day ?? null,
      points, rounds, settled
    };
  }

  const model = { snapshot };
  if (typeof module !== 'undefined' && module.exports) module.exports = model;
  if (typeof window !== 'undefined') window.DecisionAccount = model;
})();
