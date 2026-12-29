import type { ProviderUsage } from "./modelProvider";
import { callCostUnits } from "./wakeCost";
import {
  appendResolutionAction,
  appendResolutionNote,
  assertLedgerUnits,
  loadReservationAccounts,
  requireSafeInteger,
  WakeModelError,
  type AdminResolution,
  type WakeDataModel,
  type WakeMutationCtx,
} from "./wakeModel";

type UsageAccountId = WakeDataModel["usageAccounts"]["document"]["_id"];
type UsageReservation = WakeDataModel["usageReservations"]["document"];
type UsageReservationId = UsageReservation["_id"];

export type SettledReservation = {
  state: "settled";
  actualUnits: number;
  /** Present only when the call cost more than its reserve. */
  overspendUnits?: number;
  breachedAccountIds: UsageAccountId[];
};

export type WakeSettlementResult = SettledReservation | { state: "not_held" };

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
 * Replace an unresolved hold with the call's actual cost on both accounts
 * (WK-12). Usage above the reserve is posted in full, and each account is then
 * judged against its own limit. The caller checks the reservation's state.
 */
export const settleReservationHold = async (
  ctx: WakeMutationCtx,
  reservation: UsageReservation,
  actualUnits: number,
  now: number,
  resolution?: AdminResolution,
): Promise<SettledReservation> => {
  assertLedgerUnits({ actualUnits });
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
    const accountOverspend = overspend && {
      overspendUnits:
        account.overspendUnits === undefined
          ? overspend.overspendUnits
          : account.overspendUnits + overspend.overspendUnits,
    };
    assertLedgerUnits({ ...accountOverspend });
    const breached = account.breached || committedUnits > hardLimitUnits;
    if (breached) breachedAccountIds.push(account._id);
    await ctx.db.patch("usageAccounts", account._id, {
      reservedUnits,
      settledUnits,
      ...accountOverspend,
      breached,
      updatedAt: now,
    });
  }
  await ctx.db.patch("usageReservations", reservation._id, {
    state: "settled",
    actualUnits,
    ...overspend,
    ...appendResolutionNote(
      reservation,
      overspend && "reserve_exceeded",
      resolution?.note,
    ),
    ...appendResolutionAction(reservation, "settled", resolution, now),
    settledAt: now,
    updatedAt: now,
  });
  return { state: "settled", actualUnits, ...overspend, breachedAccountIds };
};

/** Settle a held reservation from the usage the provider reported. */
export const settleWakeUsage = async (
  ctx: WakeMutationCtx,
  reservationId: UsageReservationId,
  usage: ProviderUsage,
  now: number,
): Promise<WakeSettlementResult> => {
  requireSafeInteger(now, "now");
  const reservation = await readReservation(ctx, reservationId);
  if (reservation.state !== "held") return { state: "not_held" };
  return settleReservationHold(
    ctx,
    reservation,
    callCostUnits(usage, reservation),
    now,
  );
};

/** Keep the full hold on both accounts until an admin reconciles it (WK-11). */
export const markWakeUsageUnknown = async (
  ctx: WakeMutationCtx,
  reservationId: UsageReservationId,
  now: number,
  resolution?: AdminResolution,
): Promise<WakeUnknownHoldResult> => {
  requireSafeInteger(now, "now");
  const reservation = await readReservation(ctx, reservationId);
  if (reservation.state === "unknown") return { state: "already_unknown" };
  if (reservation.state !== "held") return { state: "not_held" };

  await loadReservationAccounts(ctx, reservation);
  await ctx.db.patch("usageReservations", reservation._id, {
    state: "unknown",
    ...appendResolutionNote(reservation, resolution?.note),
    ...appendResolutionAction(reservation, "recovered", resolution, now),
    updatedAt: now,
  });
  return { state: "unknown" };
};
