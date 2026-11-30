// Remembers ids returned by scenario steps and fills {placeholders} in later steps.
(function (global) {
  const vars = {};
  const PLACEHOLDER = /\{([A-Za-z0-9]+)\}/g;

  function fill(text) {
    const missing = [];
    const filled = text.replace(PLACEHOLDER, function (match, name) {
      if (vars[name] === undefined) {
        missing.push(name);
        return match;
      }
      return vars[name];
    });
    return { text: filled, missing: missing };
  }

  function keep(name, value) {
    if (typeof value === "string" && value) vars[name] = value;
  }

  function first(list) {
    return Array.isArray(list) && list.length ? list[0] : {};
  }

  function capture(data) {
    if (!data || typeof data !== "object") return;
    // A new plan makes the ids of the previous one meaningless.
    if (data.inboundPlanId && data.operationId) Object.keys(vars).forEach(function (k) { delete vars[k]; });
    keep("operationId", data.operationId);
    if (data.operationId) keep("inboundPlanId", data.inboundPlanId);
    keep("packingOptionId", first(data.packingOptions).packingOptionId);
    keep("packingGroupId", (first(data.packingOptions).packingGroups || [])[0]);
    keep("placementOptionId", first(data.placementOptions).placementOptionId);
    keep("shipmentId", (first(data.placementOptions).shipmentIds || [])[0]);
    keep("transportationOptionId", first(data.transportationOptions).transportationOptionId);
    keep("deliveryWindowOptionId", first(data.deliveryWindowOptions).deliveryWindowOptionId);
    keep("shipmentConfirmationId", data.shipmentConfirmationId);
    if (Array.isArray(data.boxes) && data.boxes.length) {
      keep("boxId", data.boxes[0].boxId);
      keep("boxId2", (data.boxes[1] || data.boxes[0]).boxId);
    }
  }

  global.ScenarioVars = { fill: fill, capture: capture };
})(typeof window !== "undefined" ? window : globalThis);
