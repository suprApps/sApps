// Seat cap enforcement — TASK-TEN-012
// Pure: same inputs, same outputs, no I/O.

export const SEATS_PER_BLOCK = 5;

export class SeatLimitExceeded extends Error {
  constructor(
    public readonly occupiedSeats: number,
    public readonly seatBlocksPurchased: number
  ) {
    super(
      `SeatLimitExceeded: ${occupiedSeats} of ${seatBlocksPurchased * SEATS_PER_BLOCK} seats in use (${seatBlocksPurchased} block(s) purchased)`
    );
    this.name = "SeatLimitExceeded";
  }
}

/** Throws SeatLimitExceeded when no free seat remains. */
export function checkSeatCap(occupiedSeats: number, seatBlocksPurchased: number): void {
  if (occupiedSeats >= seatBlocksPurchased * SEATS_PER_BLOCK) {
    throw new SeatLimitExceeded(occupiedSeats, seatBlocksPurchased);
  }
}
