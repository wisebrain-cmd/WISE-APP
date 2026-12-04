"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const { createDatabase } = require("./database");

test("gallery schema rejects globally reused images and multiple featured photos per destination", async t => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "wse-gallery-db-"));
  const database = createDatabase({ dataDir, databaseUrl: "", production: false, syncAdminRoles: false });
  t.after(async () => {
    await database.close();
    await fs.rm(dataDir, { recursive: true, force: true });
  });
  await database.ready;

  const insert = (id, locationId, imageHash, featured = 0) => database.run(`INSERT INTO gallery_photos (
    id, location_id, image_url, thumbnail_url, title, source_name, source_url, license,
    image_hash, is_featured, image_width, image_height
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, [
    id, locationId, "https://images.example/photo.webp", "https://images.example/thumb.webp",
    "Photo", "Photographer", "https://source.example/photo", "CC BY 4.0", imageHash, featured, 1600, 900
  ]);
  await insert("gallery-photo-1", "geonames-1", "hash-1", 1);
  await assert.rejects(() => insert("gallery-photo-2", "geonames-2", "hash-1"), /UNIQUE constraint failed/);
  await insert("gallery-photo-3", "geonames-1", "hash-3");
  await assert.rejects(() => insert("gallery-photo-4", "geonames-1", "hash-4", 1), /UNIQUE constraint failed/);
  assert.equal((await database.all("SELECT id FROM gallery_photos")).length, 2);
});
