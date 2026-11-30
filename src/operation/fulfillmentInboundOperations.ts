/**
 * Fulfillment Inbound v2024-03-20 (plus three v0 reads), handled locally.
 *
 * Request and response shapes follow Amazon's models; Amazon's static sandbox
 * samples are in res/static-samples/. Flow:
 *   createInboundPlan → packing option → packing information → placement option
 *   → transportation + delivery window → tracking → receiving.
 *
 * Simplifications compared with Amazon: operations finish immediately, there is
 * one packing option, one placement option and one shipment per plan, no fees,
 * and only "use your own carrier" transport. Rule violations are returned as a
 * 400 on the call itself rather than as a FAILED operation.
 */
import { Paginator } from "../service/Paginator.js";
import type { UnifiedValidationPass } from "../validation/validationTypes.js";
import type { OperationContext, OperationHandler } from "./operationTypes.js";
import { respond, respondError } from "./operationResponse.js";
import { findProductBySku } from "./productLookup.js";
import {
  type Doc,
  findShipment,
  loadPlans,
  moveShipment,
  newConfirmationId,
  newId,
  now,
  recordOperation,
  savePlan,
  SHIPMENT_FLOW,
} from "./fulfillmentInboundModel.js";

const paginator = new Paginator({ defaultPageSize: 10, maxPageSize: 1000 });
const DAY = 86_400_000;
/** Sea transit used to propose delivery windows. */
const SEA_TRANSIT_DAYS = 75;

const WAREHOUSE = {
  name: "Amazon Fulfillment Center ONT8 (sandbox)",
  addressLine1: "24300 Nandina Ave",
  city: "Moreno Valley",
  stateOrProvinceCode: "CA",
  postalCode: "92551",
  countryCode: "US",
};
/** Warehouses an Amazon-optimized split sends to, west to east. */
const WAREHOUSES: { warehouseId: string; address: Doc }[] = [
  { warehouseId: "ONT8", address: WAREHOUSE },
  {
    warehouseId: "FTW1",
    address: { name: "Amazon Fulfillment Center FTW1 (sandbox)", addressLine1: "33333 LBJ Fwy", city: "Dallas", stateOrProvinceCode: "TX", postalCode: "75241", countryCode: "US" },
  },
  {
    warehouseId: "AVP1",
    address: { name: "Amazon Fulfillment Center AVP1 (sandbox)", addressLine1: "550 Oak Ridge Rd", city: "Hazleton", stateOrProvinceCode: "PA", postalCode: "18202", countryCode: "US" },
  },
];
/**
 * Illustrative single-destination placement fee per unit. Amazon's real fee depends on
 * size, weight and region; an Amazon-optimized split has none.
 */
const SINGLE_DESTINATION_FEE_PER_UNIT = 0.27;
/** Placement and packing offers stay valid this long, then must be generated again. */
const OFFER_VALID_DAYS = 3;
/** Delivery windows: 7 days long for a domestic shipment, 14 for an international one. */
const windowDays = (plan: Doc): number => ((plan.sourceAddress as Doc)?.countryCode === "US" ? 7 : 14);
const isInternational = (plan: Doc): boolean => (plan.sourceAddress as Doc)?.countryCode !== "US";

/** A rule violation; turned into an error response by `handle`. */
class Rejected extends Error {
  constructor(
    message: string,
    readonly statusCode = 400,
  ) {
    super(message);
  }
}

function must<T>(value: T | undefined | null, message: string, statusCode = 400): T {
  if (value === undefined || value === null) throw new Rejected(message, statusCode);
  return value;
}

function ensure(condition: boolean, message: string): void {
  if (!condition) throw new Rejected(message);
}

function handle(logic: (vr: UnifiedValidationPass, body: Doc) => Promise<OperationContext>): OperationHandler {
  return async (validationResult, request) => {
    try {
      return await logic(validationResult, (request.body ?? {}) as Doc);
    } catch (error) {
      if (!(error instanceof Rejected)) throw error;
      return respondError(validationResult, error.statusCode, error.message, error.statusCode === 404 ? "NotFound" : "BadRequest");
    }
  };
}

