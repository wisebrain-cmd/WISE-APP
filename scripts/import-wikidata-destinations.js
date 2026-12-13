"use strict";

require("dotenv").config();

const crypto = require("node:crypto");
const path = require("node:path");
const { createDatabase } = require("../database");
const bundledCatalog = require("../locations.json");

const WIKIDATA_ENDPOINT = "https://query.wikidata.org/sparql";
const COMMONS_ENDPOINT = "https://commons.wikimedia.org/w/api.php";
const USER_AGENT = "WSE-Adventures/1.0 (licensed destination photography)";
const PHOTO_TARGET = 3;
const CATEGORY_BY_CLASS = new Map([
  ["Q570116", "attractions"],
  ["Q33506", "museums"],
  ["Q46169", "nature"],
  ["Q839954", "historical"],
  ["Q9259", "historical"],
  ["Q40080", "beaches"],
  ["Q8502", "nature"],
  ["Q34038", "nature"],
  ["Q23442", "nature"],
  ["Q1370598", "historical"],
  ["Q27686", "hotels"],
  ["Q875157", "hotels"]
]);

function parseArgs(argv) {
  const options = { apply: false, postgres: false, limit: 2000, offset: 0, delayMs: 1000 };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--apply") options.apply = true;
    else if (argument === "--postgres") options.postgres = true;
    else if (["--limit", "--offset", "--delay-ms"].includes(argument)) {
      const value = Number(argv[index + 1]);
      if (!Number.isSafeInteger(value) || value < 0) throw new Error(`${argument} must be a non-negative integer.`);
      if (argument === "--limit" && (value < 1 || value > 2000)) throw new Error("--limit must be from 1 to 2000.");
      if (argument === "--delay-ms" && value < 1000) throw new Error("--delay-ms must be at least 1000 to respect Commons API limits.");
      options[argument === "--limit" ? "limit" : argument === "--offset" ? "offset" : "delayMs"] = value;
      index += 1;
    } else {
      throw new Error(`Unknown argument: ${argument}`);
    }
  }
  return options;
}

function sparqlQuery(limit, offset, continentId = "", countryId = "", classId = "") {
  const continentFilter = continentId ? `FILTER(?continent = wd:${continentId})` : "";
  const countryFilter = countryId ? `FILTER(?country = wd:${countryId})` : "";
  const classes = classId
    ? `VALUES ?class { wd:${classId} }`
    : `VALUES ?class {
        wd:Q570116 wd:Q33506 wd:Q46169 wd:Q839954 wd:Q9259 wd:Q40080
        wd:Q8502 wd:Q34038 wd:Q23442 wd:Q1370598 wd:Q27686 wd:Q875157
      }`;
  return `
    SELECT ?item ?itemLabel ?itemDescription ?coordinate ?countryLabel ?countryCode
      ?adminLabel ?continentLabel ?class
    WHERE {
      ${classes}
      ?item wdt:P31/wdt:P279* ?class;
        wdt:P625 ?coordinate;
        wdt:P17 ?country.
      ?country wdt:P30 ?continent;
        wdt:P297 ?countryCode.
      ${continentFilter}
      ${countryFilter}
      OPTIONAL { ?item wdt:P131 ?admin. }
      OPTIONAL { ?item schema:description ?itemDescription. FILTER(LANG(?itemDescription) = "en") }
      SERVICE wikibase:label {
        bd:serviceParam wikibase:language "en".
        ?item rdfs:label ?itemLabel.
        ?country rdfs:label ?countryLabel.
        ?continent rdfs:label ?continentLabel.
        ?admin rdfs:label ?adminLabel.
      }
    }
    LIMIT ${limit}
    OFFSET ${offset}
  `;
}

async function fetchJson(url, { timeoutMs = 30000, ...options } = {}) {
  const response = await fetch(url, {
    ...options,
    headers: {
      "User-Agent": USER_AGENT,
      Accept: "application/json",
      ...(options.headers || {})
    },
    signal: AbortSignal.timeout(timeoutMs)
  });
  if (!response.ok) throw new Error(`Source returned HTTP ${response.status}.`);
  return response.json();
}

function bindingValue(binding, key) {
  return binding?.[key]?.value || "";
}

function parseCoordinate(value) {
  const match = String(value).match(/Point\(\s*(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)\s*\)/);
  if (!match) return null;
  const longitude = Number(match[1]);
  const latitude = Number(match[2]);
  if (!Number.isFinite(latitude) || latitude < -90 || latitude > 90
    || !Number.isFinite(longitude) || longitude < -180 || longitude > 180) return null;
  return { latitude, longitude };
}

function wikidataId(uri) {
  const match = String(uri).match(/\/(Q\d+)$/);
  return match ? match[1] : "";
}

