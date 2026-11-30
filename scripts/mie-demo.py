#!/usr/bin/env python3
"""MIE Creations demo: check connection, launch a shipment of 140 Acacia bowls and track it.

Usage: python3 scripts/mie-demo.py [base_url]      (default http://localhost:9001)
Only for the local sandbox. It resets the three demo products to their starting values and
adds new demo shipments; it does not touch your other data.
"""
import json
import os
import sys
import urllib.error
import urllib.parse
import urllib.request

BASE = sys.argv[1] if len(sys.argv) > 1 else "http://localhost:9001"
M = "ATVPDKIKX0DER"
SKU = "DEMO-ACACIA-BOWL"
INBOUND = "/inbound/fba/2024-03-20"
CALLS = []


def call(title, method, path, body=None, expect=(200, 201, 202)):
    request = urllib.request.Request(
        BASE + path,
        method=method,
        data=json.dumps(body).encode() if body is not None else None,
        headers={"x-amz-access-token": "dummy", **({"Content-Type": "application/json"} if body is not None else {})},
    )
    try:
        with urllib.request.urlopen(request, timeout=30) as response:
            status, text = response.status, response.read().decode()
    except urllib.error.HTTPError as error:
        status, text = error.code, error.read().decode()
    try:
        data = json.loads(text) if text else None
    except ValueError:
        data = text
    CALLS.append({"method": method, "path": path.split("?")[0], "status": status, "body": data})
    print(f"\n### {title}\n{method} {path.split('?')[0]}  ->  {status}")
    if body is not None:
        print("  sent:    ", json.dumps(body)[:300])
    print("  received:", (json.dumps(data) if not isinstance(data, str) else data)[:400])
    if status not in expect:
        sys.exit(f"Unexpected status {status} (wanted {expect})")
    return data


def run(title, method, path, body=None):
    """An asynchronous inbound call followed by its operation status."""
    result = call(title, method, INBOUND + path, body)
    status = call("  check it finished", "GET", f"{INBOUND}/operations/{result['operationId']}")
    assert status["operationStatus"] == "SUCCESS", status
    return result


def stock(title):
    query = f"granularityType=Marketplace&granularityId={M}&marketplaceIds={M}&details=true&sellerSkus={SKU}"
    item = call(title, "GET", f"/fba/inventory/v1/summaries?{query}")["payload"]["inventorySummaries"][0]
    keys = ["fulfillableQuantity", "inboundWorkingQuantity", "inboundShippedQuantity", "inboundReceivingQuantity", "totalQuantity"]
    values = {**item.get("inventoryDetails", {}), "totalQuantity": item.get("totalQuantity", 0)}
    return {key: values.get(key, 0) for key in keys}


call("Load demo products", "POST", "/scenarios/mie-creations/seed")
call("Check connection (Sellers)", "GET", "/sellers/v1/marketplaceParticipations")
call("Seller account", "GET", "/sellers/v1/account")
call("Can Acacia bowls be sent to Amazon?", "GET", f"/fba/inbound/v1/eligibility/itemPreview?asin=B0MIEDEMO1&program=INBOUND&marketplaceIds={M}")
interval = urllib.parse.quote("2026-11-01T00:00:00Z--2026-12-01T00:00:00Z")
call("November sales of Trivets", "GET", f"/sales/v1/orderMetrics?marketplaceIds={M}&interval={interval}&granularity=Total&sku=DEMO-TRIVET")
before = stock("Acacia stock before")

address = {"name": "MIE Creations Warehouse (demo)", "addressLine1": "1 Demo Road", "city": "Jodhpur",
           "stateOrProvinceCode": "RJ", "countryCode": "IN", "postalCode": "342001", "phoneNumber": "9999999999"}
contact = {"name": "Demo Person", "phoneNumber": "9999999999", "email": "demo@example.com"}
create = {"name": "Acacia bowls demo", "destinationMarketplaces": [M], "sourceAddress": address,
          "items": [{"msku": SKU, "quantity": 140, "labelOwner": "SELLER", "prepOwner": "NONE"}]}
call("Mistake: unknown SKU is rejected", "POST", f"{INBOUND}/inboundPlans",
     {**create, "items": [{**create["items"][0], "msku": "NO-SUCH-SKU"}]}, expect=(400,))
plan = run("1. Create the inbound plan (140 bowls)", "POST", "/inboundPlans", create)["inboundPlanId"]
P = f"/inboundPlans/{plan}"

run("2a. Generate packing options", "POST", f"{P}/packingOptions")
option = call("2b. List packing options", "GET", f"{INBOUND}{P}/packingOptions")["packingOptions"][0]
run("2c. Confirm packing option", "POST", f"{P}/packingOptions/{option['packingOptionId']}/confirmation")
group = option["packingGroups"][0]
call("2d. Items in the packing group", "GET", f"{INBOUND}{P}/packingGroups/{group}/items")


def packing(cartons):
    return {"packageGroupings": [{"packingGroupId": group, "boxes": [{
        "quantity": cartons, "contentInformationSource": "BOX_CONTENT_PROVIDED",
        "weight": {"unit": "KG", "value": 18}, "dimensions": {"unitOfMeasurement": "CM", "length": 60, "width": 40, "height": 40},
        "items": [{"msku": SKU, "quantity": 20, "labelOwner": "SELLER", "prepOwner": "NONE"}]}]}]}