/** The plan resolved by the validation pipeline, as a private copy. */
const planOf = (vr: UnifiedValidationPass): Doc => structuredClone(vr.resolvedEntities.plan) as Doc;

function activePlan(vr: UnifiedValidationPass): Doc {
  const plan = planOf(vr);
  ensure(plan.status === "ACTIVE", `Inbound plan is ${String(plan.status)} and can no longer be changed`);
  return plan;
}

function shipmentOf(plan: Doc, shipmentId: unknown): Doc {
  return must(
    (plan.shipments as Doc[]).find((s) => s.shipmentId === shipmentId),
    `Shipment '${String(shipmentId)}' was not found in this inbound plan`,
    404,
  );
}

function page(vr: UnifiedValidationPass, key: string, items: unknown[]): Promise<OperationContext> {
  const query = vr.queryParams as Record<string, any>;
  const result = paginator.paginate(items, { pageSize: query.pageSize, pageToken: query.paginationToken });
  return respond(vr, 200, { [key]: result.page, ...(result.nextToken ? { pagination: { nextToken: result.nextToken } } : {}) });
}

/** Saves the plan and answers 202 with the id of the finished operation. */
function accepted(vr: UnifiedValidationPass, plan: Doc, extra: Doc = {}): Promise<OperationContext> {
  savePlan(plan);
  return respond(vr, 202, { ...extra, operationId: recordOperation(vr.operationId) });
}

const publicItem = (item: Doc): Doc => ({
  msku: item.msku,
  asin: item.asin,
  fnsku: item.fnsku,
  quantity: item.quantity,
  labelOwner: item.labelOwner,
  prepInstructions: [],
  ...(item.expiration ? { expiration: item.expiration } : {}),
  ...(item.manufacturingLotCode ? { manufacturingLotCode: item.manufacturingLotCode } : {}),
});

const planSummary = (plan: Doc): Doc => ({
  inboundPlanId: plan.inboundPlanId,
  name: plan.name,
  status: plan.status,
  createdAt: plan.createdAt,
  lastUpdatedAt: plan.lastUpdatedAt,
  marketplaceIds: plan.marketplaceIds,
  sourceAddress: plan.sourceAddress,
});

// --- Inbound plans ---

export const createInboundPlanHandler = handle((vr, body) => {
  const seen = new Set<string>();
  const items = (body.items as Doc[]).map((item) => {
    const sku = String(item.msku);
    ensure(!seen.has(sku), `msku '${sku}' is listed more than once`);
    seen.add(sku);
    const product = must(findProductBySku(sku), `msku '${sku}' is not a product in this seller account. Add its listing first.`);
    return { ...item, asin: product.asin, fnsku: product.fnsku };
  });
  ensure(items.length > 0, "At least one item is required");

  const createdAt = now();
  const plan: Doc = {
    _type: "plan",
    inboundPlanId: newId("wf"),
    name: body.name ?? `FBA (${createdAt.slice(0, 10)})`,
    status: "ACTIVE",
    createdAt,
    marketplaceIds: body.destinationMarketplaces,
    sourceAddress: body.sourceAddress,
    items,
    packingOptions: [],
    boxes: [],
    placementOptions: [],
    shipments: [],
    transportationOptions: [],
  };
  return accepted(vr, plan, { inboundPlanId: plan.inboundPlanId });
});

export const listInboundPlansHandler = handle((vr) => {
  const query = vr.queryParams as Record<string, any>;
  const field = query.sortBy === "CREATION_TIME" ? "createdAt" : "lastUpdatedAt";
  const direction = query.sortOrder === "ASC" ? 1 : -1;
  const plans = loadPlans()
    .filter((plan) => !query.status || plan.status === query.status)
    .sort((a, b) => direction * String(a[field]).localeCompare(String(b[field])));
  return page(vr, "inboundPlans", plans.map(planSummary));
});

