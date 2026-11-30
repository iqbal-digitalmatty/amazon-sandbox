/**
 * Sales v1 getOrderMetrics, calculated from the orders stored in the sandbox.
 * Cancelled orders are ignored. An item without its own price is valued at the
 * current listing price.
 */
import { Api, Context } from "../database/Context.js";
import { getRegionPrimaryMarketplace } from "../marketplaceIds.js";
import type { OperationHandler } from "./operationTypes.js";
import { respond, respondError } from "./operationResponse.js";
import { listingPrice } from "./productLookup.js";

type Doc = Record<string, any>;
const MAX_BUCKETS = 2000;

/** Wall-clock fields of an instant in a time zone. */
function localParts(date: Date, timeZone: string) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(date);
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value);
  return { year: get("year"), month: get("month"), day: get("day"), hour: get("hour"), minute: get("minute"), second: get("second") };
}

function offsetMs(date: Date, timeZone: string): number {
  const p = localParts(date, timeZone);
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(date.getTime() / 1000) * 1000;
}

/** Start of the bucket after the one containing `date`. */
function nextBoundary(date: Date, granularity: string, timeZone: string, firstDayOfWeek: string): Date {
  if (granularity === "Hour") return new Date((Math.floor(date.getTime() / 3_600_000) + 1) * 3_600_000);
  const p = localParts(date, timeZone);
  let wall: number;
  if (granularity === "Day") wall = Date.UTC(p.year, p.month - 1, p.day + 1);
  else if (granularity === "Month") wall = Date.UTC(p.year, p.month, 1);
  else if (granularity === "Year") wall = Date.UTC(p.year + 1, 0, 1);
  else {
    const weekday = new Date(Date.UTC(p.year, p.month - 1, p.day)).getUTCDay();
    const first = firstDayOfWeek === "Sunday" ? 0 : 1;
    wall = Date.UTC(p.year, p.month - 1, p.day + (7 - ((weekday - first + 7) % 7)));
  }
  const guess = new Date(wall - offsetMs(new Date(wall), timeZone));
  return new Date(wall - offsetMs(guess, timeZone));
}

function isoInZone(date: Date, timeZone: string): string {
  const offset = Math.round(offsetMs(date, timeZone) / 60_000);
  const wall = new Date(date.getTime() + offset * 60_000).toISOString().slice(0, 16);
  const abs = Math.abs(offset);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${wall}${offset < 0 ? "-" : "+"}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
}

export const getOrderMetricsHandler: OperationHandler = (validationResult) => {
  const q = validationResult.queryParams as Record<string, any>;
  const marketplaceIds = ([] as string[]).concat(q.marketplaceIds);
  const granularity = String(q.granularity);
  const timeZone = String(q.granularityTimeZone ?? "UTC");
  const [start, end] = String(q.interval)
    .split("--")
    .map((value) => new Date(value));

  if (!start || !end || Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || start >= end) {
    return respondError(validationResult, 400, "interval must be '<start>--<end>' with ISO 8601 dates, start before end", "InvalidInput");
  }
  try {
    localParts(start, timeZone);
  } catch {
    return respondError(validationResult, 400, `Unknown granularityTimeZone '${timeZone}'`, "InvalidInput");
  }

  const lines: { at: number; orderId: string; units: number; value: number }[] = [];
  for (const order of Context.instance.engine.find(Api.ORDERS, {}) as Doc[]) {
    if (!marketplaceIds.includes(order.salesChannel?.marketplaceId)) continue;
    if (order.fulfillment?.fulfillmentStatus === "CANCELLED") continue;
    const channel = order.fulfillment?.fulfilledBy === "MERCHANT" ? "MFN" : "AFN";
    if (q.fulfillmentNetwork && q.fulfillmentNetwork !== channel) continue;
    for (const item of order.orderItems ?? []) {
      if (q.sku && item.product?.sellerSku !== q.sku) continue;
      if (q.asin && item.product?.asin !== q.asin) continue;
      const units = Number(item.quantityOrdered ?? 0);
      const unitPrice = Number(item.product?.price?.unitPrice?.amount ?? listingPrice(String(item.product?.sellerSku)));
      lines.push({ at: new Date(order.createdTime).getTime(), orderId: String(order.orderId), units, value: units * unitPrice });
    }
  }

  const { currency } = getRegionPrimaryMarketplace();
  const money = (amount: number) => ({ amount: amount.toFixed(2), currencyCode: currency });
  const payload: Doc[] = [];
  let from = start;
  while (from < end) {
    if (payload.length >= MAX_BUCKETS) return respondError(validationResult, 400, "interval is too long for this granularity", "InvalidInput");
    const boundary = granularity === "Total" ? end : nextBoundary(from, granularity, timeZone, String(q.firstDayOfWeek ?? "Monday"));
    const to = boundary < end ? boundary : end;
    const matched = lines.filter((line) => line.at >= from.getTime() && line.at < to.getTime());
    const unitCount = matched.reduce((sum, line) => sum + line.units, 0);
    const total = matched.reduce((sum, line) => sum + line.value, 0);
    payload.push({
      interval: `${isoInZone(from, timeZone)}--${isoInZone(to, timeZone)}`,
      unitCount,
      orderItemCount: matched.length,
      orderCount: new Set(matched.map((line) => line.orderId)).size,
      averageUnitPrice: money(unitCount ? total / unitCount : 0),
      totalSales: money(total),
    });
    from = to;
  }

  return respond(validationResult, 200, { payload });
};
