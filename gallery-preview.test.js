const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

function createPreview(fetch) {
  const window = {};
  const source = fs.readFileSync(path.join(__dirname, "gallery-preview.js"), "utf8");
  vm.runInNewContext(source, { window, fetch, encodeURIComponent });
  return window.WseGalleryPreview;
}

test("gallery fallback preserves existing photos and tries distinct alternatives in order", () => {
  const preview = createPreview(async () => { throw new Error("not used"); });
  const image = {
    src: "https://images.example/existing.jpg",
    currentSrc: "https://images.example/existing.jpg",
    hidden: false,
    getAttribute(name) { return name === "src" ? this.src : null; }
  };
  const fallback = { hidden: true, textContent: "" };
  preview.applyPhotoFallback(image, fallback, [
    { imageUrl: image.src },
    { imageUrl: "https://images.example/first.jpg" },
    { thumbnailUrl: "https://images.example/first.jpg" },
    { imageUrl: "https://images.example/second.jpg" }
  ], "Example Place");

  image.onerror();
  assert.equal(image.src, "https://images.example/first.jpg");
  image.onerror();
  assert.equal(image.src, "https://images.example/second.jpg");
  image.onerror();
  assert.equal(image.hidden, true);
  assert.equal(fallback.hidden, false);
});

test("photo fallback can continue to another destination when every image fails", () => {
  const preview = createPreview(async () => { throw new Error("not used"); });
  const image = {
    src: "https://images.example/broken.jpg",
    currentSrc: "https://images.example/broken.jpg",
    hidden: false,
    getAttribute(name) { return name === "src" ? this.src : null; }
  };
  let exhausted = 0;
  preview.applyPhotoFallback(image, null, [
    { imageUrl: "https://images.example/alternative.jpg" }
  ], "Example Place", null, () => { exhausted += 1; });

  image.onerror();
  image.onerror();
  assert.equal(image.hidden, true);
  assert.equal(exhausted, 1);
});

test("load keeps verified gallery photos and also loads fallback-source photos", async () => {
  const calls = [];
  const preview = createPreview(async url => {
    calls.push(url);
    if (url.endsWith("/gallery")) {
      return {
        ok: true,
        json: async () => ({ photos: [{ imageUrl: "https://images.example/gallery.jpg" }], summary: { verified: 1 } })
      };
    }
    return {
      ok: true,
      json: async () => ({ source: "Wikimedia Commons", photos: [{ imageUrl: "https://images.example/fallback.jpg" }] })
    };
  });

  const result = await preview.load("geonames-1");
  assert.deepEqual(calls, [
    "/api/locations/geonames-1/gallery",
    "/api/locations/geonames-1/display-photos?limit=5"
  ]);
  assert.equal(result.photos[0].imageUrl, "https://images.example/gallery.jpg");
  assert.equal(result.displayPhotos[0].imageUrl, "https://images.example/fallback.jpg");
});

test("load requests a full photo set separately from the compact card preview", async () => {
  const calls = [];
  const preview = createPreview(async url => {
    calls.push(url);
    return {
      ok: true,
      json: async () => url.endsWith("/gallery")
        ? { photos: [], summary: { verified: 0 } }
        : { photos: [] }
    };
  });

  await preview.load("geonames-1", { limit: 20 });
  assert.deepEqual(calls, [
    "/api/locations/geonames-1/gallery",
    "/api/locations/geonames-1/display-photos?limit=20"
  ]);
});
