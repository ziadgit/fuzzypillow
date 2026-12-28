import type { ProviderUsage } from "./modelProvider";
import {
  assertLedgerUnits,
  WakeModelError,
  type ModelPriceSnapshot,
  type WakeDataModel,
} from "./wakeModel";

export { periodKey } from "../lib/es6/src/Rescript/WakePeriod.res.mjs";

type ModelConfiguration = WakeDataModel["modelConfiguration"]["document"];

export type TokenPrices = Pick<
  ModelPriceSnapshot,
  "inputPricePerMillionMinorUnits" | "outputPricePerMillionMinorUnits"
>;

const TOKENS_PER_PRICED_BLOCK = BigInt(1_000_000);

const invalidCost = (message: string) =>
  new WakeModelError("invalid_wake_model_field", message);

// BigInt keeps the product exact even when it passes the safe-integer range.
export const tokenCostUnits = (
  tokens: number,
  pricePerMillionMinorUnits: number,
): number => {
  assertLedgerUnits({ tokens, pricePerMillionMinorUnits });
  if (pricePerMillionMinorUnits === 0) {
    throw invalidCost("pricePerMillionMinorUnits must be positive");
  }
  const units = Number(
    (BigInt(tokens) * BigInt(pricePerMillionMinorUnits) +
      TOKENS_PER_PRICED_BLOCK -
      BigInt(1)) /
      TOKENS_PER_PRICED_BLOCK,
  );
  assertLedgerUnits({ units });
  return units;
};

/** Cost of a call's usage, or of its token caps for the worst case (WK-06). */
export const callCostUnits = (
  usage: ProviderUsage,
  prices: TokenPrices,
): number => {
  const units =
    tokenCostUnits(usage.inputTokens, prices.inputPricePerMillionMinorUnits) +
    tokenCostUnits(usage.outputTokens, prices.outputPricePerMillionMinorUnits);
  assertLedgerUnits({ units });
  return units;
};

export const snapshotModelPrice = (
  configuration: Pick<
    ModelConfiguration,
    | "priceVersion"
    | "inputPricePerMillionMinorUnits"
    | "outputPricePerMillionMinorUnits"
    | "modelCallTimeoutMs"
  >,
): Readonly<ModelPriceSnapshot> =>
  Object.freeze({
    providerPriceVersion: configuration.priceVersion,
    inputPricePerMillionMinorUnits:
      configuration.inputPricePerMillionMinorUnits,
    outputPricePerMillionMinorUnits:
      configuration.outputPricePerMillionMinorUnits,
    modelCallTimeoutMs: configuration.modelCallTimeoutMs,
  });