export const getInboundPlanHandler = handle((vr) => {
  const plan = planOf(vr);
  return respond(vr, 200, {
    ...planSummary(plan),
    packingOptions: (plan.packingOptions as Doc[]).map(({ packingOptionId, status }) => ({ packingOptionId, status })),
    placementOptions: (plan.placementOptions as Doc[]).map(({ placementOptionId, status }) => ({ placementOptionId, status })),
    shipments: (plan.shipments as Doc[]).map(({ shipmentId, status }) => ({ shipmentId, status })),
  });
});

export const cancelInboundPlanHandler = handle((vr) => {
  const plan = activePlan(vr);
  const shipments = plan.shipments as Doc[];
  const gone = SHIPMENT_FLOW.indexOf("SHIPPED");
  ensure(
    !shipments.some((s) => SHIPMENT_FLOW.indexOf(s.status) >= gone),
    "A shipment of this plan has already shipped, so the plan cannot be cancelled",
  );
  for (const shipment of shipments) moveShipment(shipment, "CANCELLED");
  plan.status = "VOIDED";
  return accepted(vr, plan);
});

export const listInboundPlanItemsHandler = handle((vr) => page(vr, "items", (planOf(vr).items as Doc[]).map(publicItem)));

// --- Packing ---

export const generatePackingOptionsHandler = handle((vr) => {
  const plan = activePlan(vr);
  if (plan.packingOptions.length === 0) {
    plan.packingOptions = [
      {
        packingOptionId: newId("po"),
        packingGroups: [newId("pg")],
        status: "OFFERED",
        fees: [],
        discounts: [],
        supportedShippingConfigurations: [{ shippingSolution: "USE_YOUR_OWN_CARRIER", shippingMode: "OCEAN_LCL" }],
        supportedConfigurations: [
          {
            boxPackingMethods: ["BOX_CONTENT_PROVIDED"],
            shippingRequirements: [{ solution: "USE_YOUR_OWN_CARRIER", modes: ["OCEAN_LCL", "OCEAN_FCL", "GROUND_SMALL_PARCEL"] }],
          },
        ],
      },
    ];
  }
  return accepted(vr, plan);
});

export const listPackingOptionsHandler = handle((vr) => page(vr, "packingOptions", planOf(vr).packingOptions));

export const confirmPackingOptionHandler = handle((vr) => {
  const plan = activePlan(vr);
  const option = must(
    (plan.packingOptions as Doc[]).find((o) => o.packingOptionId === vr.pathParams.packingOptionId),
    "Packing option was not found. Call generatePackingOptions first.",
    404,
  );
  option.status = "ACCEPTED";
  return accepted(vr, plan);
});

function packingGroup(plan: Doc, packingGroupId: unknown): void {
  must(
    (plan.packingOptions as Doc[]).find((o) => (o.packingGroups as string[]).includes(String(packingGroupId))),
    `Packing group '${String(packingGroupId)}' was not found`,
    404,
  );
}

export const listPackingGroupItemsHandler = handle((vr) => {
  const plan = planOf(vr);
  packingGroup(plan, vr.pathParams.packingGroupId);
  return page(vr, "items", (plan.items as Doc[]).map(publicItem));
});

export const setPackingInformationHandler = handle((vr, body) => {
  const plan = activePlan(vr);
  ensure(
    (plan.packingOptions as Doc[]).some((o) => o.status === "ACCEPTED"),
    "Confirm a packing option before setting packing information",
  );
  ensure(plan.placementOptions.length === 0, "Packing information cannot change after placement options are generated");

  const boxes: Doc[] = [];
  const packed = new Map<string, number>();
  for (const grouping of body.packageGroupings as Doc[]) {
    if (grouping.packingGroupId) packingGroup(plan, grouping.packingGroupId);
    for (const box of grouping.boxes as Doc[]) {
      const contents = ((box.items ?? []) as Doc[]).map((item) => {
        const planned = must(
          (plan.items as Doc[]).find((i) => i.msku === item.msku),
          `msku '${String(item.msku)}' in a box is not part of this inbound plan`,
        );
        packed.set(planned.msku, (packed.get(planned.msku) ?? 0) + Number(item.quantity) * Number(box.quantity));
        return publicItem({ ...planned, quantity: item.quantity });
      });
      boxes.push({
        packageId: newId("bx"),
        boxId: `BOX${String(boxes.length + 1).padStart(6, "0")}`,
        quantity: box.quantity,
        weight: box.weight,
        dimensions: box.dimensions,
        contentInformationSource: box.contentInformationSource,
        items: contents,
      });
    }
  }

  const contentGiven = boxes.every((box) => box.contentInformationSource === "BOX_CONTENT_PROVIDED");
  if (contentGiven) {
    for (const item of plan.items as Doc[]) {
      const inBoxes = packed.get(item.msku) ?? 0;
      ensure(
        inBoxes === item.quantity,
        `Boxes hold ${String(inBoxes)} units of '${String(item.msku)}' but the plan has ${String(item.quantity)}. Items quantity is per box; box quantity is the number of identical boxes.`,
      );
    }
  }
  plan.boxes = boxes;
  return accepted(vr, plan);
});

