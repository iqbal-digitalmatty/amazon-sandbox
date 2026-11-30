/**
 * Sandbox-only helpers for inbound shipments. Amazon moves a shipment through
 * its statuses itself; locally you do it with PUT .../status.
 */
import { Request, Response } from "express";
import { type Doc, findShipment, moveShipment, savePlan, SHIPMENT_FLOW } from "../operation/fulfillmentInboundModel.js";

const MOVABLE = SHIPMENT_FLOW.slice(SHIPMENT_FLOW.indexOf("SHIPPED")) as readonly string[];
const RECEIVES = ["CHECKED_IN", "RECEIVING", "CLOSED"];

export const updateShipmentStatus = (req: Request, res: Response): void => {
  const found = findShipment(String(req.params.shipmentId));
  if (!found) {
    res.status(404).json({ error: "Shipment not found" });
    return;
  }
  const { plan, shipment } = found;
  const { status, received = {} } = (req.body ?? {}) as { status?: string; received?: Record<string, unknown> };
  const fail = (error: string) => res.status(400).json({ error });
  const flow = SHIPMENT_FLOW as readonly string[];

  if (!status || !MOVABLE.includes(status)) return void fail(`status must be one of: ${MOVABLE.join(", ")}`);
  const current = flow.indexOf(String(shipment.status));
  if (current < flow.indexOf("READY_TO_SHIP")) return void fail(`Shipment is ${String(shipment.status)}. Confirm transportation first.`);
  if (flow.indexOf(status) < current) return void fail(`Shipment is already ${String(shipment.status)} and cannot go back`);

  const skus = (shipment.items as Doc[]).map((item) => String(item.msku));
  const entries = Object.entries(received);
  if (entries.length > 0 && !RECEIVES.includes(status)) return void fail(`received is only allowed with ${RECEIVES.join(", ")}`);
  if (!entries.every(([sku, qty]) => skus.includes(sku) && Number.isInteger(qty) && Number(qty) >= 0)) {
    return void fail(`received must map shipment SKUs (${skus.join(", ")}) to whole numbers (total received so far)`);
  }

  moveShipment(shipment, status, received as Record<string, number>);
  if ((plan.shipments as Doc[]).every((s) => flow.indexOf(String(s.status)) >= flow.indexOf("SHIPPED"))) plan.status = "SHIPPED";
  savePlan(plan);
  res.status(200).json({
    shipmentId: shipment.shipmentId,
    shipmentConfirmationId: shipment.shipmentConfirmationId,
    status: shipment.status,
    items: (shipment.items as Doc[]).map(({ msku, quantity, quantityReceived }) => ({ msku, quantity, quantityReceived })),
  });
};

/** A minimal PDF (Letter, Helvetica): two labels per page, like PackageLabel_Letter_2. */
const labelPdf = (labels: string[][]): Buffer => {
  const clean = (text: string) => text.replace(/[^\x20-\x7e]/g, "?").replace(/[\\()]/g, "\\$&");
  const pages: string[] = [];
  for (let i = 0; i < Math.max(labels.length, 1); i += 2) {
    const draw = labels.slice(i, i + 2).map((lines, slot) => {
      const top = 756 - slot * 396;
      const text = lines.map((line, n) => `BT /F1 11 Tf 50 ${top - 24 - n * 18} Td (${clean(line)}) Tj ET`);
      return [`36 ${top - 340} 540 340 re S`, ...text].join("\n");
    });
    pages.push(draw.join("\n"));
  }
  // Objects: 1 catalog, 2 page tree, 3 font, then a page and its content for every page.
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    `<< /Type /Pages /Count ${pages.length} /Kids [${pages.map((_, i) => `${4 + i * 2} 0 R`).join(" ")}] >>`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  pages.forEach((content, i) => {
    objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${5 + i * 2} 0 R >>`);
    objects.push(`<< /Length ${content.length} >>\nstream\n${content}\nendstream`);
  });
  let pdf = "%PDF-1.4\n";
  const offsets = objects.map((body, i) => {
    const at = pdf.length;
    pdf += `${i + 1} 0 obj\n${body}\nendobj\n`;
    return at;
  });
  const xref = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  pdf += offsets.map((at) => `${String(at).padStart(10, "0")} 00000 n \n`).join("");
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(pdf, "latin1");
};

const addressLines = (side: unknown): string[] => {
  const a = ((side as Doc | undefined)?.address ?? {}) as Record<string, string | undefined>;
  const town = [a.city, a.stateOrProvinceCode, a.postalCode].filter(Boolean).join(" ");
  return [a.name, a.addressLine1, a.addressLine2, town, a.countryCode].filter((v): v is string => Boolean(v));
};

/** Stand-in for Amazon's label PDF: one label per carton, with both addresses. Not scannable. */
export const downloadLabels = (req: Request, res: Response): void => {
  const found = findShipment(String(req.params.shipmentConfirmationId));
  if (!found) {
    res.status(404).json({ error: "Shipment not found" });
    return;
  }
  const { plan, shipment } = found;
  const labels: string[][] = [];
  const wanted = typeof req.query?.boxes === "string" ? req.query.boxes.split(",") : [];
  for (const box of plan.boxes as Doc[]) {
    if (wanted.length > 0 && !wanted.includes(String(box.boxId))) continue;
    // Each shipment's labels cover its own cartons only.
    if (box.shipmentId && box.shipmentId !== shipment.shipmentId) continue;
    const contents = ((box.items ?? []) as Doc[]).map((i) => `${String(i.msku)} x ${String(i.quantity)}`).join(", ");
    labels.push([
      "SANDBOX LABEL - NOT SCANNABLE",
      `Shipment ${String(shipment.shipmentConfirmationId)}`,
      `Box ${String(box.boxId)}`,
      `Contents: ${contents}`,
      "SHIP FROM:",
      ...addressLines(shipment.source),
      "SHIP TO:",
      ...addressLines(shipment.destination),
    ]);
  }
  res.type("application/pdf").send(labelPdf(labels));
};
