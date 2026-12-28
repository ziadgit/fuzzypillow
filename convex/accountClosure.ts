import { ConvexError } from "convex/values";
import {
  ensureAccountClosureRecord,
  type CommunityMutationCtx,
} from "./communityModel";
import {
  IDENTITY_DENIALS,
  resolveIdentity,
  type DenialCode,
  type IdentityDataModel,
  type IdentityResolver,
} from "./identity";

type AccountClosure = IdentityDataModel["accountClosures"]["document"];

export type AccountClosureRequestResult = Pick<
  AccountClosure,
  "state" | "identityClosure"
>;

export class AccountClosureError extends ConvexError<{
  code: DenialCode;
  message: string;
}> {
  readonly code: DenialCode;

  constructor(code: DenialCode) {
    super({ code, message: "account closure is not authorized" });
    this.code = code;
  }
}

/**
 * Record that the resolved principal asked to close their account. The row
 * itself denies every later principal write; no content is removed here.
 *
 * This is the one principal write that skips the local-closure denial, so that
 * a repeated request returns the existing row instead of a generic denial.
 */
export const requestAccountClosure = async (
  ctx: CommunityMutationCtx,
  resolver: IdentityResolver,
  now: number,
): Promise<AccountClosureRequestResult> => {
  const identity = await resolveIdentity(ctx, resolver);
  if (identity.kind === "unauthenticated") {
    throw new AccountClosureError(IDENTITY_DENIALS.unauthenticated.code);
  }
  if (identity.accountState === "inactive") {
    throw new AccountClosureError(IDENTITY_DENIALS.accountInactive.code);
  }

  const { closureId } = await ensureAccountClosureRecord(
    ctx,
    identity.subjectId,
    now,
  );
  const closure = await ctx.db.get(
    "accountClosures",
    closureId as AccountClosure["_id"],
  );
  if (closure === null) throw new Error("the account closure row is missing");
  return { state: closure.state, identityClosure: closure.identityClosure };
};
