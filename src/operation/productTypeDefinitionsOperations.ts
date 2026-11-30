/**
 * Product Type Definitions and listing validation without Amazon credentials.
 * Active when LOCAL_PRODUCT_RULES=true; otherwise calls go to production as
 * before. The rules are a stand-in: real attribute names, representative
 * requirements.
 */
import { createHash } from "node:crypto";
import { Request, Response } from "express";
import { getRegionPrimaryMarketplace } from "../marketplaceIds.js";
import type { OperationHandler } from "./operationTypes.js";
import { respond, respondError } from "./operationResponse.js";
import { productionPassThroughHandler } from "./passThroughOperations.js";
import type { ListingIssue } from "./listingsItemModel.js";

export const localProductRules = (): boolean => process.env.LOCAL_PRODUCT_RULES === "true";

const PRODUCT_TYPES: Record<string, string> = { PRODUCT: "Product" };
const VERSION = { version: "local-1", latest: true, releaseCandidate: false };

type Entry = Record<string, unknown>;

const text = (e: Entry): boolean => typeof e.value === "string" && e.value.trim() !== "";
const measure = (m: unknown, units: string[]): boolean => {
  const x = m as { unit?: unknown; value?: unknown } | undefined;
  return !!x && units.includes(String(x.unit)) && typeof x.value === "number" && x.value > 0;
};

/**
 * Attribute names are Amazon's. Which ones a real category requires, and the
 * allowed values, come from its product type definition; this is a
 * representative set so callers cannot get away with name and brand only.
 */