call("Mistake: 6 cartons x 20 is not 140", "POST", f"{INBOUND}{P}/packingInformation", packing(6), expect=(400,))
run("2e. Packing information: 7 cartons x 20", "POST", f"{P}/packingInformation", packing(7))
call("2f. Boxes", "GET", f"{INBOUND}{P}/boxes")

run("3a. Generate placement options", "POST", f"{P}/placementOptions", {})
placement = call("3b. List placement options", "GET", f"{INBOUND}{P}/placementOptions")["placementOptions"][0]
shipment = placement["shipmentIds"][0]
SP = f"{P}/shipments/{shipment}"
run("4a. Generate transportation options", "POST", f"{P}/transportationOptions", {
    "placementOptionId": placement["placementOptionId"],
    "shipmentTransportationConfigurations": [{"shipmentId": shipment, "contactInformation": contact,
                                              "readyToShipWindow": {"start": "2026-12-15T00:00:00.000Z"}}]})
options = call("4b. List transportation options", "GET",
               f"{INBOUND}{P}/transportationOptions?placementOptionId={placement['placementOptionId']}")["transportationOptions"]
run("3c. Confirm placement", "POST", f"{P}/placementOptions/{placement['placementOptionId']}/confirmation")
selection = {"transportationSelections": [{"shipmentId": shipment, "transportationOptionId": options[0]["transportationOptionId"]}]}
call("Mistake: transport before a delivery window", "POST", f"{INBOUND}{P}/transportationOptions/confirmation", selection, expect=(400,))
run("4c. Generate delivery windows", "POST", f"{SP}/deliveryWindowOptions")
window = call("4d. List delivery windows", "GET", f"{INBOUND}{SP}/deliveryWindowOptions")["deliveryWindowOptions"][0]
run("4e. Confirm delivery window", "POST", f"{SP}/deliveryWindowOptions/{window['deliveryWindowOptionId']}/confirmation")
run("4f. Confirm transportation (own carrier, ocean)", "POST", f"{P}/transportationOptions/confirmation", selection)

details = call("5. Shipment details", "GET", f"{INBOUND}{SP}")
fba = details["shipmentConfirmationId"]
call("5a. Items in the shipment", "GET", f"{INBOUND}{SP}/items")
call("5b. Cartons in the shipment", "GET", f"{INBOUND}{SP}/boxes")
url = call("5c. Get labels", "GET", f"/fba/inbound/v0/shipments/{fba}/labels?PageType=PackageLabel_Letter_2&LabelType=UNIQUE")["payload"]["DownloadURL"]
call("5d. Download labels", "GET", urllib.parse.urlparse(url).path)
during = stock("Stock: 140 now 'inbound working'")

run("6a. Give Amazon our tracking number", "PUT", f"{SP}/trackingDetails",
    {"trackingDetails": {"ltlTrackingDetail": {"billOfLadingNumber": "BOL-DEMO-001", "freightBillNumber": ["FB-DEMO-001"]}}})
manage = f"/manage/inbound/shipments/{fba}/status"
call("6b. (sandbox only) ship leaves India", "PUT", manage, {"status": "IN_TRANSIT"})
shipped = stock("Stock: 140 now 'inbound shipped'")
call("6c. Plan list", "GET", f"{INBOUND}/inboundPlans?status=SHIPPED")
call("6d. Plan details", "GET", f"{INBOUND}{P}")
call("6e. Plan items", "GET", f"{INBOUND}{P}/items")
call("Mistake: cannot cancel after shipping", "PUT", f"{INBOUND}{P}/cancellation", expect=(400,))
call("7a. (sandbox only) Amazon receives 100", "PUT", manage, {"status": "RECEIVING", "received": {SKU: 100}})
receiving = stock("Stock while receiving")
call("7b. (sandbox only) Amazon closes at 138", "PUT", manage, {"status": "CLOSED", "received": {SKU: 138}})
received = call("7c. Sent vs received", "GET", f"/fba/inbound/v0/shipments/{fba}/items?MarketplaceId={M}")["payload"]["ItemData"][0]
call("7d. Shipment list", "GET", f"/fba/inbound/v0/shipments?QueryType=SHIPMENT&ShipmentStatusList=CLOSED&MarketplaceId={M}")
after = stock("Stock after")

second = run("Extra: create a plan, then cancel it", "POST", "/inboundPlans", create)["inboundPlanId"]
run("Extra: cancel", "PUT", f"/inboundPlans/{second}/cancellation")
call("Mistake: unknown plan", "GET", f"{INBOUND}/inboundPlans/wf00000000-0000-0000-0000-000000000000", expect=(404,))

print("\n=== SUMMARY")
for label, value in [("before", before), ("planned", during), ("in transit", shipped), ("receiving", receiving), ("closed", after)]:
    print(f"{label:11}", value)
print("sent", received["QuantityShipped"], "received", received["QuantityReceived"])

assert during["inboundWorkingQuantity"] - before["inboundWorkingQuantity"] == 140
assert shipped["inboundShippedQuantity"] - before["inboundShippedQuantity"] == 140
assert (receiving["fulfillableQuantity"], receiving["inboundReceivingQuantity"]) == (before["fulfillableQuantity"] + 100, 40)
assert (after["fulfillableQuantity"], after["totalQuantity"]) == (before["fulfillableQuantity"] + 138, before["totalQuantity"] + 138)
print("All checks passed.")
if os.environ.get("DEMO_RECORD"):
    json.dump(CALLS, open(os.environ["DEMO_RECORD"], "w"))
