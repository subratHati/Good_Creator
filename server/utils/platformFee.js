// utils/platformFee.js
//
// The ONE place that knows GoodCreator's commission. Change PLATFORM_FEE_RATE here
// and every payment calculation on the server follows.
//
// History: the commission was 15% and is now 5%. The percentage was never saved with
// a payment - it was worked out from the amount each time - so a payout that was
// already paid at 15% must keep 15%, otherwise the admin history would be wrong.
//   * New rule (5%): every request and every payment that has not been paid out yet.
//   * Old rule (15%): payouts the admin had already marked completed before the change.
// When a payout is marked completed we now save the rate used (platformFeeRate), so
// each finished payout keeps its own rate for good.

const PLATFORM_FEE_RATE = 0.05;   // current commission: 5%
const LEGACY_FEE_RATE = 0.15;     // what payouts completed before the change were charged

// storedRate: the platformFeeRate saved on the record (only payouts completed so far have one)
// completed:  has the payout already been completed? (old ones have no saved rate -> 15%)
const feeRateFor = ({ storedRate, completed } = {}) => {
  if (typeof storedRate === 'number' && Number.isFinite(storedRate)) return storedRate;
  return completed ? LEGACY_FEE_RATE : PLATFORM_FEE_RATE;
};

// whole rupees, same rounding as before
const feeOf = (amount, rate = PLATFORM_FEE_RATE) => Math.round((Number(amount) || 0) * rate);

module.exports = { PLATFORM_FEE_RATE, LEGACY_FEE_RATE, feeRateFor, feeOf };