function normalizeDestination(binding) {
  const itemId = wikidataId(bindingValue(binding, "item"));
  const coordinate = parseCoordinate(bindingValue(binding, "coordinate"));
  const countryCode = bindingValue(binding, "countryCode").toLocaleUpperCase();
  const classId = wikidataId(bindingValue(binding, "class"));
  const name = bindingValue(binding, "itemLabel").trim();
  const country = bindingValue(binding, "countryLabel").trim();
  const description = bindingValue(binding, "itemDescription").trim();
  if (!itemId || !coordinate || !name || !country || !description || !/^[A-Z]{2}$/.test(countryCode)) return null;
  return {
    itemId,
    name,
    description,
    ...coordinate,
    country,
    countryCode,
    city: bindingValue(binding, "adminLabel").trim(),
    continent: bindingValue(binding, "continentLabel").trim(),
    category: CATEGORY_BY_CLASS.get(classId) || "attractions",
    sourceUrl: `https://www.wikidata.org/wiki/${itemId}`
  };
}

function normalizeImageText(value) {
  return String(value || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    .toLocaleLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

function matchesDestinationName(photo, destination) {
  const name = normalizeImageText(destination.name);
  const photoText = normalizeImageText(`${photo.title} ${photo.description}`);
  return name.length >= 4 && photoText.includes(name);
}

function safeCommonsUrl(value, hosts) {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && hosts.includes(url.hostname) ? url.href : "";
  } catch {
    return "";
  }
}

function extractPhoto(page, destination, geodata = null) {
  const info = page?.imageinfo?.[0];
  if (!info?.sha1) return null;
  const metadata = info.extmetadata || {};
  const imageUrl = safeCommonsUrl(info.url, ["upload.wikimedia.org"]);
  const thumbnailUrl = safeCommonsUrl(info.thumburl, ["thumb.wikimedia.org", "upload.wikimedia.org"]);
  const sourceUrl = safeCommonsUrl(info.descriptionurl, ["commons.wikimedia.org"]);
  const licenseUrl = safeCommonsUrl(metadata.LicenseUrl?.value, [
    "creativecommons.org", "www.gnu.org", "gnu.org", "artlibre.org", "commons.wikimedia.org"
  ]);
  const license = String(metadata.LicenseShortName?.value || "").replace(/<[^>]*>/g, "").trim().slice(0, 100);
  const width = Number(info.width);
  const height = Number(info.height);
  const title = String(page.title || "").replace(/^File:/, "");
  const description = String(metadata.ImageDescription?.value || "").replace(/<[^>]*>/g, "").trim().slice(0, 500);
  if (!imageUrl || !thumbnailUrl || !sourceUrl || !license || !licenseUrl
    || !Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width < 640 || height < 360
    || !matchesDestinationName({ title, description }, destination)) return null;
  return {
    imageHash: info.sha1,
    imageUrl,
    thumbnailUrl,
    sourceUrl,
    license,
    licenseUrl,
    title: title.slice(0, 240),
    description,
    photographer: String(metadata.Artist?.value || "").replace(/<[^>]*>/g, "").trim().slice(0, 240),
    width,
    height,
    latitude: geodata ? Number(geodata.lat) : destination.latitude,
    longitude: geodata ? Number(geodata.lon) : destination.longitude
  };
}

async function fetchCommonsPhotos(destination, delayMs) {
  const params = new URLSearchParams({
    action: "query",
    format: "json",
    list: "geosearch",
    gscoord: `${destination.latitude}|${destination.longitude}`,
    gsradius: "10000",
    gsnamespace: "6",
    gslimit: "50"
  });
  const geo = await fetchJson(`${COMMONS_ENDPOINT}?${params}`);
  await new Promise(resolve => setTimeout(resolve, delayMs));
  const pages = geo.query?.geosearch || [];
  if (!pages.length) return [];
  const imageParams = new URLSearchParams({
    action: "query",
    format: "json",
    pageids: pages.map(page => page.pageid).join("|"),
    prop: "imageinfo",
    iiprop: "url|extmetadata|size|sha1",
    iiurlwidth: "1600"
  });
  const payload = await fetchJson(`${COMMONS_ENDPOINT}?${imageParams}`);
  const geoById = new Map(pages.map(page => [Number(page.pageid), page]));
  const candidates = Object.values(payload.query?.pages || {})
    .map(page => extractPhoto(page, destination, geoById.get(Number(page.pageid))))
    .filter(Boolean);
  const verified = [];
  for (const candidate of candidates) {
    const response = await fetch(candidate.thumbnailUrl, {
      method: "HEAD",
      headers: { "User-Agent": USER_AGENT },
      signal: AbortSignal.timeout(10000)
    });
    if (response.ok
      && safeCommonsUrl(response.url, ["thumb.wikimedia.org", "upload.wikimedia.org"])
      && response.headers.get("content-type")?.toLocaleLowerCase().startsWith("image/")) {
      verified.push(candidate);
      if (verified.length === PHOTO_TARGET) break;
    }
  }
  return [...new Map(verified.map(photo => [photo.imageHash, photo])).values()];
}

function deterministicLocationId(itemId) {
  const namespace = Buffer.from("6ba7b8119dad11d180b400c04fd430c8", "hex");
  const digest = crypto.createHash("sha1").update(namespace).update(itemId).digest().subarray(0, 16);
  digest[6] = (digest[6] & 0x0f) | 0x50;
  digest[8] = (digest[8] & 0x3f) | 0x80;
  const uuid = digest.toString("hex");
  return `wse-${uuid.slice(0, 8)}-${uuid.slice(8, 12)}-${uuid.slice(12, 16)}-${uuid.slice(16, 20)}-${uuid.slice(20)}`;
}

async function wikidataCandidates(limit, offset, continentId = "", countryId = "") {
  const query = sparqlQuery(limit, offset, continentId, countryId);
  const url = `${WIKIDATA_ENDPOINT}?query=${encodeURIComponent(query)}&format=json`;
  const payload = await fetchJson(url, {
    headers: { Accept: "application/sparql+json" },
    timeoutMs: 120000
  });
  const unique = new Map();
  for (const binding of payload.results?.bindings || []) {
    const destination = normalizeDestination(binding);
    if (destination && !unique.has(destination.itemId)) unique.set(destination.itemId, destination);
  }
  return [...unique.values()];
}

async function wikidataCandidatesByClass(limit, offset) {
  const classIds = [...CATEGORY_BY_CLASS.keys()];
  const perClassLimit = Math.max(1, Math.ceil(limit / classIds.length));
  const unique = new Map();
  for (const [index, classId] of classIds.entries()) {
    const query = sparqlQuery(perClassLimit, offset, "", "", classId);
    const url = `${WIKIDATA_ENDPOINT}?query=${encodeURIComponent(query)}&format=json`;
    const payload = await fetchJson(url, {
      headers: { Accept: "application/sparql+json" },
      timeoutMs: 120000
    });
    for (const binding of payload.results?.bindings || []) {
      const place = normalizeDestination(binding);
      if (place) unique.set(place.itemId, place);
    }
    if (unique.size >= limit) break;
    if (index < classIds.length - 1) await new Promise(resolve => setTimeout(resolve, 1000));
  }
  return [...unique.values()];
}

async function importDestinations({ db, limit, offset, delayMs, apply }) {
  const ghanaLimit = Math.ceil(limit * 0.1);
  const candidateLimit = Math.min(Math.ceil(limit * 1.25), 2500);
  const ghana = await wikidataCandidates(ghanaLimit, offset, "Q15", "Q117");
  const rest = await wikidataCandidatesByClass(candidateLimit, offset);
  rest.sort((left, right) => Number(right.continent === "Africa") - Number(left.continent === "Africa"));
  const candidates = [...new Map([...ghana, ...rest].map(place => [place.itemId, place])).values()].slice(0, candidateLimit);
  const usedImageHashes = new Set();
  const results = {
    candidates: candidates.length,
    added: 0,
    alreadyPresent: 0,
    withoutThreePhotos: 0,
    duplicateLocations: 0,
    failedPhotographs: 0,
    photographs: 0,
    completeGalleries: 0,
    countries: new Set(),
    dryRun: !apply
  };

  for (const place of candidates) {
    const id = deterministicLocationId(place.itemId);
    const existing = await db.get("SELECT id FROM map_locations WHERE source_ref = ?", [place.itemId]);
    if (existing) {
      results.alreadyPresent += 1;
      continue;
    }
    const duplicate = await db.get(`SELECT id FROM map_locations WHERE LOWER(name) = LOWER(?)
      AND (LOWER(country) = LOWER(?) OR LOWER(address) = LOWER(?))
      AND latitude BETWEEN ? AND ? AND longitude BETWEEN ? AND ? LIMIT 1`, [
      place.name, place.country, place.country, place.latitude - 0.02, place.latitude + 0.02,
      place.longitude - 0.02, place.longitude + 0.02
    ]);
    const cityDuplicate = bundledCatalog.some(city => city.countryCode === place.countryCode
      && normalizeImageText(city.name) === normalizeImageText(place.name)
      && Math.abs(city.latitude - place.latitude) <= 0.05
      && Math.abs(city.longitude - place.longitude) <= 0.05);
    if (duplicate || cityDuplicate) {
      results.duplicateLocations += 1;
      continue;
    }

    let photos;
    try {
      photos = await fetchCommonsPhotos(place, delayMs);
    } catch (error) {
      console.warn(`Photo check failed for ${place.name} (${place.itemId}): ${error.message}`);
      results.failedPhotographs += 1;
      continue;
    }
    if (photos.length < PHOTO_TARGET) {
      results.withoutThreePhotos += 1;
      continue;
    }
    const hashes = photos.map(photo => photo.imageHash);
    const existingPhotos = await db.all(`SELECT image_hash AS imageHash FROM gallery_photos
      WHERE image_hash IN (${hashes.map(() => "?").join(",")})`, hashes);
    const existingHashes = new Set(existingPhotos.map(photo => photo.imageHash));
    photos = photos.filter(photo => !existingHashes.has(photo.imageHash) && !usedImageHashes.has(photo.imageHash));
    if (photos.length < PHOTO_TARGET) {
      results.withoutThreePhotos += 1;
      continue;
    }
    if (!apply) {
      photos.forEach(photo => usedImageHashes.add(photo.imageHash));
      results.added += 1;
      results.photographs += PHOTO_TARGET;
      results.completeGalleries += 1;
      results.countries.add(place.countryCode);
      continue;
    }

    const insertResult = await db.run(`INSERT INTO map_locations (
      id, name, latitude, longitude, category, address, description, region, tags_json,
      source_ref, source_url, country, country_code, city, continent, is_active
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)
    ON CONFLICT DO NOTHING`, [
      id, place.name, place.latitude, place.longitude, place.category, place.country,
      place.description, place.city, JSON.stringify([place.continent]), place.itemId,
      place.sourceUrl, place.country, place.countryCode, place.city, place.continent
    ]);
    if (!insertResult.changes) {
      results.alreadyPresent += 1;
      continue;
    }
    const inserted = await db.get("SELECT id FROM map_locations WHERE source_ref = ?", [place.itemId]);
    if (!inserted) {
      results.alreadyPresent += 1;
      continue;
    }

    for (const [index, photo] of photos.entries()) {
      await db.run(`INSERT INTO gallery_photos (
        id, location_id, image_url, thumbnail_url, title, description, photographer,
        source_name, source_url, license, license_url, category, image_hash,
        review_status, is_featured, display_order, image_width, image_height
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 'Wikimedia Commons', ?, ?, ?, ?, ?, 'verified', ?, ?, ?, ?)
      ON CONFLICT DO NOTHING`, [
        crypto.randomUUID(), id, photo.imageUrl, photo.thumbnailUrl, photo.title, photo.description,
        photo.photographer, photo.sourceUrl, photo.license, photo.licenseUrl, place.category,
        photo.imageHash, Number(index === 0), index, photo.width, photo.height
      ]);
    }
    const savedPhotos = await db.get(`SELECT COUNT(*) AS total FROM gallery_photos
      WHERE location_id = ? AND review_status = 'verified'`, [id]);
    const savedCount = Number(savedPhotos?.total || 0);
    if (savedCount < PHOTO_TARGET) {
      await db.run("DELETE FROM gallery_photos WHERE location_id = ?", [id]);
      await db.run("DELETE FROM map_locations WHERE id = ? AND source_ref = ?", [id, place.itemId]);
      results.withoutThreePhotos += 1;
      continue;
    }
    photos.forEach(photo => usedImageHashes.add(photo.imageHash));
    results.added += 1;
    results.photographs += savedCount;
    results.completeGalleries += 1;
    results.countries.add(place.countryCode);
  }
  results.countries = results.countries.size;
  return results;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.postgres && !process.env.DATABASE_URL) {
    throw new Error("--postgres requires DATABASE_URL.");
  }
  const databaseUrl = options.postgres ? process.env.DATABASE_URL : undefined;
  const db = createDatabase({
    databaseUrl,
    production: false,
    dataDir: process.env.DATA_DIR || path.join(__dirname, "..", "data"),
    syncAdminRoles: false
  });
  try {
    await db.ready;
    const summary = await importDestinations({ db, ...options });
    console.log(JSON.stringify(summary, null, 2));
  } finally {
    await db.close();
  }
}

if (require.main === module) {
  main().catch(error => {
    console.error(error.message || error);
    process.exitCode = 1;
  });
}

module.exports = {
  CATEGORY_BY_CLASS,
  deterministicLocationId,
  matchesDestinationName,
  normalizeImageText,
  normalizeDestination,
  parseArgs,
  parseCoordinate,
  safeCommonsUrl,
  sparqlQuery
};
