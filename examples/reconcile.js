'use strict';
// Run from the repository root: node examples/reconcile.js
// This example only reads the shipped synthetic report. No server is started.
const assert = require('node:assert/strict');
const { archive } = require('../dashboard/lib/fusion-archive');
const cents = amount => Number(amount.toFixed(2));
function reconcile() {
  const group = archive.window('earlier', 24, '2019-03-21').groups.X;
  assert.equal(group.complete, true);
  const { lots } = group.audit;
  const total = key => lots.reduce((sum, lot) => sum + lot[key], 0);
  for (const lot of lots) {
    const net = (lot.sellOpen - lot.buyOpen) * lot.qty - lot.fees - lot.slippage;
    assert.ok(Math.abs(net - lot.netPnl) < 1e-6, 'Unexpected lot residual');
  }
  const net = total('netPnl');
  assert.ok(Math.abs(net - group.pnl) < 1e-6, 'Lot totals must reconcile to settled P&L');
  return {
    synthetic: true, fills: group.fillCount, fifoLots: lots.length,
    grossHKD: cents(total('pricePnl')), costsHKD: cents(total('fees') + total('slippage')),
    netHKD: cents(net), symbol00941HKD: cents(lots.filter(l => l.symbol === '00941')
      .reduce((sum, lot) => sum + lot.netPnl, 0))
  };
}
if (require.main === module) console.table(reconcile());
module.exports = { reconcile };
