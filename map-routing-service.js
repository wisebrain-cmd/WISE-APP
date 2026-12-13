"use strict";

const MODES = new Set(["driving", "walking", "cycling"]);

function parseRouteCoordinate(value, name) {
  const pair = Array.isArray(value) ? value : [];
  const latitude = Number(pair[0]);
  const longitude = Number(pair[1]);
  if (pair.length !== 2 || !Number.isFinite(latitude) || !Number.isFinite(longitude)
    || latitude < -90 || latitude > 90 || longitude < -180 || longitude > 180) {
    const error = new Error(`${name} must include a valid latitude and longitude.`);
    error.statusCode = 400;
    throw error;
  }
  return { latitude, longitude };
}

function parseRouteProfiles(value = "driving=driving") {
  const profiles = new Map();
  for (const entry of String(value).split(",")) {
    const [mode, profile] = entry.trim().split("=").map(part => part.trim());
    if (MODES.has(mode) && profile && /^[a-z0-9_-]{1,30}$/i.test(profile)) profiles.set(mode, profile);
  }
  return profiles;
}

function cleanText(value, maxLength = 120) {
  return typeof value === "string" ? value.trim().replace(/\s+/g, " ").slice(0, maxLength) : "";
}

function routeInstruction(step) {
  const maneuver = step?.maneuver || {};
  const type = cleanText(maneuver.type, 30).toLowerCase();
  const modifier = cleanText(maneuver.modifier, 30).toLowerCase();
  const road = cleanText(step?.name, 120);
  if (type === "arrive") return "Arrive at your destination";
  if (type === "depart") return road ? `Start on ${road}` : "Start your journey";
  if (type === "roundabout" || type === "rotary") {
    const exit = Number.isInteger(maneuver.exit) ? `, take exit ${maneuver.exit}` : "";
    return `Enter the roundabout${exit}${road ? ` onto ${road}` : ""}`;
  }
  if (type === "merge") return `Merge${modifier ? ` ${modifier}` : ""}${road ? ` onto ${road}` : ""}`;
  if (type === "fork" || type === "on ramp" || type === "off ramp") {
    return `${type === "fork" ? "Keep" : type === "on ramp" ? "Take the ramp" : "Exit"}${modifier ? ` ${modifier}` : ""}${road ? ` onto ${road}` : ""}`;
  }
  if (type === "continue" || type === "new name") return `Continue${modifier ? ` ${modifier}` : ""}${road ? ` on ${road}` : ""}`;
  if (type.includes("turn") || type === "end of road") {
    const direction = modifier || "ahead";
    return `${type === "end of road" ? "At the end of the road, turn" : "Turn"} ${direction}${road ? ` onto ${road}` : ""}`;
  }
  return road ? `Continue on ${road}` : "Continue along the route";
}

function normalizeOsrmResponse(payload) {
  if (!payload || payload.code !== "Ok" || !Array.isArray(payload.routes) || !payload.routes.length) {
    const code = payload?.code || "NoRoute";
    const error = new Error(code === "NoRoute" ? "No route was found for these locations." : "The routing service could not calculate this route.");
    error.code = code;
    error.statusCode = code === "NoRoute" ? 422 : 502;
    throw error;
  }

  const routes = payload.routes.slice(0, 3).map((route, index) => {
    const coordinates = route?.geometry?.coordinates;
    if (!Array.isArray(coordinates) || coordinates.length < 2 || coordinates.length > 12000
      || coordinates.some(point => !Array.isArray(point) || point.length < 2
        || !Number.isFinite(point[0]) || !Number.isFinite(point[1])
        || Math.abs(point[0]) > 180 || Math.abs(point[1]) > 90)) {
      throw new Error("The routing service returned invalid route geometry.");
    }
    const legs = Array.isArray(route.legs) ? route.legs : [];
    const steps = legs.flatMap(leg => Array.isArray(leg.steps) ? leg.steps : []).map(step => ({
      instruction: routeInstruction(step),
      road: cleanText(step.name, 120),
      distance: Number.isFinite(step.distance) ? step.distance : 0,
      duration: Number.isFinite(step.duration) ? step.duration : 0
    })).filter(step => step.distance > 0 || step.instruction.startsWith("Arrive"));
    return {
      id: index,
      distance: Number.isFinite(route.distance) ? route.distance : 0,
      duration: Number.isFinite(route.duration) ? route.duration : 0,
      summary: cleanText(legs.map(leg => leg.summary).filter(Boolean).join(" · "), 240),
      geometry: { type: "LineString", coordinates },
      steps
    };
  });
  return routes;
}

module.exports = { parseRouteCoordinate, parseRouteProfiles, routeInstruction, normalizeOsrmResponse };
