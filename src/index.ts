import express, { Request, Response } from "express";
import { configureLogging } from "@strands-agents/sdk";
import { Context, Api } from "./database/Context.js";
import { validate as validateOperationRegistry } from "./registry/operationRegistry.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { generateData } from "./controller/dataGeneratorController.js";
import { createOrder, updateOrder, deleteOrder } from "./controller/ordersManagementController.js";
import { getNotificationSchemas, sendNotification } from "./controller/notificationsManagementController.js";
import { downloadReportDocument, downloadDataKioskDocument } from "./controller/spapiController.js";
import { listScenarios, seedScenario } from "./controller/scenariosController.js";
import { importCatalogItems, reprocessMatching } from "./controller/catalogManagementController.js";
import { downloadProductTypeSchema } from "./operation/productTypeDefinitionsOperations.js";
import { updateShipmentStatus, downloadLabels } from "./controller/inboundManagementController.js";
import { startMatchingScheduler } from "./service/matchingScheduler.js";
import { assertGuidanceMatchesRegistry } from "./tool/domainGuidance.js";

/**
 * APPLICATION SETUP
 */
const app = express();

const port = process.env.PORT ?? "9001";
configureLogging(console);
export const asyncLocalStorage = new AsyncLocalStorage();

/**
 * NON-SCHEMA ROUTES (download reports, data kiosk documents)
 */
app.get("/reports/download/:documentId", downloadReportDocument);
app.get("/dataKiosk/download/:documentId", downloadDataKioskDocument);
app.get("/inbound/labels/:shipmentConfirmationId", downloadLabels);
app.get("/sandbox-schemas/:productType", downloadProductTypeSchema);

/**
 * BODY PARSER
 */
app.use(express.json());
app.use(express.static("public"));
app.use(express.static("res/response"))

/**
 * RETURN DB CONTENT
 */
app.get("/data", (request: Request, response: Response) => {
  const data: Record<string, Record<string, unknown>> = {};
  for (const domain of Object.values(Api)) {
    const collection = Context.instance.engine.getCollection(domain);
    if (collection) {
      const docs: Record<string, unknown> = {};
      for (const doc of collection.find()) {
        const { $loki, meta, _key, ...rest } = doc as Record<string, unknown>;
        docs[_key as string] = rest;
      }
      data[domain] = docs;
    }
  }
  response.status(200).json(data);
});

/**
 * CLEAR DB CONTENT
 */
app.delete("/data", (request: Request, response: Response) => {
  Context.instance.clear();
  response.status(200).json({ message: "All data has been cleared." });
});

/**
 * DATA GENERATOR
 */
app.post("/chat", generateData);

/**
 * GUIDED SCENARIOS (pre-seeded, runnable SP-API journeys)
 */
app.get("/scenarios", listScenarios);
app.post("/scenarios/:scenarioId/seed", seedScenario);

/**
 * ORDERS MANAGEMENT
 */
app.post("/manage/orders", createOrder);
app.put("/manage/orders", updateOrder);
app.delete("/manage/orders/:orderId", deleteOrder);

/**
 * NOTIFICATIONS MANAGEMENT
 */
app.get("/manage/notifications/schemas", getNotificationSchemas);
app.post("/manage/notifications/send", sendNotification);

/**
 * INBOUND SHIPMENT MANAGEMENT (stands in for Amazon moving and receiving shipments)
 */
app.put("/manage/inbound/shipments/:shipmentId/status", updateShipmentStatus);

/**
 * CATALOG MANAGEMENT (seed from production, re-run matching)
 */
app.post("/manage/catalog/import", importCatalogItems);
app.post("/manage/catalog/reprocess-matching", reprocessMatching);

/**
 * GENERIC REQUEST HANDLER
 */
app.all("/{*splat}", async (req, res) => {
  const { createResponse } = await import("./controller/spapiController.js");
  return createResponse(req, res);
});

/**
 * APPLICATION STARTUP
 */
console.log(`
   _______     ___   ___  ____   
  / __/ _ \\   / _ | / _ \\/  _/   
 _\\ \\/ ___/  / __ |/ ___// /     
/___/_/___  /_/_|_/_/__/___/     
/_  __/ _ | /  _/ __/_  __/      
 / / / __ |_/ /_\\ \\  / /         
/_/ /_/ |_/___/___/ /_/              
`);

validateOperationRegistry();
// Fail fast if the data-generation guidance registry has drifted from the
// operation registry (a guidance entry naming an unknown namespace).
assertGuidanceMatchesRegistry();
// Init database
Context.instance;
// Re-evaluate catalog matching on a timer, so a catalog item that arrives
// after a listing still clears that listing's matching issue.
startMatchingScheduler();

// Ctrl+C, a restart by --watch and a closed terminal all save the data before exiting.
let stopping = false;
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
  process.on(signal, () => {
    if (stopping) return;
    stopping = true;
    void Context.instance.engine
      .flush()
      .catch((error: unknown) => console.error("Could not save the sandbox data", error))
      .finally(() => process.exit(0));
  });
}

// The sandbox has no login: on a shared server set HOST=127.0.0.1. Unset listens on all
// interfaces.
const host = process.env.HOST;
const listening = () => console.log(`App listening on ${host ?? "all interfaces"}, port ${port}`);
if (host) app.listen(Number(port), host, listening);
else app.listen(port, listening);