export const listInboundPlanBoxesHandler = handle((vr) =>
  page(vr, "boxes", (planOf(vr).boxes as Doc[]).map(({ shipmentId: _s, ...box }) => box)),
);

// --- Placement ---

/** One entry per physical carton: the index of its box line (a line holds `quantity` identical cartons). */
const cartonsOf = (plan: Doc): number[] =>
  (plan.boxes as Doc[]).flatMap((box, index) => Array.from({ length: Number(box.quantity) }, () => index));

/** A shipment of the given cartons for one placement option. */
function newShipment(plan: Doc, placementOptionId: string, part: number, where: { warehouseId: string; address: Doc }, cartons: number[]): Doc {
  const units = new Map<string, number>();
  for (const index of cartons) {
    for (const item of ((plan.boxes as Doc[])[index].items ?? []) as Doc[]) {
      units.set(item.msku, (units.get(item.msku) ?? 0) + Number(item.quantity));
    }
  }
  return {
    shipmentId: newId("sh"),
    placementOptionId,
    name: `${String(plan.name)}-${String(part)}`,
    status: "UNCONFIRMED",
    source: { sourceType: "SELLER_FACILITY", address: plan.sourceAddress },
    destination: { destinationType: "AMAZON_WAREHOUSE", warehouseId: where.warehouseId, address: where.address },
    items: (plan.items as Doc[])
      .filter((item) => units.has(item.msku))
      .map((item) => ({ ...item, quantity: units.get(item.msku), quantityReceived: 0 })),
    cartons,
    deliveryWindowOptions: [],
  };
}

/**
 * Like Amazon's US workflow for standard-size items: an Amazon-optimized split across up
 * to three warehouses with no placement fee, and a single destination that pays the
 * inbound placement fee per unit. A plan whose box groups can't be split (one group)
 * gets only the single destination.
 */
export const generatePlacementOptionsHandler = handle((vr) => {
  const plan = activePlan(vr);
  ensure(plan.boxes.length > 0, "Set packing information before generating placement options");
  ensure(!(plan.placementOptions as Doc[]).some((o) => o.status === "ACCEPTED"), "A placement option is already confirmed");
  const expiration = new Date(Date.now() + OFFER_VALID_DAYS * DAY).toISOString();
  const cartons = cartonsOf(plan);
  const units = (plan.items as Doc[]).reduce((sum, item) => sum + Number(item.quantity), 0);
  const options: Doc[] = [];
  const shipments: Doc[] = [];

  const splitInto = Math.min(WAREHOUSES.length, cartons.length);
  if (splitInto > 1) {
    const placementOptionId = newId("pl");
    const parts = WAREHOUSES.slice(0, splitInto).map((where, part) =>
      newShipment(plan, placementOptionId, part + 1, where, cartons.filter((_, n) => n % splitInto === part)),
    );
    shipments.push(...parts);
    options.push({ placementOptionId, shipmentIds: parts.map((p) => p.shipmentId), status: "OFFERED", fees: [], discounts: [], expiration });
  }
  const placementOptionId = newId("pl");
  const single = newShipment(plan, placementOptionId, 1, WAREHOUSES[0], cartons);
  shipments.push(single);
  options.push({
    placementOptionId,
    shipmentIds: [single.shipmentId],
    status: "OFFERED",
    fees: [
      {
        type: "FEE",
        target: "Placement Services",
        description: "Inbound placement service fee (single destination)",
        value: { code: "USD", amount: Math.round(units * SINGLE_DESTINATION_FEE_PER_UNIT * 100) / 100 },
      },
    ],
    discounts: [],
    expiration,
  });
  // Generating again replaces the earlier offers, as Amazon does.
  plan.placementOptions = options;
  plan.shipments = shipments;
  plan.transportationOptions = [];
  return accepted(vr, plan);
});

