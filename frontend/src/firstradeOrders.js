// The bridge assigns an update time only after matching the full closing quantity.
// Keep untimed lots separate, even if they have identical prices.
export function mergeFirstradeLots(rows) {
  const groups = new Map()
  for (const r of rows) {
    const key = r.account === 'Firstrade' && r.date && r.time && r.code && r.quantity
      ? JSON.stringify([r.date, r.time, r.code, Math.sign(r.quantity)])
      : Symbol()
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key).push(r)
  }
  return Array.from(groups.values(), group => {
    if (group.length === 1) return group[0]
    const sum = fn => group.reduce((n, row) => n + fn(row), 0)
    const lots = group.map(r => r.quantity)
    const quantity = sum(r => r.quantity)
    const pnl = group.every(r => r.pnl != null)
      ? sum(r => Math.round(r.pnl * 100)) / 100 : null
    const proceeds = sum(r => r.proceeds ?? r.sell_price * Math.abs(r.quantity))
    const exact = group.every(r => r.cost != null)
    const cost = exact ? sum(r => r.cost)
      : group.every(r => r.pnl_pct && r.pnl) ? sum(r => 100 * r.pnl / r.pnl_pct) : null
    const pct = cost && pnl != null ? 100 * pnl / cost : null
    return {
      ...group[0], lots, quantity, pnl, proceeds, cost: exact ? cost : null,
      sell_price: group.every(r => r.proceeds != null || r.sell_price != null)
        ? Number((proceeds / Math.abs(quantity)).toFixed(4)) : null,
      pnl_pct: pct, estimated: !exact && pct != null,
    }
  })
}
