"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { parseRouteCoordinate, parseRouteProfiles, routeInstruction, normalizeOsrmResponse } = require("./map-routing-service");

test("route coordinates require a valid latitude and longitude", () => {
  assert.deepEqual(parseRouteCoordinate([5.6, -0.18], "start"), { latitude: 5.6, longitude: -0.18 });
  assert.throws(() => parseRouteCoordinate([91, 0], "start"), { statusCode: 400 });
  assert.throws(() => parseRouteCoordinate([0, "NaN"], "destination"), { statusCode: 400 });
});

test("only explicitly configured driving, walking, and cycling profiles are exposed", () => {
  assert.deepEqual([...parseRouteProfiles("driving=car,walking=foot,transit=bus,cycling=bad profile")], [
    ["driving", "car"], ["walking", "foot"]
  ]);
});

test("route instructions use the routing provider's maneuver and road names", () => {
  assert.equal(routeInstruction({ maneuver: { type: "turn", modifier: "right" }, name: "Independence Avenue" }), "Turn right onto Independence Avenue");
  assert.equal(routeInstruction({ maneuver: { type: "arrive" } }), "Arrive at your destination");
});

test("OSRM alternatives are bounded and normalized without inventing route data", () => {
  const route = {
    distance: 800,
    duration: 120,
    geometry: { type: "LineString", coordinates: [[-0.18, 5.6], [-0.19, 5.61]] },
    legs: [{ summary: "Independence Avenue", steps: [{ distance: 800, duration: 120, name: "Independence Avenue", maneuver: { type: "turn", modifier: "right" } }] }]
  };
  const normalized = normalizeOsrmResponse({ code: "Ok", routes: [route, route, route, route] });
  assert.equal(normalized.length, 3);
  assert.equal(normalized[0].distance, 800);
  assert.equal(normalized[0].steps[0].instruction, "Turn right onto Independence Avenue");
  assert.throws(() => normalizeOsrmResponse({ code: "NoRoute", routes: [] }), { statusCode: 422 });
  assert.throws(() => normalizeOsrmResponse({ code: "Ok", routes: [{ ...route, geometry: { coordinates: [[200, 90], [0, 0]] } }] }));
});