export const listPlacementOptionsHandler = handle((vr) => {
  const plan = planOf(vr);
  const nowMs = Date.now();
  return page(
    vr,
    "placementOptions",
    (plan.placementOptions as Doc[]).map((o) =>
      o.status === "OFFERED" && o.expiration && Date.parse(o.expiration) < nowMs ? { ...o, status: "EXPIRED" } : o,
    ),
  );
});

export const confirmPlacementOptionHandler = handle((vr) => {
  const plan = activePlan(vr);
  const option = must(
    (plan.placementOptions as Doc[]).find((o) => o.placementOptionId === vr.pathParams.placementOptionId),
    "Placement option was not found. Call generatePlacementOptions first.",
    404,
  );
  ensure(!(plan.placementOptions as Doc[]).some((o) => o.status === "ACCEPTED"), "A placement option has already been confirmed");
  ensure(!option.expiration || Date.parse(option.expiration) >= Date.now(), "The placement option has expired. Call generatePlacementOptions again.");
  for (const other of plan.placementOptions as Doc[]) other.status = other === option ? "ACCEPTED" : "EXPIRED";
  // Only the chosen option's shipments go on; the others are dropped.
  plan.shipments = (plan.shipments as Doc[]).filter((s) => s.placementOptionId === option.placementOptionId);
  // Once a shipment is confirmed every physical carton gets its own box id.
  const boxes: Doc[] = [];
  for (const shipment of plan.shipments as Doc[]) {
    shipment.shipmentConfirmationId = newConfirmationId();
    shipment.amazonReferenceId = shipment.shipmentConfirmationId.slice(3);
    moveShipment(shipment, "WORKING");
    let carton = 0;
    for (const index of (shipment.cartons as number[] | undefined) ?? cartonsOf(plan)) {
      boxes.push({
        ...(plan.boxes as Doc[])[index],
        shipmentId: shipment.shipmentId,
        packageId: newId("pk"),
        boxId: `${String(shipment.shipmentConfirmationId)}U${String(++carton).padStart(6, "0")}`,
        quantity: 1,
      });
    }
  }
  plan.boxes = boxes;
  return accepted(vr, plan);
});

// --- Transportation and delivery windows ---