const ATTRIBUTES: Record<string, { title: string; check: (e: Entry) => boolean }> = {
  item_name: { title: "Item name", check: text },
  brand: { title: "Brand", check: text },
  product_description: { title: "Description", check: text },
  bullet_point: { title: "Bullet points", check: text },
  manufacturer: { title: "Manufacturer", check: text },
  country_of_origin: { title: "Country of origin (2 letters)", check: (e) => /^[A-Z]{2}$/.test(String(e.value)) },
  condition_type: { title: "Condition", check: text },
  item_package_dimensions: {
    title: "Package dimensions",
    check: (e) => ["length", "width", "height"].every((k) => measure(e[k], ["centimeters", "inches"])),
  },
  item_package_weight: { title: "Package weight", check: (e) => measure(e, ["kilograms", "grams", "pounds", "ounces"]) },
  supplier_declared_dg_hz_regulation: { title: "Dangerous goods regulation", check: text },
  externally_assigned_product_identifier: {
    title: "UPC, EAN or GTIN",
    check: (e) => ["upc", "ean", "gtin"].includes(String(e.type)) && /^[0-9]{8,14}$/.test(String(e.value)),
  },
  supplier_declared_has_product_identifier_exemption: { title: "Barcode exemption", check: (e) => e.value === true },
  purchasable_offer: { title: "Offer and price", check: (e) => Array.isArray(e.our_price) && e.our_price.length > 0 },
  list_price: { title: "List price", check: (e) => typeof e.value === "number" && e.value > 0 },
  main_product_image_locator: { title: "Main image", check: (e) => /^https?:\/\//.test(String(e.media_location)) },
};

const PRODUCT_FACTS = [
  "item_name",
  "brand",
  "product_description",
  "bullet_point",
  "manufacturer",
  "country_of_origin",
  "condition_type",
  "item_package_dimensions",
  "item_package_weight",
  "supplier_declared_dg_hz_regulation",
];
/** One of these identifies the product. */
const IDENTIFIERS = ["externally_assigned_product_identifier", "supplier_declared_has_product_identifier_exemption", "merchant_suggested_asin"];

const requiredAttributes = (requirements: string): string[] => {
  if (requirements === "LISTING_OFFER_ONLY") return ["purchasable_offer"];
  if (requirements === "LISTING_PRODUCT_ONLY") return PRODUCT_FACTS;
  return [...PRODUCT_FACTS, "purchasable_offer"];
};

const schemaFor = (productType: string): string =>
  JSON.stringify({
    $schema: "https://json-schema.org/draft/2019-09/schema",
    title: `${productType} (local sandbox stand-in)`,
    type: "object",
    required: requiredAttributes("LISTING"),
    properties: Object.fromEntries(Object.entries(ATTRIBUTES).map(([name, a]) => [name, { type: "array", title: a.title }])),
  });

const issue = (name: string, message: string): ListingIssue =>
  ({ code: "90220", message, severity: "ERROR", attributeNames: [name] }) as unknown as ListingIssue;

/** Local stand-in for the synchronous part of Amazon's listing validation. */
export function validateListingLocally(body: { productType?: string; requirements?: string; attributes?: Record<string, unknown> }): ListingIssue[] {
  const requirements = body.requirements ?? "LISTING";
  const attributes = body.attributes ?? {};
  const present = (name: string): boolean => Array.isArray(attributes[name]) && (attributes[name] as unknown[]).length > 0;
  const issues = requiredAttributes(requirements)
    .filter((name) => !present(name))
    .map((name) => issue(name, `'${name}' is required but not supplied.`));
  if (requirements !== "LISTING_OFFER_ONLY" && !IDENTIFIERS.some(present)) {
    issues.push(issue(IDENTIFIERS[0], `Supply one of: ${IDENTIFIERS.join(", ")}.`));
  }
  for (const [name, attribute] of Object.entries(ATTRIBUTES)) {
    if (present(name) && !(attributes[name] as Entry[]).every((e) => attribute.check(e))) {
      issues.push(issue(name, `'${name}' has a missing or invalid value.`));
    }
  }
  return issues;
}

export const getDefinitionsProductTypeHandler: OperationHandler = (validationResult, request) => {
  if (!localProductRules()) return productionPassThroughHandler(validationResult, request);
  const productType = String(validationResult.pathParams.productType);
  if (!PRODUCT_TYPES[productType]) {
    return respondError(validationResult, 404, `Product type '${productType}' is not known locally`, "NotFound");
  }
  const query = validationResult.queryParams as Record<string, any>;
  const link = (name: string) => ({
    link: { resource: `http://${request.get("host") ?? "localhost:9001"}/sandbox-schemas/${name}`, verb: "GET" },
    checksum: createHash("md5").update(schemaFor(name)).digest("base64"),
  });
  return respond(validationResult, 200, {
    productType,
    displayName: PRODUCT_TYPES[productType],
    marketplaceIds: ([] as string[]).concat(query.marketplaceIds),
    locale: query.locale && query.locale !== "DEFAULT" ? query.locale : "en_US",
    requirements: query.requirements ?? "LISTING",
    requirementsEnforced: query.requirementsEnforced ?? "ENFORCED",
    productTypeVersion: VERSION,
    propertyGroups: {
      product_identity: { title: "Product identity", propertyNames: [...PRODUCT_FACTS, ...IDENTIFIERS] },
      offer: { title: "Offer", propertyNames: ["purchasable_offer", "list_price", "fulfillment_availability"] },
    },
    schema: link(productType),
  });
};

export const searchDefinitionsProductTypesHandler: OperationHandler = (validationResult, request) => {
  if (!localProductRules()) return productionPassThroughHandler(validationResult, request);
  const marketplaceIds = ([] as string[]).concat(
    (validationResult.queryParams as Record<string, any>).marketplaceIds ?? getRegionPrimaryMarketplace().marketplaceId,
  );
  return respond(validationResult, 200, {
    productTypes: Object.entries(PRODUCT_TYPES).map(([name, displayName]) => ({ name, displayName, marketplaceIds })),
    productTypeVersion: VERSION.version,
  });
};

export const downloadProductTypeSchema = (req: Request, res: Response): void => {
  const productType = String(req.params.productType);
  if (!PRODUCT_TYPES[productType]) {
    res.status(404).json({ errors: [{ code: "NotFound", message: "Schema not found" }] });
    return;
  }
  res.type("application/json").send(schemaFor(productType));
};
