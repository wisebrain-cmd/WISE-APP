const placesList = document.getElementById("places-list");
const searchInput = document.getElementById("places-search");
const cityInput = document.getElementById("places-city");
const countrySelect = document.getElementById("places-country");
const continentSelect = document.getElementById("places-continent");
const categorySelect = document.getElementById("places-category");
const typeSelect = document.getElementById("places-type");
const sortSelect = document.getElementById("places-sort");
const countLabel = document.getElementById("places-count");
const emptyMessage = document.getElementById("places-empty");
const errorMessage = document.getElementById("places-error");
const previousButton = document.getElementById("places-previous");
const nextButton = document.getElementById("places-next");
const pageLabel = document.getElementById("places-page");
const featuredGrid = document.getElementById("featured-places-grid");
const pageSize = 30;
const countryNames = new Map();
const reviewSummaries = new Map();
const featuredPlaces = new Map((window.WSE_DESTINATIONS || []).map(place => [place.id, place]));
const pendingPhotoPreviews = new Map();
const photoPreviewObserver = "IntersectionObserver" in window
  ? new IntersectionObserver(entries => {
    for (const entry of entries) {
      if (!entry.isIntersecting) continue;
      const loadPreview = pendingPhotoPreviews.get(entry.target);
      photoPreviewObserver.unobserve(entry.target);
      pendingPhotoPreviews.delete(entry.target);
      if (entry.target.isConnected) loadPreview?.();
    }
  }, { rootMargin: "300px 0px" })
  : null;
let allPlaces = [];
let currentPage = 0;

function countryName(code) {
  if (!code) return "";
  if (countryNames.has(code)) return countryNames.get(code);
  try {
    const name = new Intl.DisplayNames(["en"], { type: "region" }).of(code) || code;
    countryNames.set(code, name);
    return name;
  } catch {
    countryNames.set(code, code);
    return code;
  }
}

function isPlace(place) {
  return place && typeof place.id === "string"
    && /^(?:geonames-\d+|osm-(?:node|way|relation)-\d+|wse-[0-9a-f-]{36})$/.test(place.id)
    && typeof place.name === "string" && place.name.trim().length > 0
    && Number.isFinite(place.latitude) && place.latitude >= -90 && place.latitude <= 90
    && Number.isFinite(place.longitude) && place.longitude >= -180 && place.longitude <= 180;
}

function categoryName(place) {
  if (place.source === "GeoNames" || place.id.startsWith("geonames-")) return "City";
  return String(place.category || "Destination").replaceAll("_", " ");
}

function regionKey(place) {
  return place.countryCode || place.country || place.region || "";
}

function regionName(place) {
  return place.country || countryName(place.countryCode) || place.region || "";
}

function ratingFor(place) {
  const summary = reviewSummaries.get(place.id);
  const rating = Number(summary?.averageRating ?? place.rating);
  return Number.isFinite(rating) && rating > 0 ? rating : null;
}

function reviewCountFor(place) {
  const count = Number(reviewSummaries.get(place.id)?.reviewCount ?? place.reviewCount);
  return Number.isFinite(count) && count > 0 ? count : 0;
}

function priceFor(place) {
  const raw = typeof place.price === "string" ? place.price.trim() : "";
  const amount = raw.match(/\d+(?:[.,]\d+)?/);
  return { label: raw, amount: amount ? Number(amount[0].replace(",", ".")) : null };
}

function cacheSelectedPlace(place) {
  try {
    sessionStorage.setItem("wse-selected-place", JSON.stringify(place));
  } catch (error) {
    console.warn("Could not cache place details:", error);
  }
}