export const generateTransportationOptionsHandler = handle((vr, body) => {
  const plan = activePlan(vr);
  const placement = must(
    (plan.placementOptions as Doc[]).find((o) => o.placementOptionId === body.placementOptionId),
    "placementOptionId was not found in this inbound plan",
  );
  ensure(!(plan.shipments as Doc[]).some((s) => s.selectedTransportationOptionId), "Transportation is already confirmed for this plan");

  for (const config of body.shipmentTransportationConfigurations as Doc[]) {
    ensure(placement.shipmentIds.includes(config.shipmentId), `Shipment '${String(config.shipmentId)}' is not part of the placement option`);
    const shipment = shipmentOf(plan, config.shipmentId);
    shipment.dates = { readyToShipWindow: { start: config.readyToShipWindow.start, end: config.readyToShipWindow.start } };
    if (config.contactInformation) shipment.contactInformation = config.contactInformation;
    plan.transportationOptions = (plan.transportationOptions as Doc[]).filter((o) => o.shipmentId !== config.shipmentId);
    // From abroad the seller's own forwarder carries the goods by sea or air; Amazon's
    // partnered carriers only collect inside the US, where they also quote a price.
    const ownModes = isInternational(plan) ? ["OCEAN_LCL", "OCEAN_FCL", "AIR_SMALL_PARCEL"] : ["GROUND_SMALL_PARCEL", "FREIGHT_LTL"];
    for (const shippingMode of ownModes) {
      plan.transportationOptions.push({
        transportationOptionId: newId("to"),
        shipmentId: config.shipmentId,
        shippingMode,
        shippingSolution: "USE_YOUR_OWN_CARRIER",
        carrier: { name: "Other", alphaCode: "OTHR" },
        preconditions: ["CONFIRMED_DELIVERY_WINDOW"],
      });
    }
    if (!isInternational(plan)) {
      const cartons = (shipment.cartons ?? []).length;
      plan.transportationOptions.push({
        transportationOptionId: newId("to"),
        shipmentId: config.shipmentId,
        shippingMode: "GROUND_SMALL_PARCEL",
        shippingSolution: "AMAZON_PARTNERED_CARRIER",
        carrier: { name: "United Parcel Service Inc.", alphaCode: "UPSN" },
        quote: { cost: { code: "USD", amount: Math.round(Math.max(1, cartons) * 9.5 * 100) / 100 }, expiration: new Date(Date.now() + DAY).toISOString() },
        preconditions: [],
      });
    }
  }
  return accepted(vr, plan);
});

export const listTransportationOptionsHandler = handle((vr) => {
  const plan = planOf(vr);
  const { shipmentId, placementOptionId } = vr.queryParams as Record<string, any>;
  const ofPlacement = (plan.shipments as Doc[]).filter((s) => s.placementOptionId === placementOptionId).map((s) => s.shipmentId);
  return page(
    vr,
    "transportationOptions",
    (plan.transportationOptions as Doc[]).filter(
      (o) => (!shipmentId || o.shipmentId === shipmentId) && (!placementOptionId || ofPlacement.includes(o.shipmentId)),
    ),
  );
});

export const generateDeliveryWindowOptionsHandler = handle((vr) => {
  const plan = activePlan(vr);
  const shipment = shipmentOf(plan, vr.pathParams.shipmentId);
  if (shipment.deliveryWindowOptions.length === 0) {
    const readyAt = Date.parse(shipment.dates?.readyToShipWindow?.start ?? now());
    const transit = isInternational(plan) ? SEA_TRANSIT_DAYS : 5;
    const first = (Number.isNaN(readyAt) ? Date.now() : readyAt) + transit * DAY;
    const length = windowDays(plan);
    // Consecutive windows; Amazon marks busy weeks CONGESTED, blocks some and discounts others.
    const availability = ["AVAILABLE", "CONGESTED", "AVAILABLE", "BLOCKED", "DISCOUNTED"];
    shipment.deliveryWindowOptions = availability.map((availabilityType, n) => ({
      deliveryWindowOptionId: newId("dw"),
      startDate: new Date(first + n * 7 * DAY).toISOString(),
      endDate: new Date(first + (n * 7 + length) * DAY).toISOString(),
      availabilityType,
      ...(availabilityType === "DISCOUNTED"
        ? { discounts: [{ type: "DISCOUNT", target: "Fulfillment Fee Discount", description: "Off-peak delivery", value: { code: "USD", amount: 15 } }] }
        : {}),
      validUntil: new Date(Date.now() + 7 * DAY).toISOString(),
    }));
  }
  return accepted(vr, plan);
});

export const listDeliveryWindowOptionsHandler = handle((vr) =>
  page(vr, "deliveryWindowOptions", shipmentOf(planOf(vr), vr.pathParams.shipmentId).deliveryWindowOptions),
);

export const confirmDeliveryWindowOptionsHandler = handle((vr) => {
  const plan = activePlan(vr);
  const shipment = shipmentOf(plan, vr.pathParams.shipmentId);
  ensure(shipment.status !== "UNCONFIRMED", "Confirm the placement option first");
  const window = must(
    (shipment.deliveryWindowOptions as Doc[]).find((w) => w.deliveryWindowOptionId === vr.pathParams.deliveryWindowOptionId),
    "Delivery window option was not found. Call generateDeliveryWindowOptions first.",
    404,
  );
  const { validUntil, ...selected } = window;
  shipment.selectedDeliveryWindow = { ...selected, editableUntil: validUntil };
  return accepted(vr, plan);
});

