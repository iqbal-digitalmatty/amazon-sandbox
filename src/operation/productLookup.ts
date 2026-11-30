import { Api, Context } from "../database/Context.js";

type Doc = Record<string, any>;

export interface Product {
  sku: string;
  asin: string;
  fnsku: string;
}

/** A product exists when a listing or an FBA inventory record carries its SKU. */
export function findProductBySku(sku: string): Product | undefined {
  const engine = Context.instance.engine;
  const inventory = engine.get(Api.INVENTORY, sku) as Doc | null;
  const listing = engine.find(Api.LISTINGS, { sku })[0] as Doc | undefined;
  if (!inventory && !listing) return undefined;
  return {
    sku,
    asin: String(inventory?.asin ?? listing?.asin ?? "B000000000"),
    fnsku: String(inventory?.fnSku ?? `X00${sku}`.replace(/[^A-Za-z0-9]/g, "").slice(0, 10).toUpperCase()),
  };
}

export function isKnownAsin(asin: string): boolean {
  const engine = Context.instance.engine;
  return (
    engine.get(Api.CATALOG, asin) !== null || engine.find(Api.LISTINGS, { asin }).length > 0 || engine.find(Api.INVENTORY, { asin }).length > 0
  );
}

/** Current selling price of a SKU, taken from its listing offer. */
export function listingPrice(sku: string): number {
  const listing = Context.instance.engine.find(Api.LISTINGS, { sku })[0] as Doc | undefined;
  return Number(listing?.attributes?.purchasable_offer?.[0]?.our_price?.[0]?.schedule?.[0]?.value_with_tax ?? 0);
}