function make(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function setPhoto(place, image, fallback, badge) {
  image.addEventListener("error", () => {
    image.hidden = true;
    fallback.hidden = false;
    fallback.textContent = "Photograph temporarily unavailable";
  }, { once: true });

  const currentImage = place.image || place.imageData;
  if (typeof currentImage === "string"
    && (/^https?:\/\//i.test(currentImage) || /^data:image\/(?:png|jpeg|webp);base64,/i.test(currentImage))) {
    image.src = currentImage;
    image.alt = `Photograph of ${place.name}`;
    image.hidden = false;
    fallback.hidden = true;
  }

  if (!window.WseGalleryPreview || !/^(?:geonames-\d+|osm-(?:node|way|relation)-\d+|wse-[0-9a-f-]{36})$/.test(place.id)) {
    badge.hidden = true;
    return;
  }
  const loadPreview = () => window.WseGalleryPreview.apply(place, image, badge, fallback);
  const frame = image.parentElement;
  if (photoPreviewObserver && frame) {
    pendingPhotoPreviews.set(frame, loadPreview);
    photoPreviewObserver.observe(frame);
  } else {
    loadPreview();
  }
}

function clearPendingPhotoPreviews(container) {
  if (!photoPreviewObserver) return;
  for (const frame of pendingPhotoPreviews.keys()) {
    if (!container.contains(frame)) continue;
    photoPreviewObserver.unobserve(frame);
    pendingPhotoPreviews.delete(frame);
  }
}

function createPhoto(place, className) {
  const frame = make("span", className);
  const image = document.createElement("img");
  image.width = 800;
  image.height = 520;
  image.loading = "lazy";
  image.decoding = "async";
  image.hidden = true;
  const fallback = make("span", "place-photo-fallback", "Discover this place");
  const badge = make("span", "place-photo-count", "");
  badge.hidden = true;
  frame.append(image, fallback, badge);
  setPhoto(place, image, fallback, badge);
  return frame;
}

function descriptionFor(place) {
  return place.description || featuredPlaces.get(place.id)?.description
    || (place.source === "GeoNames" ? `Explore ${place.name} and discover what makes this destination unique.` : "");
}

function createActionLink(href, text, className = "") {
  const link = make("a", className, text);
  link.href = href;
  return link;
}

function createRating(place) {
  const rating = ratingFor(place);
  const count = reviewCountFor(place);
  if (rating === null) return null;
  return make("span", "place-card-rating", `★ ${rating.toFixed(1)}${count ? ` · ${count} ${count === 1 ? "review" : "reviews"}` : ""}`);
}

function renderFeatured() {
  if (!featuredGrid) return;
  featuredGrid.replaceChildren();
  for (const destination of window.WSE_DESTINATIONS || []) {
    const card = make("article", "featured-place-card");
    const mediaLink = createActionLink(`/places/${encodeURIComponent(destination.id)}`, "", "featured-place-media");
    mediaLink.setAttribute("aria-label", `Explore ${destination.name}`);
    mediaLink.append(createPhoto(destination, "featured-place-photo"));
    const content = make("div", "featured-place-content");
    content.append(make("p", "featured-place-region", `${destination.country} · ${destination.region}`));
    content.append(make("h3", "", destination.name));
    content.append(make("p", "featured-place-description", descriptionFor(destination)));
    const rating = createRating(destination);
    if (rating) content.append(rating);
    const actions = make("div", "featured-place-actions");
    actions.append(
      createActionLink(`/places/${encodeURIComponent(destination.id)}`, "Explore location", "place-action-primary"),
      createActionLink(`/places/${encodeURIComponent(destination.id)}#destination-photos`, "View gallery", "place-action-secondary")
    );
    card.append(mediaLink, content, actions);
    featuredGrid.append(card);
  }
}

function renderPlaces() {
  const query = searchInput.value.trim().toLocaleLowerCase();
  const city = cityInput.value.trim().toLocaleLowerCase();
  const region = countrySelect.value;
  const category = categorySelect.value;
  const type = typeSelect.value;
  const sort = sortSelect.value;
  const filtered = allPlaces.filter(place => {
    const locationText = [
      place.name, place.city, place.address, place.countryCode, countryName(place.countryCode),
      place.region, place.country, place.continent, place.category, descriptionFor(place)
    ].filter(Boolean).join(" ").toLocaleLowerCase();
    const isAttraction = ["OpenStreetMap", "WSE Adventures", "Wikidata"].includes(place.source);
    const placeRegion = regionKey(place);
    const matchesCity = !city || String(place.city
      || (place.source === "GeoNames" || place.id.startsWith("geonames-") ? place.name : place.address || ""))
      .toLocaleLowerCase().includes(city);
    return (!query || locationText.includes(query)) && matchesCity
      && (!region || placeRegion === region)
      && (!continentSelect.value || place.continent === continentSelect.value)
      && (!category || categoryName(place).toLocaleLowerCase() === category)
      && (type === "all" || type === "attraction" && isAttraction || type === "city" && !isAttraction);
  });
  filtered.sort((left, right) => {
    if (sort === "name-desc") return right.name.localeCompare(left.name);
    if (sort === "recent") {
      return (Date.parse(right.createdAt || "") || 0) - (Date.parse(left.createdAt || "") || 0)
        || left.name.localeCompare(right.name);
    }
    if (sort === "rating") {
      return (ratingFor(right) || 0) - (ratingFor(left) || 0)
        || reviewCountFor(right) - reviewCountFor(left)
        || left.name.localeCompare(right.name);
    }
    if (sort === "price") {
      const leftPrice = priceFor(left).amount;
      const rightPrice = priceFor(right).amount;
      if (leftPrice === null && rightPrice !== null) return 1;
      if (rightPrice === null && leftPrice !== null) return -1;
      return (leftPrice ?? 0) - (rightPrice ?? 0) || left.name.localeCompare(right.name);
    }
    if (sort === "population") {
      return Number(Boolean(right.featured || featuredPlaces.has(right.id))) - Number(Boolean(left.featured || featuredPlaces.has(left.id)))
        || Number(right.population || 0) - Number(left.population || 0)
        || left.name.localeCompare(right.name);
    }
    return left.name.localeCompare(right.name);
  });

  const pageCount = Math.max(1, Math.ceil(filtered.length / pageSize));
  currentPage = Math.min(currentPage, pageCount - 1);
  const pagePlaces = filtered.slice(currentPage * pageSize, (currentPage + 1) * pageSize);
  clearPendingPhotoPreviews(placesList);
  placesList.replaceChildren();

  for (const place of pagePlaces) {
    const item = make("li", "place-card-item");
    const card = make("article", "place-card");
    const mainLink = createActionLink(`/places/${encodeURIComponent(place.id)}`, "", "place-card-main");
    mainLink.addEventListener("click", () => cacheSelectedPlace(place));
    mainLink.append(createPhoto(place, "place-card-photo"));

    const copy = make("span", "place-card-copy");
    const category = make("span", "place-card-category", categoryName(place));
    const name = make("strong", "place-card-name", place.name);
    const location = make("span", "place-card-location", [place.city, regionName(place)].filter(Boolean).join(" · "));
    const description = make("span", "place-card-description", descriptionFor(place));
    copy.append(category, name, location);
    if (description) copy.append(description);
    const rating = createRating(place);
    if (rating) copy.append(rating);
    const price = priceFor(place);
    if (price.label) copy.append(make("span", "place-card-price", price.label));
    mainLink.append(copy);

    const actions = make("div", "place-card-actions");
    const explore = createActionLink(`/places/${encodeURIComponent(place.id)}`, "Explore location", "place-action-primary");
    explore.addEventListener("click", () => cacheSelectedPlace(place));
    const gallery = createActionLink(`/places/${encodeURIComponent(place.id)}#destination-photos`, "View gallery", "place-action-secondary");
    gallery.addEventListener("click", () => cacheSelectedPlace(place));
    const map = createActionLink(`/map?destination=${encodeURIComponent(place.id)}`, "Map", "place-action-map");
    const save = make("button", "place-action-map", "Save");
    save.type = "button";
    save.dataset.savePlace = place.id;
    save.dataset.placeName = place.name;
    const share = make("button", "place-action-map", "Share");
    share.type = "button";
    share.dataset.sharePlace = place.id;
    share.dataset.placeName = place.name;
    actions.append(explore, gallery, map, save, share);
    card.append(mainLink, actions);
    item.append(card);
    placesList.append(item);
  }

  countLabel.textContent = `${filtered.length.toLocaleString()} places found`;
  pageLabel.textContent = `${currentPage + 1} of ${pageCount}`;
  previousButton.disabled = currentPage === 0;
  nextButton.disabled = currentPage >= pageCount - 1;
  emptyMessage.hidden = filtered.length !== 0;
  window.WseDiscovery?.updateSaveButtons();
}

function renderFilterOptions() {
  const regions = new Map();
  const categories = new Set();
  const continents = new Set();
  for (const place of allPlaces) {
    const key = regionKey(place);
    if (key && !regions.has(key)) regions.set(key, regionName(place) || key);
    const category = categoryName(place);
    if (category) categories.add(category);
    if (place.continent) continents.add(place.continent);
  }
  countrySelect.replaceChildren(new Option("All regions", ""));
  for (const [value, label] of [...regions.entries()].sort((a, b) => a[1].localeCompare(b[1]))) {
    countrySelect.add(new Option(label, value));
  }
  categorySelect.replaceChildren(new Option("All categories", ""));
  for (const category of [...categories].sort((a, b) => a.localeCompare(b))) {
    categorySelect.add(new Option(category, category.toLocaleLowerCase()));
  }
  continentSelect.replaceChildren(new Option("All continents", ""));
  for (const continent of [...continents].sort((a, b) => a.localeCompare(b))) {
    continentSelect.add(new Option(continent, continent));
  }
}

async function loadReviewSummaries() {
  try {
    const response = await fetch("/api/locations/review-summaries");
    if (!response.ok) throw new Error("Location ratings are temporarily unavailable.");
    const result = await response.json();
    for (const [id, summary] of Object.entries(result.summaries || {})) reviewSummaries.set(id, summary);
  } catch (error) {
    console.warn("Could not load directory review summaries:", error.message);
  }
}

async function loadPlaces() {
  try {
    const response = await fetch("/locations.json");
    if (!response.ok) throw new Error("The place directory could not be loaded.");
    const catalog = await response.json();
    if (!Array.isArray(catalog) || catalog.length < 1000 || !catalog.every(isPlace)) {
      throw new Error("The global place catalog is incomplete or invalid.");
    }

    let attractions = [];
    try {
      attractions = JSON.parse(sessionStorage.getItem("wse-mapped-attractions") || "[]");
    } catch (error) {
      console.warn("Could not read mapped attractions from this session:", error);
    }
    if (!Array.isArray(attractions)) attractions = [];
    const byId = new Map(catalog.map(place => [place.id, place]));
    try {
      let total = Number.POSITIVE_INFINITY;
      for (let offset = 0; offset < total; offset += 200) {
        const managedResponse = await fetch(`/api/map/managed?limit=200&offset=${offset}`);
        if (!managedResponse.ok) throw new Error("WSE-managed places are temporarily unavailable.");
        const managed = await managedResponse.json();
        for (const place of managed.locations || []) if (isPlace(place)) byId.set(place.id, place);
        total = Number(managed.total || 0);
        if ((managed.locations || []).length < 200) break;
      }
    } catch (error) {
      throw new Error(`The full destination directory could not be loaded: ${error.message}`);
    }
    for (const place of attractions) {
      if (isPlace(place) && place.source === "OpenStreetMap") byId.set(place.id, place);
    }
    allPlaces = [...byId.values()].sort((a, b) => a.name.localeCompare(b.name) || (a.countryCode || "").localeCompare(b.countryCode || ""));
    await loadReviewSummaries();
    renderFilterOptions();
    renderFeatured();
    renderPlaces();
  } catch (error) {
    countLabel.textContent = "Places could not be loaded.";
    errorMessage.textContent = error.message || "Please refresh the page to try again.";
    errorMessage.hidden = false;
  }
}

function resetPage() {
  currentPage = 0;
  renderPlaces();
}

for (const control of [searchInput, cityInput]) control.addEventListener("input", resetPage);
for (const control of [countrySelect, continentSelect, categorySelect, typeSelect, sortSelect]) control.addEventListener("change", resetPage);
previousButton.addEventListener("click", () => { currentPage -= 1; renderPlaces(); });
nextButton.addEventListener("click", () => { currentPage += 1; renderPlaces(); });

const initialQuery = new URLSearchParams(window.location.search).get("q");
if (initialQuery) searchInput.value = initialQuery.slice(0, 160);
loadPlaces();
