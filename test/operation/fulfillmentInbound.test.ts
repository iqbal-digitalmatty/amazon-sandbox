import { beforeEach, describe, expect, it } from "vitest";
import { Api, Context } from "../../src/database/Context.js";
import { moveShipment, type Doc } from "../../src/operation/fulfillmentInboundModel.js";
import { buildKey, OPERATIONS_REGISTRY } from "../../src/registry/operationRegistry.js";
import { VALIDATION_REGISTRY } from "../../src/validation/validationRegistry.js";
import * as fs from "node:fs";

const SKU = "SKU-1";
const stock = () => Context.instance.engine.get(Api.INVENTORY, SKU) as Doc;
const shipment = (): Doc => ({ status: "UNCONFIRMED", items: [{ msku: SKU, quantity: 140, quantityReceived: 0, fnsku: "X1" }] });

describe("new inbound, eligibility, sales and seller operations", () => {
  it("each has a handler and a validation pipeline", () => {
    const registry = JSON.parse(fs.readFileSync("res/generated/operationRegistry.json", "utf8")) as {
      operations: { apiName: string; apiVersion: string; operationId: string }[];
    };
    const ours = registry.operations.filter((o) => ["Fulfillment Inbound", "FBA Inbound Eligibility", "Sales", "Sellers"].includes(o.apiName));
    expect(ours).toHaveLength(32);
    for (const o of ours) {
      const key = buildKey(o.apiName, o.apiVersion, o.operationId);
      expect(OPERATIONS_REGISTRY.get(key), key).toBeDefined();
      expect(VALIDATION_REGISTRY.get(key), key).toBeDefined();
    }
  });
});

describe("moveShipment", () => {
  beforeEach(() => {
    Context.reset();
    Context.instance.engine.put(Api.INVENTORY, SKU, { sellerSku: SKU, fulfillableQuantity: 5, totalQuantity: 5 }, { silent: true });
  });

  it("moves units through the inbound buckets and records what arrived", () => {
    const s = shipment();
    moveShipment(s, "WORKING");
    expect(stock()).toMatchObject({ inboundWorkingQuantity: 140, fulfillableQuantity: 5, totalQuantity: 145 });
    moveShipment(s, "IN_TRANSIT");
    expect(stock()).toMatchObject({ inboundWorkingQuantity: 0, inboundShippedQuantity: 140, totalQuantity: 145 });
    moveShipment(s, "RECEIVING", { [SKU]: 100 });
    expect(stock()).toMatchObject({ inboundShippedQuantity: 0, inboundReceivingQuantity: 40, fulfillableQuantity: 105, totalQuantity: 145 });
    moveShipment(s, "CLOSED", { [SKU]: 138 });
    expect(stock()).toMatchObject({ inboundReceivingQuantity: 0, fulfillableQuantity: 143, totalQuantity: 143 });
  });

  it("keeps sales made while units are being received", () => {
    const s = shipment();
    moveShipment(s, "RECEIVING", { [SKU]: 100 });
    Context.instance.engine.put(Api.INVENTORY, SKU, { ...stock(), fulfillableQuantity: 55, totalQuantity: 95 }, { silent: true });
    moveShipment(s, "CLOSED", { [SKU]: 140 });
    expect(stock().fulfillableQuantity).toBe(95);
  });

  it("returns the units when the shipment is cancelled", () => {
    const s = shipment();
    moveShipment(s, "WORKING");
    moveShipment(s, "CANCELLED");
    expect(stock()).toMatchObject({ inboundWorkingQuantity: 0, totalQuantity: 5 });
  });
});