export const confirmTransportationOptionsHandler = handle((vr, body) => {
  const plan = activePlan(vr);
  const selections = (body.transportationSelections as Doc[]).map((selection) => {
    const shipment = shipmentOf(plan, selection.shipmentId);
    ensure(shipment.status !== "UNCONFIRMED", "Confirm the placement option first");
    ensure(!shipment.selectedTransportationOptionId, "Transportation is already confirmed for this shipment");
    must(
      (plan.transportationOptions as Doc[]).find(
        (o) => o.transportationOptionId === selection.transportationOptionId && o.shipmentId === selection.shipmentId,
      ),
      "transportationOptionId was not found for this shipment",
    );
    ensure(Boolean(shipment.selectedDeliveryWindow), "Confirm a delivery window first (precondition CONFIRMED_DELIVERY_WINDOW)");
    return { shipment, selection };
  });

  for (const { shipment, selection } of selections) {
    shipment.selectedTransportationOptionId = selection.transportationOptionId;
    if (selection.contactInformation) shipment.contactInformation = selection.contactInformation;
    moveShipment(shipment, "READY_TO_SHIP");
  }
  return accepted(vr, plan);
});

// --- Shipments and tracking ---

export const getShipmentHandler = handle((vr) => {
  const { items: _items, deliveryWindowOptions: _windows, cartons: _cartons, lastUpdatedAt: _updated, ...shipment } = shipmentOf(planOf(vr), vr.pathParams.shipmentId);
  return respond(vr, 200, shipment);
});

export const listShipmentItemsHandler = handle((vr) =>
  page(vr, "items", (shipmentOf(planOf(vr), vr.pathParams.shipmentId).items as Doc[]).map(publicItem)),
);

export const listShipmentBoxesHandler = handle((vr) => {
  const plan = planOf(vr);
  const shipment = shipmentOf(plan, vr.pathParams.shipmentId);
  const boxes = plan.boxes as Doc[];
  // Plans confirmed before boxes were tied to a shipment list every box.
  const own = boxes.some((box) => box.shipmentId) ? boxes.filter((box) => box.shipmentId === shipment.shipmentId) : boxes;
  return page(vr, "boxes", own.map(({ shipmentId: _s, ...box }) => box));
});

export const updateShipmentTrackingDetailsHandler = handle((vr, body) => {
  const plan = planOf(vr);
  ensure(plan.status !== "VOIDED", "The inbound plan is cancelled");
  const shipment = shipmentOf(plan, vr.pathParams.shipmentId);
  ensure(Boolean(shipment.selectedTransportationOptionId), "Confirm transportation before adding tracking details");
  ensure(shipment.status !== "CLOSED", "The shipment is closed");
  const { ltlTrackingDetail, spdTrackingDetail } = body.trackingDetails as Doc;
  ensure(Boolean(ltlTrackingDetail ?? spdTrackingDetail), "Provide ltlTrackingDetail or spdTrackingDetail");
  for (const item of (spdTrackingDetail?.spdTrackingItems ?? []) as Doc[]) {
    must(
      (plan.boxes as Doc[]).find((box) => box.boxId === item.boxId),
      `boxId '${String(item.boxId)}' is not a box of this shipment`,
    );
  }
  shipment.trackingDetails = { ...(ltlTrackingDetail ? { ltlTrackingDetail } : {}), ...(spdTrackingDetail ? { spdTrackingDetail } : {}) };
  return accepted(vr, plan);
});

export const getInboundOperationStatusHandler = handle((vr) => {
  const { _type: _t, _key: _k, ...operation } = vr.resolvedEntities.operation as Doc;
  return respond(vr, 200, operation);
});

// --- v0 reads (received quantities and labels have no 2024-03-20 equivalent) ---

