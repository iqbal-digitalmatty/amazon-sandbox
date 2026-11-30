// Products and Shipments screens. They call the same SP-API endpoints a real client would.
(function () {
  "use strict";

  const MARKET = "ATVPDKIKX0DER";
  const CURRENCY = "USD";
  const SELLER = "YOUR_SELLER_ID";
  const LISTINGS = "/listings/2021-08-01/items/" + SELLER;
  const INBOUND = "/inbound/fba/2024-03-20";
  const DEMO = "mie-product-shipment-apis";

  const $ = (id) => document.getElementById(id);
  const enc = encodeURIComponent;

  // ---------- small helpers ----------

  function h(tag, props, ...children) {
    const node = document.createElement(tag);
    Object.entries(props || {}).forEach(([key, value]) => {
      if (value === undefined || value === null || value === false) return;
      if (key.startsWith("on")) node.addEventListener(key.slice(2), value);
      else if (key === "class") node.className = value;
      else if (key === "value") node.value = value;
      else node.setAttribute(key, value === true ? "" : value);
    });
    children.flat().forEach((child) => {
      if (child !== undefined && child !== null && child !== false) node.append(child);
    });
    return node;
  }

  async function api(method, path, body) {
    const options = { method, headers: {}, cache: "no-store" };
    if (body !== undefined) {
      options.headers["Content-Type"] = "application/json";
      options.body = JSON.stringify(body);
    }
    const response = await fetch(path, options);
    const text = await response.text();
    let data = {};
    try {
      data = text ? JSON.parse(text) : {};
    } catch (e) {
      data = { raw: text };
    }
    if (!response.ok) {
      const error = new Error((data.errors && data.errors[0] && data.errors[0].message) || data.error || "Request failed (HTTP " + response.status + ")");
      error.status = response.status;
      throw error;
    }
    return data;
  }

  // An inbound change is asynchronous: wait for its operation to finish.
  async function operation(method, path, body) {
    const result = await api(method, INBOUND + path, body);
    for (let attempt = 0; attempt < 30; attempt++) {
      const status = await api("GET", INBOUND + "/operations/" + result.operationId);
      if (status.operationStatus === "SUCCESS") return result;
      if (status.operationStatus === "FAILED") {
        throw new Error((status.operationProblems || []).map((p) => p.message).join("\n") || "Amazon rejected the request");
      }
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
    throw new Error("The operation is still running. Refresh in a moment.");
  }

  async function inboundList(path, key) {
    const all = [];
    let token = "";
    do {
      const glue = path.includes("?") ? "&" : "?";
      const data = await api("GET", INBOUND + path + (token ? glue + "paginationToken=" + enc(token) : ""));
      all.push(...(data[key] || []));
      token = data.pagination && data.pagination.nextToken;
    } while (token);
    return all;
  }

  function message(kind, text) {
    return h("div", { class: "mie-message " + kind, role: "status" }, text);
  }

  function show(container, ...nodes) {
    container.replaceChildren(...nodes.flat().filter(Boolean));
  }

  function table(headers, rows) {
    return h(
      "table",
      { class: "mie-table" },
      h("thead", null, h("tr", null, headers.map((text) => h("th", null, text)))),
      h("tbody", null, rows.map((cells) => h("tr", null, cells.map((cell) => h("td", null, cell))))),
    );
  }

  function field(label, attrs) {
    const input = h("input", attrs);
    const wrap = h("div", { class: "order-form-field" }, h("label", { for: attrs.id }, label), input);
    return { wrap, input };
  }

  const formRow = (...fields) => h("div", { class: "order-form-row" }, fields.map((f) => f.wrap || f));
  const section = (title, ...children) => h("div", { class: "order-form-section" }, h("div", { class: "order-form-section-title" }, title), children);

  // A button that shows progress and reports errors next to itself.
  function action(label, kind, work) {
    const note = h("div", null);
    const button = h("button", { class: "btn " + kind, type: "button" }, label);
    button.addEventListener("click", async () => {
      button.disabled = true;
      button.textContent = "Working...";
      note.replaceChildren();
      try {
        await work();
      } catch (error) {
        note.replaceChildren(message("error", error.message));
      } finally {
        button.disabled = false;
        button.textContent = label;
      }
    });
    return h("div", null, note, button);
  }

  function required(inputs) {
    const empty = inputs.find((input) => !String(input.value).trim());
    if (empty) {
      empty.focus();
      throw new Error("Fill in: " + (empty.labels && empty.labels[0] ? empty.labels[0].textContent : "all fields"));
    }
  }

  function positive(input, label) {
    const value = Number(input.value);
    if (!(value > 0)) {
      input.focus();
      throw new Error(label + " must be more than 0");
    }
    return value;
  }

  const emptyState = (text, ...extra) => h("div", { class: "orders-editor-placeholder" }, h("div", null, h("p", { class: "orders-empty-state" }, text), extra));

  const loadDemo = (after) =>
    action("Load demo products", "btn-normal", async () => {
      await api("POST", "/scenarios/" + DEMO + "/seed");
      await after();
    });

  // ---------- products ----------

  let products = [];
  let selectedSku = null;

  async function fetchProducts() {
    const listings = [];
    let token = "";
    do {
      const data = await api(
        "GET",
        LISTINGS + "?marketplaceIds=" + MARKET + "&includedData=summaries,attributes,issues&pageSize=20" + (token ? "&pageToken=" + enc(token) : ""),
      );
      listings.push(...(data.items || []));
      token = data.pagination && data.pagination.nextToken;
    } while (token);

    const stock = {};
    token = "";
    do {
      const data = await api(
        "GET",
        "/fba/inventory/v1/summaries?details=true&granularityType=Marketplace&granularityId=" + MARKET + "&marketplaceIds=" + MARKET + (token ? "&nextToken=" + enc(token) : ""),
      );
      (data.payload.inventorySummaries || []).forEach((row) => (stock[row.sellerSku] = row));
      token = data.pagination && data.pagination.nextToken;
    } while (token);

    products = listings.map((listing) => {
      const summary = (listing.summaries || [])[0] || {};
      const attributes = listing.attributes || {};
      const offer = (attributes.purchasable_offer || [])[0];
      const details = (stock[listing.sku] && stock[listing.sku].inventoryDetails) || {};
      return {
        sku: listing.sku,
        name: summary.itemName || ((attributes.item_name || [])[0] || {}).value || listing.sku,
        asin: summary.asin || "",
        productType: summary.productType || "PRODUCT",
        status: (summary.status || []).join(", "),
        price: offer && offer.our_price ? offer.our_price[0].schedule[0].value_with_tax : null,
        issues: listing.issues || [],
        ready: details.fulfillableQuantity || 0,
        preparing: details.inboundWorkingQuantity || 0,
        shipped: details.inboundShippedQuantity || 0,
        receiving: details.inboundReceivingQuantity || 0,
      };
    });
  }

  function renderProductList(filter) {
    const list = $("mie-products-list");
    const search = h("input", { class: "mie-search", type: "search", placeholder: "Search name or SKU", "aria-label": "Search products", value: filter || "" });
    const rows = h("div", null);
    const draw = () => {
      const text = search.value.toLowerCase();
      const found = products.filter((p) => (p.name + " " + p.sku).toLowerCase().includes(text));
      show(
        rows,
        found.length
          ? found.map((p) =>
              h(
                "button",
                { class: "mie-row" + (p.sku === selectedSku ? " selected" : ""), type: "button", onclick: () => openProduct(p.sku) },
                h("strong", null, p.name),
                h("span", null, p.sku + " · " + (p.price === null ? "no price" : "$" + p.price) + " · " + p.ready + " ready at Amazon"),
              ),
            )
          : h("p", { class: "orders-empty-state" }, products.length ? "Nothing matches." : "No products yet."),
      );
    };
    search.addEventListener("input", draw);
    draw();
    show(list, search, rows);
  }

  async function loadProducts() {
    try {
      await fetchProducts();
      renderProductList();
      if (selectedSku && products.some((p) => p.sku === selectedSku)) openProduct(selectedSku);
      else show($("mie-products-detail"), emptyState(products.length ? "Select a product, or add a new one." : "No products yet. Add one, or load the demo products.", products.length ? null : loadDemo(loadProducts)));
    } catch (error) {
      show($("mie-products-list"), message("error", error.message));
    }
  }

  function openProduct(sku, notice) {
    selectedSku = sku;
    const product = products.find((p) => p.sku === sku);
    if (!product) return;
    renderProductList($("mie-products-list").querySelector(".mie-search")?.value);

    const name = field("Product name", { id: "mie-edit-name", type: "text", value: product.name });
    const price = field("Price (USD)", { id: "mie-edit-price", type: "number", min: "0.01", step: "0.01", value: product.price === null ? "" : product.price });

    const save = action("Save changes", "btn-primary", async () => {
      required([name.input, price.input]);
      const result = await api("PATCH", LISTINGS + "/" + enc(sku) + "?marketplaceIds=" + MARKET, {
        productType: product.productType,
        patches: [
          { op: "replace", path: "/attributes/item_name", value: [{ value: name.input.value.trim(), marketplace_id: MARKET }] },
          { op: "replace", path: "/attributes/purchasable_offer", value: offerValue(positive(price.input, "Price")) },
        ],
      });
      if (result.status !== "ACCEPTED") throw new Error((result.issues || []).map((i) => i.message).join("\n") || "Not accepted");
      await fetchProducts();
      openProduct(sku, "Saved.");
    });

    show(
      $("mie-products-detail"),
      h("h2", { class: "mie-title" }, product.name),
      notice && message("success", notice),
      product.issues.map((issue) => message("error", issue.message)),
      table(
        ["Detail", "Value"],
        [
          ["SKU (our code)", product.sku],
          ["ASIN (Amazon code)", product.asin || "not assigned yet"],
          ["Status", product.status || "-"],
          ["Price", product.price === null ? "-" : "$" + product.price],
        ],
      ),
      section("Stock at Amazon", table(["Ready to sell", "Being prepared", "On the way", "Being received"], [[product.ready, product.preparing, product.shipped, product.receiving]])),
      section("Change name or price", formRow(name, price), save),
    );
  }

  const offerValue = (price) => [{ marketplace_id: MARKET, currency: CURRENCY, our_price: [{ schedule: [{ value_with_tax: price }] }] }];

  async function newProductForm() {
    selectedSku = null;
    renderProductList();
    const sku = field("SKU (our code) *", { id: "mie-new-sku", type: "text", placeholder: "e.g. MIE-BOWL-01", maxlength: "40" });
    const name = field("Product name *", { id: "mie-new-name", type: "text", placeholder: "e.g. Acacia Serving Bowl" });
    const brand = field("Brand *", { id: "mie-new-brand", type: "text", value: "MIE Creations" });
    const price = field("Price (USD) *", { id: "mie-new-price", type: "number", min: "0.01", step: "0.01" });
    const description = field("Description *", { id: "mie-new-description", type: "text", maxlength: "2000" });
    const bullet = field("Bullet point *", { id: "mie-new-bullet", type: "text", maxlength: "500" });
    const manufacturer = field("Manufacturer *", { id: "mie-new-manufacturer", type: "text", value: "MIE Creations" });
    const origin = field("Country of origin (2 letters) *", { id: "mie-new-origin", type: "text", value: "IN", maxlength: "2" });
    const barcode = field("UPC / EAN (blank = exemption)", { id: "mie-new-barcode", type: "text", maxlength: "14" });
    const image = field("Main image URL", { id: "mie-new-image", type: "url", placeholder: "https://" });
    const size = ["Length", "Width", "Height"].map((side) => field("Package " + side.toLowerCase() + " (cm) *", { id: "mie-new-" + side, type: "number", min: "0.1", step: "0.1" }));
    const weight = field("Package weight (kg) *", { id: "mie-new-weight", type: "number", min: "0.01", step: "0.01" });
    const safe = field("Not dangerous goods *", { id: "mie-new-safe", type: "checkbox" });
    const rules = h("p", { class: "mie-hint" });

    const create = action("Add product", "btn-primary", async () => {
      required([sku.input, name.input, brand.input, price.input, description.input, bullet.input, manufacturer.input, origin.input, ...size.map((s) => s.input), weight.input]);
      if (!safe.input.checked) throw new Error("Confirm that the product is not dangerous goods.");
      const code = sku.input.value.trim();
      if (/[\/|?#]/.test(code)) throw new Error("SKU cannot contain / | ? or #");
      await fetchProducts();
      if (products.some((p) => p.sku.toLowerCase() === code.toLowerCase())) throw new Error("SKU " + code + " already exists. Open it from the list to change it.");
      const one = (value) => [{ value, marketplace_id: MARKET }];
      const words = (input) => [{ value: input.value.trim(), language_tag: "en_US", marketplace_id: MARKET }];
      const [length, width, height] = size.map((s) => ({ unit: "centimeters", value: positive(s.input, "Package size") }));
      const ean = barcode.input.value.trim();
      const link = image.input.value.trim();
      const result = await api("PUT", LISTINGS + "/" + enc(code) + "?marketplaceIds=" + MARKET, {
        productType: "PRODUCT",
        requirements: "LISTING",
        attributes: {
          item_name: words(name.input),
          brand: words(brand.input),
          product_description: words(description.input),
          bullet_point: words(bullet.input),
          manufacturer: words(manufacturer.input),
          country_of_origin: one(origin.input.value.trim().toUpperCase()),
          condition_type: one("new_new"),
          item_package_dimensions: [{ length, width, height, marketplace_id: MARKET }],
          item_package_weight: [{ unit: "kilograms", value: positive(weight.input, "Weight"), marketplace_id: MARKET }],
          supplier_declared_dg_hz_regulation: one("not_applicable"),
          ...(ean
            ? { externally_assigned_product_identifier: [{ type: ean.length === 12 ? "upc" : ean.length === 13 ? "ean" : "gtin", value: ean, marketplace_id: MARKET }] }
            : { supplier_declared_has_product_identifier_exemption: one(true) }),
          ...(link ? { main_product_image_locator: [{ media_location: link, marketplace_id: MARKET }] } : {}),
          purchasable_offer: offerValue(positive(price.input, "Price")),
          fulfillment_availability: [{ fulfillment_channel_code: "AMAZON_NA" }],
        },
      });
      if (result.status !== "ACCEPTED") throw new Error((result.issues || []).map((i) => i.message).join("\n") || "Not accepted");
      await fetchProducts();
      openProduct(code, "Product added.");
    });

    show($("mie-products-detail"), h("h2", { class: "mie-title" }, "Add product"), rules, section("Product details", formRow(sku, name), formRow(brand, price), formRow(description, bullet), formRow(manufacturer, origin), formRow(barcode, image)), section("Package of one unit", formRow(size[0], size[1]), formRow(size[2], weight), formRow(safe)), create);

    try {
      const definition = await api("GET", "/definitions/2020-09-01/productTypes/PRODUCT?marketplaceIds=" + MARKET + "&requirements=LISTING&locale=en_US");
      rules.textContent = "Product type: " + definition.displayName + ". Fields use Amazon's attribute names. A real category may require more.";
    } catch (error) {
      rules.textContent = "Fields use Amazon's attribute names. A real category may require more.";
    }
  }

  function catalogForm() {
    selectedSku = null;
    renderProductList();
    const words = field("Words to search", { id: "mie-catalog-words", type: "search", placeholder: "e.g. Acacia" });
    const results = h("div", null);
    const search = action("Search", "btn-primary", async () => {
      required([words.input]);
      const data = await api("GET", "/catalog/2022-04-01/items?marketplaceIds=" + MARKET + "&includedData=summaries&keywords=" + enc(words.input.value.trim()));
      const items = data.items || [];
      show(
        results,
        items.length
          ? table(["ASIN", "Name", "Brand"], items.map((item) => [item.asin, ((item.summaries || [])[0] || {}).itemName || "-", ((item.summaries || [])[0] || {}).brand || "-"]))
          : message("info", "No catalog item matches."),
      );
    });
    words.input.addEventListener("keydown", (event) => event.key === "Enter" && search.querySelector("button").click());
    show($("mie-products-detail"), h("h2", { class: "mie-title" }, "Search the Amazon catalog"), formRow(words), search, results);
  }

  // ---------- shipments ----------

  const STAGES = ["Plan", "Cartons", "Placement", "Transport", "Shipped", "Receiving", "Closed"];
  const MOVES = ["SHIPPED", "IN_TRANSIT", "DELIVERED", "CHECKED_IN", "RECEIVING", "CLOSED"];
  const FLOW = ["UNCONFIRMED", "WORKING", "READY_TO_SHIP", ...MOVES];
  const LABELS = {
    UNCONFIRMED: "Placement not confirmed",
    WORKING: "Choose transport",
    READY_TO_SHIP: "Ready to ship",
    SHIPPED: "Shipped",
    IN_TRANSIT: "In transit",
    DELIVERED: "Delivered",
    CHECKED_IN: "Checked in",
    RECEIVING: "Being received",
    CLOSED: "Closed",
    CANCELLED: "Cancelled",
  };
  let selectedPlan = null;

  async function loadShipments() {
    const list = $("mie-shipments-list");
    try {
      const plans = await inboundList("/inboundPlans?sortBy=CREATION_TIME&sortOrder=DESC", "inboundPlans");
      const details = await Promise.all(plans.map((plan) => api("GET", INBOUND + "/inboundPlans/" + plan.inboundPlanId)));
      show(
        list,
        details.length
          ? details.map((plan) => {
              const shipment = (plan.shipments || [])[0];
              const status = plan.status === "VOIDED" ? "Cancelled" : shipment ? LABELS[shipment.status] || shipment.status : "Being planned";
              return h(
                "button",
                { class: "mie-row" + (plan.inboundPlanId === selectedPlan ? " selected" : ""), type: "button", "data-plan": plan.inboundPlanId, onclick: () => openPlan(plan.inboundPlanId) },
                h("strong", null, plan.name),
                h("span", null, status + " · created " + new Date(plan.createdAt).toLocaleString()),
              );
            })
          : h("p", { class: "orders-empty-state" }, "No shipments yet."),
      );
      if (!selectedPlan) show($("mie-shipments-detail"), emptyState("Select a shipment, or create a new one."));
    } catch (error) {
      show(list, message("error", error.message));
    }
  }

  async function newShipmentForm() {
    selectedPlan = null;
    const detail = $("mie-shipments-detail");
    await fetchProducts();
    if (!products.length) {
      show(detail, emptyState("Add a product first, or load the demo products.", loadDemo(newShipmentForm)));
      return;
    }

    const name = field("Shipment name *", { id: "mie-ship-name", type: "text", value: "Shipment " + new Date().toISOString().slice(0, 10) });
    const items = [];
    const itemBody = h("tbody", null);
    const addItem = () => {
      const sku = h("select", { "aria-label": "Product" }, products.map((p) => h("option", { value: p.sku }, p.name + " (" + p.sku + ")")));
      const quantity = h("input", { type: "number", min: "1", step: "1", "aria-label": "Quantity" });
      const item = { sku, quantity };
      const remove = h("button", { class: "btn btn-normal mie-small", type: "button" }, "Remove");
      const row = h("tr", null, h("td", null, sku), h("td", null, quantity), h("td", null, remove));
      remove.addEventListener("click", () => {
        if (items.length === 1) return;
        items.splice(items.indexOf(item), 1);
        row.remove();
      });
      items.push(item);
      itemBody.append(row);
    };
    addItem();

    const saved = JSON.parse(localStorage.getItem("mie-address") || "null") || {
      name: "MIE Warehouse",
      addressLine1: "1 Example Industrial Area",
      city: "Jodhpur",
      stateOrProvinceCode: "RJ",
      postalCode: "342001",
      countryCode: "IN",
      phoneNumber: "+910000000000",
    };
    const address = {};
    [
      ["name", "Contact or warehouse name *"],
      ["addressLine1", "Address *"],
      ["city", "City *"],
      ["stateOrProvinceCode", "State *"],
      ["postalCode", "Postal code *"],
      ["countryCode", "Country code (2 letters) *"],
      ["phoneNumber", "Phone *"],
    ].forEach(([key, label]) => (address[key] = field(label, { id: "mie-address-" + key, type: "text", value: saved[key] })));

    const create = action("Create shipment", "btn-primary", async () => {
      required([name.input, ...Object.values(address).map((f) => f.input)]);
      const seen = new Set();
      const lines = items.map((item) => {
        const quantity = positive(item.quantity, "Quantity");
        if (!Number.isInteger(quantity)) throw new Error("Quantity must be a whole number");
        if (seen.has(item.sku.value)) throw new Error(item.sku.value + " is listed twice");
        seen.add(item.sku.value);
        return { msku: item.sku.value, quantity, labelOwner: "SELLER", prepOwner: "SELLER" };
      });
      const sourceAddress = Object.fromEntries(Object.entries(address).map(([key, f]) => [key, f.input.value.trim()]));
      sourceAddress.countryCode = sourceAddress.countryCode.toUpperCase();
      for (const line of lines) {
        const product = products.find((p) => p.sku === line.msku);
        if (!product.asin) continue;
        const check = await api("GET", "/fba/inbound/v1/eligibility/itemPreview?program=INBOUND&marketplaceIds=" + MARKET + "&asin=" + enc(product.asin));
        if (!check.payload.isEligibleForProgram) throw new Error(product.name + " cannot be sent to Amazon");
      }
      const result = await operation("POST", "/inboundPlans", { name: name.input.value.trim(), destinationMarketplaces: [MARKET], sourceAddress, items: lines });
      localStorage.setItem("mie-address", JSON.stringify(sourceAddress));
      selectedPlan = result.inboundPlanId;
      await loadShipments();
      await openPlan(result.inboundPlanId, "Shipment created. Next, describe the cartons.");
    });

    show(
      detail,
      h("h2", { class: "mie-title" }, "New shipment to Amazon"),
      section("Name", formRow(name)),
      section(
        "What are we sending?",
        h("table", { class: "mie-table" }, h("thead", null, h("tr", null, h("th", null, "Product"), h("th", null, "Total units"), h("th", null, ""))), itemBody),
        h("button", { class: "btn-add-item", type: "button", onclick: addItem }, "+ Add product"),
      ),
      section(
        "Ship from",
        formRow(address.name, address.phoneNumber),
        formRow(address.addressLine1),
        formRow(address.city, address.stateOrProvinceCode),
        formRow(address.postalCode, address.countryCode),
      ),
      create,
    );
  }

  async function openPlan(planId, notice) {
    selectedPlan = planId;
    $("mie-shipments-list")
      .querySelectorAll(".mie-row")
      .forEach((row) => row.classList.toggle("selected", row.dataset.plan === planId));
    const detail = $("mie-shipments-detail");
    const base = "/inboundPlans/" + planId;
    try {
      const plan = await api("GET", INBOUND + base);
      const [items, boxes] = await Promise.all([inboundList(base + "/items", "items"), inboundList(base + "/boxes", "boxes")]);
      const summary = (plan.shipments || [])[0];
      const shipment = summary ? await api("GET", INBOUND + base + "/shipments/" + summary.shipmentId) : null;
      const names = Object.fromEntries(products.map((p) => [p.sku, p.name]));
      const reload = async (text) => {
        await loadShipments();
        await openPlan(planId, text);
      };
      const context = { plan, base, items, boxes, shipment, names, reload };

      let stage = 1;
      if (boxes.length) stage = 2;
      if (shipment && shipment.status === "WORKING") stage = 3;
      if (shipment && FLOW.indexOf(shipment.status) >= FLOW.indexOf("READY_TO_SHIP")) stage = 4;
      if (shipment && FLOW.indexOf(shipment.status) >= FLOW.indexOf("CHECKED_IN")) stage = 5;
      if (shipment && shipment.status === "CLOSED") stage = 6;
      const cancelled = plan.status === "VOIDED";

      let body;
      if (cancelled) body = [message("info", "This shipment was cancelled."), plannedItems(context)];
      else if (stage === 1) body = cartonStep(context);
      else if (stage === 2) body = await placementStep(context);
      else if (stage === 3) body = transportStep(context);
      else body = await trackingStep(context);

      const canCancel = !cancelled && (!shipment || FLOW.indexOf(shipment.status) < FLOW.indexOf("SHIPPED"));
      if (selectedPlan !== planId) return;
      show(
        detail,
        h("h2", { class: "mie-title" }, plan.name),
        notice && message("success", notice),
        !cancelled && h("ol", { class: "mie-steps" }, STAGES.map((label, i) => h("li", { class: i < stage || stage === 6 ? "done" : i === stage ? "now" : "" }, label))),
        body,
        canCancel &&
          section(
            "Cancel",
            action("Cancel this shipment", "btn-normal", async () => {
              if (!window.confirm("Cancel this shipment? This cannot be undone.")) return;
              await operation("PUT", base + "/cancellation");
              await reload("Shipment cancelled.");
            }),
          ),
      );
    } catch (error) {
      show(detail, message("error", error.message));
    }
  }

  const plannedItems = ({ items, names }) => section("Products in this shipment", table(["Product", "SKU", "Units"], items.map((i) => [names[i.msku] || i.msku, i.msku, i.quantity])));

  function cartonStep(context) {
    const { base, items, names, reload } = context;
    const perCarton = items.map((item) => h("input", { type: "number", min: "1", step: "1", "aria-label": "Units per carton for " + item.msku }));
    const length = field("Length (inches) *", { id: "mie-box-length", type: "number", min: "1" });
    const width = field("Width (inches) *", { id: "mie-box-width", type: "number", min: "1" });
    const height = field("Height (inches) *", { id: "mie-box-height", type: "number", min: "1" });
    const weight = field("Weight per carton (lb) *", { id: "mie-box-weight", type: "number", min: "0.1", step: "0.1" });

    const save = action("Save cartons", "btn-primary", async () => {
      const dimensions = {
        unitOfMeasurement: "IN",
        length: positive(length.input, "Length"),
        width: positive(width.input, "Width"),
        height: positive(height.input, "Height"),
      };
      const box = { contentInformationSource: "BOX_CONTENT_PROVIDED", dimensions, weight: { unit: "LB", value: positive(weight.input, "Weight") } };
      const boxes = [];
      items.forEach((item, i) => {
        const per = positive(perCarton[i], "Units per carton");
        if (!Number.isInteger(per)) throw new Error("Units per carton must be a whole number");
        const contents = (quantity) => [{ msku: item.msku, quantity, labelOwner: "SELLER", prepOwner: "SELLER" }];
        const full = Math.floor(item.quantity / per);
        const rest = item.quantity % per;
        if (full) boxes.push({ ...box, quantity: full, items: contents(per) });
        if (rest) boxes.push({ ...box, quantity: 1, items: contents(rest) });
      });
      await operation("POST", base + "/packingOptions");
      const option = (await inboundList(base + "/packingOptions", "packingOptions"))[0];
      await operation("POST", base + "/packingOptions/" + option.packingOptionId + "/confirmation");
      await operation("POST", base + "/packingInformation", { packageGroupings: [{ packingGroupId: option.packingGroups[0], boxes }] });
      await reload("Cartons saved. Next, confirm where the goods go.");
    });

    return [
      section(
        "Step 2: how are the goods packed?",
        table(["Product", "Total units", "Units per carton *"], items.map((item, i) => [names[item.msku] || item.msku, item.quantity, perCarton[i]])),
        h("p", { class: "mie-hint" }, "If the total does not divide evenly, the last carton holds the rest."),
        formRow(length, width),
        formRow(height, weight),
      ),
      save,
    ];
  }

  async function placementStep(context) {
    const { base, boxes, reload } = context;
    await operation("POST", base + "/placementOptions", {});
    const options = await inboundList(base + "/placementOptions", "placementOptions");
    const money = (list) => (list || []).map((x) => x.value.amount + " " + x.value.code).join(", ") || "none";
    const cartons = boxes.reduce((sum, box) => sum + (box.quantity || 1), 0);

    return [
      plannedItems(context),
      section(
        "Step 3: where will Amazon take the goods?",
        h("p", { class: "mie-hint" }, cartons + " carton(s) packed. Confirming cannot be undone."),
        table(
          ["Option", "Shipments", "Fees", "Discounts", ""],
          options.map((option, i) => [
            "Option " + (i + 1),
            option.shipmentIds.length,
            money(option.fees),
            money(option.discounts),
            action("Confirm", "btn-primary mie-small", async () => {
              if (!window.confirm("Confirm this placement? It cannot be changed afterwards.")) return;
              await operation("POST", base + "/placementOptions/" + option.placementOptionId + "/confirmation");
              await reload("Placement confirmed. Next, choose transport.");
            }),
          ]),
        ),
      ),
    ];
  }

  function transportStep(context) {
    const { base, shipment, reload } = context;
    const shipmentPath = base + "/shipments/" + shipment.shipmentId;
    const tomorrow = new Date(Date.now() + 86400000).toISOString().slice(0, 10);
    const ready = field("Goods ready to leave on *", { id: "mie-ready", type: "date", value: tomorrow });
    const contactName = field("Contact name *", { id: "mie-contact-name", type: "text", value: shipment.source.address.name });
    const phone = field("Contact phone *", { id: "mie-contact-phone", type: "text", value: shipment.source.address.phoneNumber });
    const email = field("Contact email *", { id: "mie-contact-email", type: "email", placeholder: "name@example.com" });
    const choices = h("div", null);

    const find = action("Show transport options", "btn-primary", async () => {
      required([ready.input, contactName.input, phone.input, email.input]);
      const contact = { name: contactName.input.value.trim(), phoneNumber: phone.input.value.trim(), email: email.input.value.trim() };
      await operation("POST", base + "/transportationOptions", {
        placementOptionId: shipment.placementOptionId,
        shipmentTransportationConfigurations: [{ shipmentId: shipment.shipmentId, readyToShipWindow: { start: ready.input.value + "T00:00:00.000Z" }, contactInformation: contact }],
      });
      await operation("POST", shipmentPath + "/deliveryWindowOptions");
      const [options, windows] = await Promise.all([
        inboundList(base + "/transportationOptions?shipmentId=" + shipment.shipmentId, "transportationOptions"),
        inboundList(shipmentPath + "/deliveryWindowOptions", "deliveryWindowOptions"),
      ]);
      const day = (value) => new Date(value).toLocaleDateString();
      const mode = h("select", { id: "mie-mode" }, options.map((o) => h("option", { value: o.transportationOptionId }, o.shippingMode.replace(/_/g, " ") + " · our own carrier")));
      const window_ = h("select", { id: "mie-window" }, windows.map((w) => h("option", { value: w.deliveryWindowOptionId }, day(w.startDate) + " to " + day(w.endDate))));
      show(
        choices,
        formRow(
          h("div", { class: "order-form-field" }, h("label", { for: "mie-mode" }, "Transport"), mode),
          h("div", { class: "order-form-field" }, h("label", { for: "mie-window" }, "Arrival window at Amazon"), window_),
        ),
        action("Confirm transport", "btn-primary", async () => {
          if (!window.confirm("Confirm transport? It cannot be changed afterwards.")) return;
          await operation("POST", shipmentPath + "/deliveryWindowOptions/" + window_.value + "/confirmation");
          await operation("POST", base + "/transportationOptions/confirmation", {
            transportationSelections: [{ shipmentId: shipment.shipmentId, transportationOptionId: mode.value, contactInformation: contact }],
          });
          await reload("Transport confirmed. Print the labels and ship.");
        }),
      );
    });

    return [plannedItems(context), section("Step 4: transport", formRow(ready, contactName), formRow(phone, email), find), choices];
  }

  async function trackingStep(context) {
    const { base, shipment, names, reload } = context;
    const boxes = await inboundList(base + "/shipments/" + shipment.shipmentId + "/boxes", "boxes");
    const number = shipment.shipmentConfirmationId;
    const received = (await api("GET", "/fba/inbound/v0/shipments/" + number + "/items?MarketplaceId=" + MARKET)).payload.ItemData;
    const closed = shipment.status === "CLOSED";
    const difference = (row) => {
      const gap = row.QuantityShipped - row.QuantityReceived;
      if (gap === 0) return "complete";
      if (gap < 0) return -gap + " extra";
      return closed ? gap + " MISSING" : gap + " still to come";
    };

    const labels = action("Open carton labels", "btn-normal", async () => {
      const data = await api("GET", "/fba/inbound/v0/shipments/" + number + "/labels?PageType=PackageLabel_A4_2&LabelType=UNIQUE");
      window.open(new URL(data.payload.DownloadURL).pathname, "_blank");
    });

    const detail = (shipment.trackingDetails && shipment.trackingDetails.ltlTrackingDetail) || {};
    const lading = field("Bill of lading number *", { id: "mie-lading", type: "text", value: detail.billOfLadingNumber || "", disabled: closed });
    const freight = field("Freight bill (PRO) number *", { id: "mie-freight", type: "text", value: (detail.freightBillNumber || [])[0] || "", disabled: closed });
    const track =
      !closed &&
      action("Send tracking to Amazon", "btn-primary", async () => {
        required([lading.input, freight.input]);
        await operation("PUT", base + "/shipments/" + shipment.shipmentId + "/trackingDetails", {
          trackingDetails: { ltlTrackingDetail: { billOfLadingNumber: lading.input.value.trim(), freightBillNumber: [freight.input.value.trim()] } },
        });
        await reload("Tracking details sent.");
      });

    return [
      table(
        ["Detail", "Value"],
        [
          ["Status", LABELS[shipment.status] || shipment.status],
          ["Amazon shipment number", number],
          ["Going to", shipment.destination.warehouseId || "-"],
          ["Cartons", boxes.length],
        ],
      ),
      section(
        "Sent and received",
        table(["Product", "Sent", "Received", "Difference"], received.map((row) => [names[row.SellerSKU] || row.SellerSKU, row.QuantityShipped, row.QuantityReceived, difference(row)])),
      ),
      section(
        "Cartons",
        table(
          ["Box ID", "Contents", "Size", "Weight"],
          boxes.map((box) => [
            box.boxId,
            (box.items || []).map((i) => (names[i.msku] || i.msku) + " x " + i.quantity).join(", "),
            box.dimensions.length + " x " + box.dimensions.width + " x " + box.dimensions.height + " " + box.dimensions.unitOfMeasurement.toLowerCase(),
            box.weight.value + " " + box.weight.unit.toLowerCase(),
          ]),
        ),
        labels,
      ),
      section("Tracking", formRow(lading, freight), track),
      !closed && simulation(shipment, received, reload),
    ];
  }

  // Amazon moves a real shipment itself. In the sandbox somebody has to.
  function simulation(shipment, received, reload) {
    const options = MOVES.filter((status) => FLOW.indexOf(status) >= FLOW.indexOf(shipment.status) && (status !== shipment.status || status === "RECEIVING"));
    const status = h("select", { id: "mie-sim-status" }, options.map((value) => h("option", { value }, LABELS[value])));
    const counts = received.map((row) => h("input", { type: "number", min: "0", step: "1", value: row.QuantityReceived || row.QuantityShipped, "aria-label": "Received units of " + row.SellerSKU }));
    const countTable = table(["SKU", "Total received so far"], received.map((row, i) => [row.SellerSKU, counts[i]]));
    const receives = () => ["CHECKED_IN", "RECEIVING", "CLOSED"].includes(status.value);
    const toggle = () => (countTable.style.display = receives() ? "" : "none");
    status.addEventListener("change", toggle);
    toggle();

    return h(
      "div",
      { class: "order-form-section mie-simulate" },
      h("div", { class: "order-form-section-title" }, "Sandbox only: act as Amazon"),
      h("p", { class: "mie-hint" }, "Real Amazon updates these by itself."),
      formRow(h("div", { class: "order-form-field" }, h("label", { for: "mie-sim-status" }, "Move shipment to"), status)),
      countTable,
      action("Update status", "btn-normal", async () => {
        const body = { status: status.value };
        if (receives()) {
          if (counts.some((input) => input.value === "" || Number(input.value) < 0)) throw new Error("Enter the received units");
          body.received = Object.fromEntries(received.map((row, i) => [row.SellerSKU, Number(counts[i].value)]));
        }
        await api("PUT", "/manage/inbound/shipments/" + shipment.shipmentConfirmationId + "/status", body);
        await reload("Status updated.");
      }),
    );
  }

  // ---------- wiring ----------

  $("mie-products-new").addEventListener("click", newProductForm);
  $("mie-products-catalog").addEventListener("click", catalogForm);
  $("mie-products-refresh").addEventListener("click", loadProducts);
  $("mie-shipments-new").addEventListener("click", () => newShipmentForm().catch((e) => show($("mie-shipments-detail"), message("error", e.message))));
  $("mie-shipments-refresh").addEventListener("click", async () => {
    await loadShipments();
    if (selectedPlan) await openPlan(selectedPlan);
  });
  $("tab-products").addEventListener("click", loadProducts);
  $("tab-shipments").addEventListener("click", async () => {
    try {
      await fetchProducts();
    } catch (error) {
      // Product names are only used for display; the list reports its own errors.
    }
    await loadShipments();
    if (selectedPlan) await openPlan(selectedPlan);
  });
})();
