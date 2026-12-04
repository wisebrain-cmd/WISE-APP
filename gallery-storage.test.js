"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const sharp = require("sharp");
const { createGalleryStorage, prepareImage } = require("./gallery-storage");

test("gallery storage remains disabled until durable object storage is configured", () => {
  assert.equal(createGalleryStorage({}).available, false);
  assert.throws(() => createGalleryStorage({ GALLERY_S3_BUCKET: "photos" }), /Configure GALLERY_S3_BUCKET/);
  assert.throws(() => createGalleryStorage({
    GALLERY_S3_BUCKET: "photos",
    GALLERY_S3_REGION: "auto",
    GALLERY_S3_PUBLIC_URL: "http://images.example.com"
  }), /must be an HTTPS URL/);
});

test("gallery image processing validates formats and creates bounded WebP derivatives", async () => {
  const png = await sharp({
    create: { width: 3000, height: 1000, channels: 3, background: { r: 30, g: 90, b: 60 } }
  }).png().toBuffer();
  const prepared = await prepareImage(png, "image/png");
  const masterMetadata = await sharp(prepared.master).metadata();
  const thumbnailMetadata = await sharp(prepared.thumbnail).metadata();

  assert.equal(masterMetadata.format, "webp");
  assert.equal(thumbnailMetadata.format, "webp");
  assert.equal(prepared.width, 2400);
  assert.equal(prepared.height, 800);
  assert.ok(thumbnailMetadata.width <= 720);
  assert.match(prepared.hash, /^[a-f0-9]{64}$/);

  await assert.rejects(() => prepareImage(Buffer.from("not an image"), "image/png"), /valid supported image/);
  await assert.rejects(() => prepareImage(png, "image/svg+xml"), /Only JPEG, PNG, and WebP/);
});
