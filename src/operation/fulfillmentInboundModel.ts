/**
 * Stored shape of an inbound plan, and the one place that moves FBA inventory
 * when a shipment changes. One document per plan in Api.FULFILLMENT_INBOUND;
 * asynchronous operation records share the partition (`_type: "operation"`).
 */
import { randomUUID } from "node:crypto";
import { Api, Context } from "../database/Context.js";
import { findProductBySku } from "./productLookup.js";

export type Doc = Record<string, any>;

export const SHIPMENT_FLOW = [
  "UNCONFIRMED",
  "WORKING",
  "READY_TO_SHIP",
  "SHIPPED",
  "IN_TRANSIT",
  "DELIVERED",
  "CHECKED_IN",
  "RECEIVING",
  "CLOSED",
] as const;

/** Every Fulfillment Inbound id is 38 characters: a two letter prefix and a UUID. */
export const newId = (prefix: string): string => `${prefix}${randomUUID()}`;

export const newConfirmationId = (): string => `FBA${randomUUID().replace(/-/g, "").slice(0, 9).toUpperCase()}`;

export const now = (): string => new Date().toISOString();

export function loadPlans(): Doc[] {
  return (Context.instance.engine.find(Api.FULFILLMENT_INBOUND, { _type: "plan" }) as Doc[]).map((plan) => structuredClone(plan));
}

export function savePlan(plan: Doc): void {
  plan.lastUpdatedAt = now();
  const { _key: _ignored, ...doc } = plan;
  Context.instance.engine.put(Api.FULFILLMENT_INBOUND, String(plan.inboundPlanId), structuredClone(doc));
}

/** Records a completed asynchronous operation and returns its id. */
export function recordOperation(operation: string): string {
  const operationId = randomUUID();
  Context.instance.engine.put(Api.FULFILLMENT_INBOUND, operationId, {
    _type: "operation",
    operationId,
    operation,
    operationStatus: "SUCCESS",
    operationProblems: [],
  });
  return operationId;
}

/** Finds a shipment by its shipmentId or its FBA shipmentConfirmationId. */
export function findShipment(id: string): { plan: Doc; shipment: Doc } | undefined {
  for (const plan of loadPlans()) {
    const shipment = (plan.shipments as Doc[]).find((s) => s.shipmentId === id || s.shipmentConfirmationId === id);
    if (shipment) return { plan, shipment };
  }
  return undefined;
}

type Buckets = Record<"fulfillableQuantity" | "inboundWorkingQuantity" | "inboundShippedQuantity" | "inboundReceivingQuantity", number>;

/** Units of one SKU that a shipment currently contributes to each FBA inventory bucket. */
function contribution(status: string, quantity: number, received: number): Buckets {
  const buckets: Buckets = { fulfillableQuantity: 0, inboundWorkingQuantity: 0, inboundShippedQuantity: 0, inboundReceivingQuantity: 0 };
  if (status === "WORKING" || status === "READY_TO_SHIP") buckets.inboundWorkingQuantity = quantity;
  else if (status === "SHIPPED" || status === "IN_TRANSIT" || status === "DELIVERED") buckets.inboundShippedQuantity = quantity;
  else if (status === "CHECKED_IN" || status === "RECEIVING") {
    buckets.fulfillableQuantity = received;
    buckets.inboundReceivingQuantity = Math.max(0, quantity - received);
  } else if (status === "CLOSED") buckets.fulfillableQuantity = received;
  return buckets;
}

/**
 * Moves a shipment to a new status (and received quantities), applying only the
 * difference to FBA inventory so later sales are not overwritten.
 */
export function moveShipment(shipment: Doc, status: string, received: Record<string, number> = {}): void {
  const engine = Context.instance.engine;
  for (const item of shipment.items as Doc[]) {
    const sku = String(item.msku);
    const quantity = Number(item.quantity);
    const receivedAfter = received[sku] ?? Number(item.quantityReceived);
    const before = contribution(String(shipment.status), quantity, Number(item.quantityReceived));
    const after = contribution(status, quantity, receivedAfter);
    item.quantityReceived = receivedAfter;

    const product = findProductBySku(sku);
    const inventory = structuredClone(
      (engine.get(Api.INVENTORY, sku) as Doc | null) ?? {
        sellerSku: sku,
        fnSku: item.fnsku,
        asin: product?.asin ?? item.asin,
        condition: "NewItem",
        totalQuantity: 0,
      },
    ) as Doc;
    delete inventory._key;
    if (Object.keys(after).every((bucket) => after[bucket as keyof Buckets] === before[bucket as keyof Buckets])) continue;
    for (const bucket of Object.keys(after) as (keyof Buckets)[]) {
      const delta = after[bucket] - before[bucket];
      inventory[bucket] = Math.max(0, Number(inventory[bucket] ?? 0) + delta);
      inventory.totalQuantity = Math.max(0, Number(inventory.totalQuantity ?? 0) + delta);
    }
    inventory.lastUpdatedTime = now();
    engine.put(Api.INVENTORY, sku, inventory);
  }
  shipment.status = status;
  shipment.lastUpdatedAt = now();
}
