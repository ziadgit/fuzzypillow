import type { ProviderUsage } from "./modelProvider";
import { callCostUnits } from "./wakeCost";
import {
  assertLedgerUnits,
  loadReservationAccounts,
  requireSafeInteger,
  WakeModelError,
  type WakeDataModel,
  type WakeMutationCtx,
} from "./wakeModel";

type UsageAccountId = WakeDataModel["usageAccounts"]["document"]["_id"];
type UsageReservation = WakeDataModel["usageReservations"]["document"];
type UsageReservationId = UsageReservation["_id"];

export type WakeSettlementResult =
  | {
      state: "settled";
      actualUnits: number;
      /** Present only when the call cost more than its reserve. */
      overspendUnits?: number;
      breachedAccountIds: UsageAccountId[];
    }
  | { state: "not_held" };

export type WakeUnknownHoldResult =
  | { state: "unknown" }
  | { state: "already_unknown" }
  | { state: "not_held" };

const readReservation = async (
  ctx: WakeMutationCtx,
  reservationId: UsageReservationId,
): Promise<UsageReservation> => {
  const reservation = await ctx.db.get("usageReservations", reservationId);
  if (reservation === null) {
    throw new WakeModelError(
      "invalid_usage_reservation",
      "the usage reservation does not exist",
    );
  }
  return reservation;
};

/**
 * Replace a held reservation with the call's actual cost on both accounts
 * (WK-12). Usage above the reserve is posted in full, and each account is then
 * judged against its own limit.
 */
export const settleWakeUsage = async (
  ctx: WakeMutationCtx,
  reservationId: UsageReservationId,
  usage: ProviderUsage,
  now: number,
): Promise<WakeSettlementResult> => {
  requireSafeInteger(now, "now");
  const reservation = await readReservation(ctx, reservationId);
  if (reservation.state !== "held") return { state: "not_held" };

  const actualUnits = callCostUnits(usage, reservation);
  const accounts = await loadReservationAccounts(ctx, reservation);
  const overspend =
    actualUnits > reservation.reservedUnits
      ? { overspendUnits: actualUnits - reservation.reservedUnits }
      : undefined;
  const breachedAccountIds: UsageAccountId[] = [];
  for (const account of accounts) {
    const { hardLimitUnits } = account;
    const reservedUnits = account.reservedUnits - reservation.reservedUnits;
    const settledUnits = account.settledUnits + actualUnits;
    const committedUnits = reservedUnits + settledUnits;
    assertLedgerUnits({
      hardLimitUnits,
      reservedUnits,
      settledUnits,
      committedUnits,
    });
    // Only a WK-20 limit increase clears an earlier breach.
    const breached = account.breached || committedUnits > hardLimitUnits;
    if (breached) breachedAccountIds.push(account._id);
    await ctx.db.patch("usageAccounts", account._id, {
      reservedUnits,
      settledUnits,
      breached,
      updatedAt: now,
    });
  }
  await ctx.db.patch("usageReservations", reservation._id, {
    state: "settled",
    actualUnits,
    ...(overspend && { ...overspend, resolutionNote: "reserve_exceeded" }),
    settledAt: now,
    updatedAt: now,
  });
  return { state: "settled", actualUnits, ...overspend, breachedAccountIds };
};

/** Keep the full hold on both accounts until an admin reconciles it (WK-11). */
export const markWakeUsageUnknown = async (
  ctx: WakeMutationCtx,
  reservationId: UsageReservationId,
  now: number,
): Promise<WakeUnknownHoldResult> => {
  requireSafeInteger(now, "now");
  const reservation = await readReservation(ctx, reservationId);
  if (reservation.state === "unknown") return { state: "already_unknown" };
  if (reservation.state !== "held") return { state: "not_held" };

  await loadReservationAccounts(ctx, reservation);
  await ctx.db.patch("usageReservations", reservation._id, {
    state: "unknown",
    updatedAt: now,
  });
  return { state: "unknown" };
};
