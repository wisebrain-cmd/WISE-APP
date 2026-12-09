"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const initSqlJs = require("sql.js");
const { createDatabase } = require("./database");
const {
  deterministicLocationId,
  matchesDestinationName,
  normalizeDestination,
  parseArgs,
  parseCoordinate,
  safeCommonsUrl,
  sparqlQuery
} = require("./scripts/import-wikidata-destinations");

function binding(value) {
  return { value };
}

test("Wikidata importer validates coordinates, countries, and source identifiers", () => {
  assert.deepEqual(parseCoordinate("Point(-0.187 5.6037)"), { longitude: -0.187, latitude: 5.6037 });
  assert.equal(parseCoordinate("Point(181 0)"), null);
  assert.equal(parseCoordinate("5.6037,-0.187"), null);

  const place = normalizeDestination({
    item: binding("http://www.wikidata.org/entity/Q12345"),
    itemLabel: binding("Cape Coast Castle"),
    itemDescription: binding("Historic castle in Ghana"),
    coordinate: binding("Point(-1.245 5.105)"),
    countryLabel: binding("Ghana"),
    countryCode: binding("gh"),
    adminLabel: binding("Cape Coast"),
    continentLabel: binding("Africa"),
    class: binding("http://www.wikidata.org/entity/Q839954")
  });
  assert.equal(place.itemId, "Q12345");
  assert.equal(place.countryCode, "GH");
  assert.equal(place.category, "historical");
  assert.equal(place.sourceUrl, "https://www.wikidata.org/wiki/Q12345");
  assert.equal(normalizeDestination({}), null);
});

test("importer only accepts exact destination-name photo matches and trusted Commons URLs", () => {
  const place = { name: "Cape Coast Castle" };
  assert.equal(matchesDestinationName({ title: "Cape Coast Castle from the sea" }, place), true);
  assert.equal(matchesDestinationName({ title: "Ghanaian coastal castle" }, place), false);
  assert.equal(safeCommonsUrl("https://upload.wikimedia.org/file.jpg", ["upload.wikimedia.org"]), "https://upload.wikimedia.org/file.jpg");
  assert.equal(safeCommonsUrl("http://upload.wikimedia.org/file.jpg", ["upload.wikimedia.org"]), "");
  assert.equal(safeCommonsUrl("https://example.com/file.jpg", ["upload.wikimedia.org"]), "");
});

test("importer arguments cap work and keep write mode explicit", () => {
  assert.deepEqual(parseArgs(["--limit", "25", "--offset", "100"]), {
    apply: false, postgres: false, limit: 25, offset: 100, delayMs: 1000
  });
  assert.equal(parseArgs(["--apply"]).apply, true);
  assert.throws(() => parseArgs(["--limit", "2001"]), /from 1 to 2000/);
  assert.throws(() => parseArgs(["--delay-ms", "1"]), /at least 1000/);
  assert.throws(() => parseArgs(["--unexpected"]), /Unknown argument/);
  assert.match(deterministicLocationId("Q123"), /^wse-[0-9a-f-]{36}$/);
  assert.equal(deterministicLocationId("Q123"), deterministicLocationId("Q123"));
  assert.match(sparqlQuery(5, 0, "Q15"), /FILTER\(\?continent = wd:Q15\)/);
});

test("location source metadata is added to an existing SQLite location table", async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "wse-location-import-"));
  fs.mkdirSync(dataDir, { recursive: true });
  const SQL = await initSqlJs();
  const oldDatabase = new SQL.Database();
  oldDatabase.run(`CREATE TABLE map_locations (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, latitude REAL NOT NULL, longitude REAL NOT NULL,
    category TEXT NOT NULL, address TEXT NOT NULL DEFAULT '', description TEXT NOT NULL DEFAULT '',
    image_data TEXT, website TEXT NOT NULL DEFAULT '', opening_hours TEXT NOT NULL DEFAULT '',
    price TEXT NOT NULL DEFAULT '', region TEXT NOT NULL DEFAULT '', tags_json TEXT NOT NULL DEFAULT '[]',
    amenities_json TEXT NOT NULL DEFAULT '[]', accessibility_json TEXT NOT NULL DEFAULT '[]',
    featured INTEGER NOT NULL DEFAULT 0, seasonal INTEGER NOT NULL DEFAULT 0, is_active INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  )`);
  fs.writeFileSync(path.join(dataDir, "wise.db"), Buffer.from(oldDatabase.export()));
  oldDatabase.close();
  const db = createDatabase({ dataDir, production: false, syncAdminRoles: false });
  try {
    await db.ready;
    const columns = await db.all("PRAGMA table_info(map_locations)");
    for (const column of ["source_ref", "source_url", "country", "country_code", "city", "continent"]) {
      assert.ok(columns.some(item => item.name === column), `missing ${column}`);
    }
    await db.run(`INSERT INTO map_locations (id, name, latitude, longitude, category, source_ref)
      VALUES ('wse-00000000-0000-5000-8000-000000000001', 'Test destination', 0, 0, 'attractions', 'Q123')`);
    await assert.rejects(() => db.run(`INSERT INTO map_locations (id, name, latitude, longitude, category, source_ref)
      VALUES ('wse-00000000-0000-5000-8000-000000000002', 'Duplicate source', 1, 1, 'attractions', 'Q123')`));
  } finally {
    await db.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
