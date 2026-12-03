// Seat block pricing — canonical rule, fully unit-testable, no I/O
// TASK-TEN-012
// seats_billed = ceil(active_seat_count / 5)
// monthly_charge_ZAR = seats_billed * 100

/** Calculate the number of billable 5-seat blocks for an active seat count. */
export function seatBlocksBilled(activeSeatCount: number): number {
  if (activeSeatCount < 0) throw new Error("activeSeatCount must be >= 0");
  return Math.ceil(activeSeatCount / 5);
}

/** Monthly charge in whole rands (R100 per 5-seat block). */
export function monthlyChargeZAR(activeSeatCount: number): number {
  return seatBlocksBilled(activeSeatCount) * 100;
}

export type SeatCheckResult =
  | { allowed: true }
  | { allowed: false; code: "SeatLimitExceeded"; message: string };

/**
 * Check whether adding `addCount` users is within the purchased seat blocks.
 * Consumers are NEVER counted — pass only Hub business users.
 */
export function checkSeatCapacity(
  currentActiveCount: number,
  seatBlocksPurchased: number,
  addCount = 1
): SeatCheckResult {
  const maxSeats = seatBlocksPurchased * 5;
  if (currentActiveCount + addCount > maxSeats) {
    return {
      allowed: false,
      code: "SeatLimitExceeded",
      message: `Seat limit reached: ${maxSeats} seats in ${seatBlocksPurchased} purchased block(s). Current active: ${currentActiveCount}.`,
    };
  }
  return { allowed: true };
}
