/**
 * Sellers v1. Values follow Amazon's static sandbox samples
 * (res/static-samples/sellers.json); the marketplace follows REGION.
 */
import * as fs from "node:fs";
import { getRegionPrimaryMarketplace } from "../marketplaceIds.js";
import type { OperationHandler } from "./operationTypes.js";
import { respond } from "./operationResponse.js";

function sample(operationId: string): any {
  const samples = JSON.parse(fs.readFileSync("./res/static-samples/sellers.json", "utf8"));
  return structuredClone(samples[operationId].responses["200"][0].response);
}

function applyRegion(participation: any): any {
  const { marketplaceId, currency } = getRegionPrimaryMarketplace();
  if (participation.marketplace.id === marketplaceId) return participation;
  Object.assign(participation.marketplace, { id: marketplaceId, defaultCurrencyCode: currency });
  return participation;
}

export const getMarketplaceParticipationsHandler: OperationHandler = (validationResult) => {
  const body = sample("getMarketplaceParticipations");
  body.payload = [applyRegion(body.payload[0])];
  return respond(validationResult, 200, body);
};

export const getAccountHandler: OperationHandler = (validationResult) => {
  const body = sample("getAccount");
  const participation = applyRegion(body.payload.marketplaceParticipationList[0]);
  // Amazon's sample omits two fields its own schema requires.
  participation.marketplace.defaultCurrencyCode ??= getRegionPrimaryMarketplace().currency;
  participation.marketplace.defaultLanguageCode ??= "en_US";
  body.payload.marketplaceParticipationList = [participation];
  return respond(validationResult, 200, body);
};