const v0Info = (plan: Doc, shipment: Doc): Doc => {
  const from = plan.sourceAddress as Doc;
  return {
    ShipmentId: shipment.shipmentConfirmationId,
    ShipmentName: shipment.name,
    ShipFromAddress: {
      Name: from.name,
      AddressLine1: from.addressLine1,
      City: from.city,
      StateOrProvinceCode: from.stateOrProvinceCode ?? "",
      CountryCode: from.countryCode,
      PostalCode: from.postalCode,
    },
    DestinationFulfillmentCenterId: shipment.destination.warehouseId,
    ShipmentStatus: shipment.status,
    AreCasesRequired: false,
  };
};

export const getShipmentsV0Handler = handle((vr) => {
  const query = vr.queryParams as Record<string, any>;
  const statuses = ([] as string[]).concat(query.ShipmentStatusList ?? []);
  const ids = ([] as string[]).concat(query.ShipmentIdList ?? []);
  const after = query.LastUpdatedAfter ? new Date(query.LastUpdatedAfter).getTime() : -Infinity;
  const before = query.LastUpdatedBefore ? new Date(query.LastUpdatedBefore).getTime() : Infinity;
  const data = loadPlans().flatMap((plan) =>
    (plan.shipments as Doc[])
      .filter((shipment) => {
        const updated = new Date(shipment.lastUpdatedAt ?? plan.lastUpdatedAt).getTime();
        return (
          shipment.shipmentConfirmationId &&
          (statuses.length === 0 || statuses.includes(shipment.status)) &&
          (ids.length === 0 || ids.includes(shipment.shipmentConfirmationId)) &&
          updated >= after &&
          updated <= before
        );
      })
      .map((shipment) => v0Info(plan, shipment)),
  );
  return respond(vr, 200, { payload: { ShipmentData: data } });
});

const confirmedShipment = (vr: UnifiedValidationPass) =>
  must(findShipment(String(vr.pathParams.shipmentId)), `Shipment '${String(vr.pathParams.shipmentId)}' was not found`, 404);

export const getShipmentItemsByShipmentIdHandler = handle((vr) => {
  const { shipment } = confirmedShipment(vr);
  return respond(vr, 200, {
    payload: {
      ItemData: (shipment.items as Doc[]).map((item) => ({
        ShipmentId: shipment.shipmentConfirmationId,
        SellerSKU: item.msku,
        FulfillmentNetworkSKU: item.fnsku,
        QuantityShipped: item.quantity,
        QuantityReceived: item.quantityReceived,
      })),
    },
  });
});

export const getLabelsHandler: OperationHandler = (validationResult, request) =>
  handle((vr) => {
    const { plan, shipment } = confirmedShipment(vr);
    const wanted = ([] as string[]).concat((vr.queryParams as Record<string, any>).PackageLabelsToPrint ?? []);
    for (const boxId of wanted) {
      must(
        (plan.boxes as Doc[]).find((box) => box.boxId === boxId),
        `'${boxId}' is not a box of this shipment`,
      );
    }
    const host = request.get("host") ?? `localhost:${process.env.PORT ?? "9001"}`;
    const query = wanted.length > 0 ? `?boxes=${wanted.join(",")}` : "";
    return respond(vr, 200, { payload: { DownloadURL: `http://${host}/inbound/labels/${String(shipment.shipmentConfirmationId)}${query}` } });
  })(validationResult, request);

// --- listPrepDetails ---
/** Every sandbox item needs no prep, so its prep owner must be NONE. */
export const listPrepDetailsHandler = handle((vr) => {
  const raw = (vr.queryParams as Record<string, unknown>).mskus;
  const mskus = (Array.isArray(raw) ? raw.map(String) : String(raw ?? "").split(",")).filter(Boolean);
  return respond(vr, 200, {
    mskuPrepDetails: mskus.map((msku) => {
      must(findProductBySku(msku), `msku '${msku}' is not a product in this seller account. Add its listing first.`);
      return { msku, prepCategory: "NONE", prepTypes: ["ITEM_NO_PREP"], prepOwnerConstraint: "NONE_ONLY" };
    }),
  });
});
