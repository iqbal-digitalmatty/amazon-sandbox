/** FBA Inbound Eligibility v1: eligible when the sandbox knows the ASIN. */
import { getRegionPrimaryMarketplace } from "../marketplaceIds.js";
import type { OperationHandler } from "./operationTypes.js";
import { respond, respondError } from "./operationResponse.js";
import { isKnownAsin } from "./productLookup.js";

export const getItemEligibilityPreviewHandler: OperationHandler = (validationResult) => {
  const { asin, program, marketplaceIds } = validationResult.queryParams as Record<string, any>;
  if (!isKnownAsin(String(asin))) return respondError(validationResult, 400, `ASIN '${String(asin)}' was not found`, "InvalidInput");
  const marketplaceId = ([] as string[]).concat(marketplaceIds ?? [])[0] ?? getRegionPrimaryMarketplace().marketplaceId;
  return respond(validationResult, 200, { payload: { asin, marketplaceId, program, isEligibleForProgram: true } });
};
