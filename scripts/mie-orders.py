#!/usr/bin/env python3
"""Place 90 days of buyer-like FBA orders on the local sandbox (localhost:9001).

Each order goes through the steps a real one does: placed (PENDING), payment cleared
(UNSHIPPED), shipped (SHIPPED), with a few cancellations. FBA stock levels are not changed.

  python3 scripts/mie-orders.py            create the orders
  python3 scripts/mie-orders.py --remove   delete the orders this script created
"""
import datetime as dt
import json
import pathlib
import random
import sys
import urllib.error
import urllib.request

BASE = "http://localhost:9001"
PREFIX = "112-"  # marks orders made here
UTC = dt.timezone.utc
DB = pathlib.Path(__file__).resolve().parent.parent / "data" / "sandbox-db.json"
# sku: (asin, title, price, orders per day 90 days ago, orders per day now)
PRODUCTS = {
    "DEMO-ACACIA-BOWL": ("B0MIEDEMO1", "Acacia Dough Bowl", 34.99, 4.0, 7.0),
    "DEMO-TRIVET": ("B0MIEDEMO2", "Wooden Trivet Groove Lining", 18.99, 2.2, 2.4),
    "DEMO-PEN-HOLDER": ("B0MIEDEMO3", "Pen Holder 2 Slot", 14.99, 1.0, 0.6),
}


def call(method, path, body=None):
    req = urllib.request.Request(
        BASE + path,
        method=method,
        data=None if body is None else json.dumps(body).encode(),
        headers={"Content-Type": "application/json", "x-amz-access-token": "local"},
    )
    with urllib.request.urlopen(req, timeout=30) as res:
        return json.loads(res.read() or b"{}")


def iso(t):
    return t.strftime("%Y-%m-%dT%H:%M:%SZ")


def order(order_id, placed, lines, status, updated):
    items, total = [], 0.0
    for n, (sku, qty) in enumerate(lines, 1):
        asin, title, price = PRODUCTS[sku][:3]
        total += price * qty
        done = qty if status == "SHIPPED" else 0
        left = 0 if status in ("SHIPPED", "CANCELLED") else qty
        items.append({
            "orderItemId": f"{order_id.replace('-', '')}{n}",
            "quantityOrdered": qty,
            "product": {"sellerSku": sku, "asin": asin, "title": title,
                        "price": {"unitPrice": {"amount": f"{price:.2f}", "currencyCode": "USD"}}},
            "proceeds": {"proceedsTotal": {"amount": f"{price * qty:.2f}", "currencyCode": "USD"}},
            "fulfillment": {"quantityFulfilled": done, "quantityUnfulfilled": left},
        })
    return {
        "orderId": order_id,
        "createdTime": iso(placed),
        "lastUpdatedTime": iso(updated),
        "salesChannel": {"marketplaceId": "ATVPDKIKX0DER", "channelName": "AMAZON"},
        "fulfillment": {"fulfillmentStatus": status, "fulfilledBy": "AMAZON"},
        "proceeds": {"grandTotal": {"amount": f"{total:.2f}", "currencyCode": "USD"}},
        "orderItems": items,
    }


def plan(now):
    rng = random.Random(2026)
    n = 0
    for ago in range(90, -1, -1):
        day = now.date() - dt.timedelta(days=ago)
        weekend = 1.25 if day.weekday() >= 5 else 0.92
        # US Thanksgiving week: Black Friday and the days around it sell far more.
        event = {dt.date(2026, 11, 26): 1.4, dt.date(2026, 11, 27): 2.6,
                 dt.date(2026, 11, 28): 1.7}.get(day, 1.0)
        for sku, (*_, then, today) in PRODUCTS.items():
            rate = (then + (today - then) * (90 - ago) / 90) * weekend * event
            for _ in range(max(0, round(rng.gauss(rate, rate ** 0.5 * 0.7)))):
                # 14:00 UTC to 05:00 UTC next day is the US daytime and evening.
                placed = dt.datetime.combine(day, dt.time(14), UTC) + dt.timedelta(
                    seconds=rng.randrange(15 * 3600))
                if placed > now - dt.timedelta(minutes=5):
                    continue
                lines = [(sku, rng.choices([1, 2, 3], [86, 11, 3])[0])]
                if rng.random() < 0.05:  # a second product in the same basket
                    lines.append((rng.choice([s for s in PRODUCTS if s != sku]), 1))
                paid = placed + dt.timedelta(minutes=rng.randint(10, 180))
                shipped = paid + dt.timedelta(hours=rng.randint(6, 40))
                steps = [("PENDING", placed)]
                if rng.random() < 0.03:
                    steps.append(("CANCELLED", paid))
                else:
                    steps += [("UNSHIPPED", paid), ("SHIPPED", shipped)]
                n += 1
                yield f"{PREFIX}{rng.randrange(10**7):07d}-{n:07d}", placed, lines, [
                    s for s in steps if s[1] <= now]


def main():
    now = dt.datetime.now(UTC).replace(microsecond=0)
    if "--remove" in sys.argv:
        with open(DB) as f:
            stored = next(c["data"] for c in json.load(f)["collections"] if c["name"] == "orders")
        ids = [o["orderId"] for o in stored if o["orderId"].startswith(PREFIX)]
        for order_id in ids:
            call("DELETE", f"/manage/orders/{order_id}")
        print(f"Removed {len(ids)} orders from the sandbox")
        return
    states, units = {}, {}
    for order_id, placed, lines, steps in plan(now):
        for i, (status, at) in enumerate(steps):
            try:
                call("POST" if i == 0 else "PUT", "/manage/orders",
                     order(order_id, placed, lines, status, at))
            except urllib.error.HTTPError as e:
                if e.code == 409:  # made by an earlier run
                    break
                raise
        else:
            states[steps[-1][0]] = states.get(steps[-1][0], 0) + 1
            if steps[-1][0] != "CANCELLED":
                for sku, qty in lines:
                    units[sku] = units.get(sku, 0) + qty
    print("Orders by status:", states)
    print("Units sold:", units)


if __name__ == "__main__":
    main()
