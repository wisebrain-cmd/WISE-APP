"use strict";

const featuredGrid = document.getElementById("featured-grid");
const nearbyGrid = document.getElementById("nearby-grid");
const nearbyStatus = document.getElementById("nearby-status");
const nearbyButton = document.getElementById("find-nearby");
const nearbyRadius = document.getElementById("nearby-radius");
const nearbyFilters = [...document.querySelectorAll("[data-nearby-filter]")];
const featuredDestinations = window.WSE_DESTINATIONS || [];
let seasonalCampaign = null;
let currentSlide = 0;
let slides = featuredDestinations.slice();
let nearbyLocation;
let nearbySearchRequest = 0;
let activeNearbyFilter = "all";
let slideTimer;
let slideRequest = 0;
let seasonalPhotoRequest = 0;
let selectedTripDate = "";

function make(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function destinationCard(destination) {
  const card = make("article", "destination-card");
  const imageLink = make("a", "destination-image-link");
  imageLink.href = `/places/${encodeURIComponent(destination.id)}`;
  imageLink.setAttribute("aria-label", `View ${destination.name} destination details`);
  const image = document.createElement("img");
  image.className = "destination-image";
  image.alt = "";
  image.hidden = true;
  image.loading = "lazy";
  image.decoding = "async";
  const imageFallback = make("span", "destination-image-fallback", "No verified destination photo yet");
  image.addEventListener("error", () => {
    image.hidden = true;
    imageFallback.hidden = false;
    imageFallback.textContent = "Verified photo temporarily unavailable";
  }, { once: true });
  const category = make("span", "destination-category", destination.category || "Destination");
  const photoCount = make("span", "destination-gallery-badge", "Loading photos");
  imageLink.append(image, imageFallback, category, photoCount);
  window.WseGalleryPreview?.apply(destination, image, photoCount);

  const content = make("div", "destination-content");
  const titleRow = make("div", "destination-title-row");
  const title = make("h3", "", destination.name);
  const country = make("span", "destination-country", destination.country || window.WseDiscovery?.countryName(destination.countryCode) || "");
  titleRow.append(title);
  const description = make("p", "destination-description", destination.description || "Open this place to see details, current weather, and visitor feedback.");
  const actions = make("div", "destination-actions");
  const details = make("a", "", "View details"); details.href = `/places/${encodeURIComponent(destination.id)}`;
  const save = make("button", "", "Save place"); save.type = "button"; save.dataset.savePlace = destination.id; save.dataset.placeName = destination.name;
  const share = make("button", "", "Share"); share.type = "button"; share.dataset.sharePlace = destination.id; share.dataset.placeName = destination.name;
  actions.append(details, save, share);
  content.append(titleRow, country, description, actions);
  card.append(imageLink, content);
  return card;
}

function renderFeaturedDestinations() {
  if (!featuredGrid) return;
  const campaignFirst = seasonalCampaign?.destinationIds || [];
  const ordered = [...featuredDestinations].sort((left, right) => {
    const leftIndex = campaignFirst.indexOf(left.id);
    const rightIndex = campaignFirst.indexOf(right.id);
    return (leftIndex < 0 ? Number.MAX_SAFE_INTEGER : leftIndex) - (rightIndex < 0 ? Number.MAX_SAFE_INTEGER : rightIndex);
  });
  featuredGrid.replaceChildren(...ordered.map(place => destinationCard(place)));
  window.WseDiscovery?.updateSaveButtons();
}

function renderSavedPreview() {
  const section = document.getElementById("saved-preview");
  const host = document.getElementById("saved-preview-grid");
  if (!section || !host) return;
  const saved = window.WseDiscovery?.getState().saved || [];
  const places = saved.map(entry => featuredDestinations.find(place => place.id === entry.id)).filter(Boolean).slice(0, 3);
  section.hidden = places.length === 0;
  host.replaceChildren(...places.map(place => destinationCard(place)));
  window.WseDiscovery?.updateSaveButtons();
}

function preferredTimeZone() {
  return window.WseDiscovery?.getState().settings?.appearance?.timeZone
    || window.WsePreferences?.readCache()?.timeZone
    || Intl.DateTimeFormat().resolvedOptions().timeZone;
}

function zonedDateKey(date = new Date()) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-CA", {
    timeZone: preferredTimeZone(), year: "numeric", month: "2-digit", day: "2-digit"
  }).formatToParts(date).map(part => [part.type, part.value]));
  return `${parts.year}-${parts.month}-${parts.day}`;
}

function dateFromKey(key) {
  const [year, month, day] = key.split("-").map(Number);
  return new Date(Date.UTC(year, month - 1, day, 12));
}

function addDaysToKey(key, offset) {
  const date = dateFromKey(key);
  date.setUTCDate(date.getUTCDate() + offset);
  return date.toISOString().slice(0, 10);
}

function formatTripDate(key, options) {
  // Date-only keys are already in the user's calendar timezone. Format them in UTC
  // so zones east of UTC do not roll the chosen date into the following day.
  return new Intl.DateTimeFormat(undefined, { timeZone: "UTC", ...options }).format(dateFromKey(key));
}

function campaignActive(campaign, dateKey = zonedDateKey()) {
  if (!campaign || !/^\d{2}-\d{2}$/.test(campaign.start || "") || !/^\d{2}-\d{2}$/.test(campaign.end || "")) return false;
  const today = dateKey.slice(5);
  return campaign.start <= campaign.end
    ? today >= campaign.start && today <= campaign.end
    : today >= campaign.start || today <= campaign.end;
}

async function loadSeasonalCampaign() {
  try {
    const response = await fetch("/seasonal-campaigns.json", { credentials: "same-origin" });
    if (!response.ok) throw new Error("Seasonal suggestions are unavailable.");
    const campaigns = await response.json();
    seasonalCampaign = Array.isArray(campaigns) ? campaigns.find(campaign => campaignActive(campaign)) || null : null;
  } catch {
    seasonalCampaign = null;
  }
  renderSeasonalFeature();
  renderFeaturedDestinations();
  configureSlides();
}

function renderSeasonalFeature() {
  const label = document.getElementById("seasonal-label");
  const title = document.getElementById("seasonal-title");
  const description = document.getElementById("seasonal-description");
  const link = document.getElementById("seasonal-link");
  const imageLink = document.getElementById("seasonal-image-link");
  const image = document.getElementById("seasonal-image");
  if (!label || !title || !description || !link || !imageLink || !image) return;
  const firstId = seasonalCampaign?.destinationIds?.[0];
  const destination = featuredDestinations.find(place => place.id === firstId) || featuredDestinations[2];
  label.textContent = seasonalCampaign?.label || "A little inspiration for the season";
  title.textContent = seasonalCampaign?.title || "Make space for a change of scene.";
  description.textContent = seasonalCampaign?.description || "Browse a hand-picked group of places whenever you are ready for a new view.";
  if (destination) {
    const href = `/places/${encodeURIComponent(destination.id)}`;
    image.alt = destination.alt || `Scenery in ${destination.name}`;
    imageLink.href = href;
    imageLink.setAttribute("aria-label", `View ${destination.name} destination details`);
    link.href = href;
    link.textContent = `Explore ${destination.name}`;
    loadDestinationImage(destination, image, ++seasonalPhotoRequest);
  }
  document.documentElement.dataset.season = seasonalCampaign?.season || "default";
}

function destinationPhotos(result) {
  const unique = new Map();
  for (const photo of [...(result.photos || []), ...(result.displayPhotos || [])]) {
    const source = photo.imageUrl || photo.thumbnailUrl || photo.url;
    if (source && !unique.has(source)) unique.set(source, photo);
  }
  return [...unique.values()];
}

function fullResolutionFallbacks(photos) {
  return photos.flatMap(photo => {
    const fullSize = photo.imageUrl || photo.thumbnailUrl;
    if (!fullSize) return [];
    const candidates = [{ ...photo, thumbnailUrl: fullSize }];
    if (photo.thumbnailUrl && photo.thumbnailUrl !== fullSize) {
      candidates.push({ ...photo, imageUrl: photo.thumbnailUrl, thumbnailUrl: photo.thumbnailUrl });
    }
    return candidates;
  });
}

async function loadDestinationImage(destination, image, requestId, onExhausted) {
  image.hidden = true;
  image.removeAttribute("src");
  try {
    const result = await window.WseGalleryPreview.load(destination.id);
    const photos = destinationPhotos(result);
    if (requestId !== seasonalPhotoRequest || !photos.length) return false;
    window.WseGalleryPreview.applyPhotoFallback(
      image, null, fullResolutionFallbacks(photos), destination.name, null, onExhausted
    );
    return true;
  } catch (error) {
    if (requestId === seasonalPhotoRequest) console.warn(`Could not load a destination photo for ${destination.name}:`, error.message);
    return false;
  }
}

function configureSlides() {
  const preferred = seasonalCampaign?.heroIds || [];
  slides = [...featuredDestinations].sort((left, right) => {
    const leftIndex = preferred.indexOf(left.id);
    const rightIndex = preferred.indexOf(right.id);
    return (leftIndex < 0 ? Number.MAX_SAFE_INTEGER : leftIndex) - (rightIndex < 0 ? Number.MAX_SAFE_INTEGER : rightIndex);
  });
  currentSlide = 0;
  const dots = document.getElementById("hero-dots");
  if (dots) {
    dots.replaceChildren(...slides.map((destination, index) => {
      const dot = make("button", "hero-dot");
      dot.type = "button";
      dot.setAttribute("aria-label", `Show ${destination.name}`);
      dot.setAttribute("aria-current", String(index === currentSlide));
      dot.addEventListener("click", () => { showSlide(index); resetSlideTimer(); });
      return dot;
    }));
  }
  showSlide(0);
}

function showSlide(index, attempts = 0) {
  if (!slides.length) return;
  const requestedIndex = ((index % slides.length) + slides.length) % slides.length;
  const destination = slides[requestedIndex];
  const requestId = ++slideRequest;
  const image = document.getElementById("hero-image");
  window.WseGalleryPreview.load(destination.id).then(result => {
    if (requestId !== slideRequest) return;
    const photos = destinationPhotos(result);
    if (!photos.length) {
      if (slides.length > 1 && attempts + 1 < slides.length) showSlide(requestedIndex + 1, attempts + 1);
      return;
    }

    currentSlide = requestedIndex;
    image.hidden = true;
    image.removeAttribute("src");
    image.alt = destination.alt || `Scenery in ${destination.name}, ${destination.country}`;
    image.classList.add("is-loading");
    window.WseGalleryPreview.applyPhotoFallback(
      image, null, fullResolutionFallbacks(photos), destination.name, null, () => {
        if (requestId === slideRequest && slides.length > 1 && attempts + 1 < slides.length) {
          showSlide(requestedIndex + 1, attempts + 1);
        }
      }
    );
    document.getElementById("hero-title").textContent = destination.name;
    document.getElementById("hero-description").textContent = destination.description;
    document.getElementById("hero-kicker").textContent = seasonalCampaign?.label || destination.mood;
    document.getElementById("hero-country").textContent = destination.country;
    document.getElementById("hero-category").textContent = destination.category;
    const view = document.getElementById("hero-view-link");
    view.href = `/places/${encodeURIComponent(destination.id)}`;
    view.textContent = `Explore ${destination.name}`;
    const save = document.getElementById("hero-save-button");
    save.dataset.savePlace = destination.id;
    save.dataset.placeName = destination.name;
    save.dataset.saveLabel = "Save place";
    document.getElementById("hero-count").textContent = `${currentSlide + 1} / ${slides.length}`;
    document.querySelectorAll(".hero-dot").forEach((dot, dotIndex) => dot.setAttribute("aria-current", String(dotIndex === currentSlide)));
    window.WseDiscovery?.updateSaveButtons();
  }).catch(error => {
    if (requestId !== slideRequest) return;
    console.warn(`Could not load a destination photo for ${destination.name}:`, error.message);
    if (slides.length > 1 && attempts + 1 < slides.length) showSlide(requestedIndex + 1, attempts + 1);
  });
}

function motionReduced() {
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches
    || document.documentElement.dataset.reducedMotion === "true";
}

function resetSlideTimer() {
  window.clearInterval(slideTimer);
  if (motionReduced() || document.hidden || slides.length < 2) return;
  slideTimer = window.setInterval(() => showSlide(currentSlide + 1), 7200);
}

function initSlideshow() {
  const image = document.getElementById("hero-image");
  image?.addEventListener("load", () => image.classList.remove("is-loading"));
  image?.addEventListener("error", () => image.classList.remove("is-loading"));
  document.getElementById("hero-previous")?.addEventListener("click", () => { showSlide(currentSlide - 1); resetSlideTimer(); });
  document.getElementById("hero-next")?.addEventListener("click", () => { showSlide(currentSlide + 1); resetSlideTimer(); });
  const hero = document.querySelector(".home-hero");
  hero?.addEventListener("mouseenter", () => window.clearInterval(slideTimer));
  hero?.addEventListener("mouseleave", resetSlideTimer);
  hero?.addEventListener("focusin", () => window.clearInterval(slideTimer));
  hero?.addEventListener("focusout", event => { if (!hero.contains(event.relatedTarget)) resetSlideTimer(); });
  document.addEventListener("visibilitychange", resetSlideTimer);
  window.matchMedia("(prefers-reduced-motion: reduce)").addEventListener("change", resetSlideTimer);
  window.addEventListener("wse:discovery-ready", resetSlideTimer);
  resetSlideTimer();
}

function initializeDates() {
  const today = zonedDateKey();
  selectedTripDate = today;
  document.getElementById("today-weekday").textContent = formatTripDate(today, { weekday: "long" });
  document.getElementById("today-date").textContent = formatTripDate(today, { month: "long", day: "numeric", year: "numeric" });
  const containers = [document.getElementById("home-day-selector"), document.getElementById("trip-day-selector")].filter(Boolean);
  containers.forEach(container => {
    container.replaceChildren();
    for (let offset = 0; offset < 7; offset += 1) {
      const date = addDaysToKey(today, offset);
      const button = make("button", "day-button");
      button.type = "button";
      button.dataset.tripDate = date;
      button.setAttribute("aria-pressed", String(offset === 0));
      const day = make("span", "", formatTripDate(date, { weekday: "short" }));
      const number = make("strong", "", formatTripDate(date, { day: "numeric" }));
      button.append(day, number);
      button.addEventListener("click", () => { selectedTripDate = date; updateSelectedTripDate(); });
      container.append(button);
    }
  });
  updateSelectedTripDate();
}

function plannerHref() {
  const formattedDate = formatTripDate(selectedTripDate || zonedDateKey(), { weekday: "long", month: "long", day: "numeric", year: "numeric" });
  const prompt = `Help me plan a trip or day out for ${formattedDate}. Suggest suitable places, activities, and a simple itinerary using current destination information.`;
  const destination = `/agents?prompt=${encodeURIComponent(prompt)}`;
  const user = window.WseDiscovery?.getState().user;
  return user ? destination : `/login.html?next=${encodeURIComponent(destination)}`;
}

function updateSelectedTripDate() {
  document.querySelectorAll("[data-trip-date]").forEach(button => {
    button.setAttribute("aria-pressed", String(button.dataset.tripDate === selectedTripDate));
  });
  const label = document.getElementById("trip-date-label");
  if (label) label.textContent = `Planning for ${formatTripDate(selectedTripDate || zonedDateKey(), { weekday: "long", month: "long", day: "numeric" })}.`;
  const href = plannerHref();
  for (const id of ["trip-planner-link", "ai-planner-link", "mobile-plan-link", "desktop-plan-link"]) {
    const link = document.getElementById(id);
    if (link) link.href = href;
  }
}

function showWeatherError(error, status) {
  status.textContent = error.code === 1
    ? "Location access was not allowed. You can still explore destinations and the map."
    : error.code === 3
      ? "We could not get your location in time. Please try again."
      : error.message || "Local weather is temporarily unavailable.";
}

async function checkLocalWeather() {
  const button = document.getElementById("check-weather");
  const status = document.getElementById("weather-status");
  if (!button || !status) return;
  button.disabled = true;
  status.textContent = "Requesting location permission…";
  try {
    const location = await getCurrentDeviceLocation();
    const preferences = window.WsePreferences?.readCache() || {};
    const temperatureUnit = window.WseDiscovery?.getState().settings?.appearance?.temperatureUnits || preferences.temperatureUnits || "celsius";
    const query = new URLSearchParams({ latitude: String(location.latitude), longitude: String(location.longitude), temperatureUnit });
    const response = await fetch(`/api/weather?${query}`, { credentials: "same-origin" });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || "Local weather is temporarily unavailable.");
    const current = result.current || {};
    const unit = result.units?.temperature_2m || (temperatureUnit === "fahrenheit" ? "°F" : "°C");
    const weatherLabels = { 0: "Clear", 1: "Mostly clear", 2: "Partly cloudy", 3: "Overcast", 45: "Foggy", 48: "Foggy", 51: "Light drizzle", 53: "Drizzle", 55: "Heavy drizzle", 61: "Light rain", 63: "Rain", 65: "Heavy rain", 71: "Light snow", 73: "Snow", 75: "Heavy snow", 80: "Showers", 81: "Rain showers", 82: "Heavy showers", 95: "Thunderstorms" };
    const temperature = Number.isFinite(current.temperature_2m) ? `${Math.round(current.temperature_2m)} ${unit}` : "Current conditions";
    status.className = "weather-status weather-result";
    status.textContent = `${temperature} · ${weatherLabels[current.weather_code] || "Current weather"}. Coordinates are not saved.`;
  } catch (error) {
    status.className = "weather-status";
    showWeatherError(error, status);
  } finally {
    button.disabled = false;
  }
}

function distanceBetween(latitudeA, longitudeA, latitudeB, longitudeB) {
  const radians = degrees => degrees * Math.PI / 180;
  const latitudeDelta = radians(latitudeB - latitudeA);
  const longitudeDelta = radians(longitudeB - longitudeA);
  const arc = Math.sin(latitudeDelta / 2) ** 2
    + Math.cos(radians(latitudeA)) * Math.cos(radians(latitudeB)) * Math.sin(longitudeDelta / 2) ** 2;
  return 6371 * 2 * Math.atan2(Math.sqrt(arc), Math.sqrt(1 - arc));
}

function recommendationCategory(place) {
  const category = String(place.category || "").toLowerCase().replaceAll("_", " ");
  if (/park|garden|nature reserve|beach|picnic|hot spring/.test(category)) return "Relax & recharge";
  if (/zoo|aquarium|theme park/.test(category)) return "Family fun";
  if (/museum|gallery|viewpoint|historic|attraction|artwork|fort|monument|castle|place of worship/.test(category)) return "Sightseeing";
  return "Local discovery";
}

function formatDistance(distance) {
  return distance < 10 ? `${distance.toFixed(1)} km away` : `${Math.round(distance)} km away`;
}

function renderNearbyPlaces(places, latitude, longitude) {
  const withDistances = places
    .filter(place => Number.isFinite(place.latitude) && Number.isFinite(place.longitude))
    .map(place => ({ ...place, distance: distanceBetween(latitude, longitude, place.latitude, place.longitude), suggestionCategory: recommendationCategory(place) }))
    .filter(place => Number.isFinite(place.distance) && place.distance <= Number(nearbyRadius.value))
    .filter(place => activeNearbyFilter === "all" || (
      activeNearbyFilter === "sightseeing" && place.suggestionCategory === "Sightseeing"
      || activeNearbyFilter === "nature" && place.suggestionCategory === "Relax & recharge"
      || activeNearbyFilter === "family" && place.suggestionCategory === "Family fun"
      || activeNearbyFilter === "local" && place.suggestionCategory === "Local discovery"
    ))
    .sort((left, right) => left.distance - right.distance);
  const selected = [];
  const selectedIds = new Set();
  for (const category of ["Sightseeing", "Relax & recharge", "Family fun", "Local discovery"]) {
    const place = withDistances.find(candidate => candidate.suggestionCategory === category);
    if (place) { selected.push(place); selectedIds.add(place.id); }
  }
  for (const place of withDistances) {
    if (selected.length >= 6) break;
    if (!selectedIds.has(place.id)) { selected.push(place); selectedIds.add(place.id); }
  }
  nearbyGrid.replaceChildren();
  if (!selected.length) {
    const filterLabel = nearbyFilters.find(button => button.dataset.nearbyFilter === activeNearbyFilter)?.textContent || "these";
    nearbyStatus.textContent = `No ${filterLabel.toLowerCase()} ideas found within ${nearbyRadius.value} km. Try a wider search or another category.`;
    return 0;
  }

  for (const place of selected) {
    const card = make("article", "nearby-card");
    const art = make("div", "nearby-card-art");
    art.setAttribute("aria-hidden", "true");
    art.textContent = place.suggestionCategory === "Relax & recharge" ? "⌁" : place.suggestionCategory === "Family fun" ? "✦" : place.suggestionCategory === "Sightseeing" ? "⌖" : "◈";
    const content = make("div", "nearby-card-content");
    const category = make("span", "nearby-category", place.suggestionCategory);
    const title = make("h3", "", place.name);
    const distance = make("p", "", formatDistance(place.distance));
    const actions = make("div", "nearby-card-actions");
    const details = make("a", "", "Details"); details.href = `/places/${encodeURIComponent(place.id)}`;
    const save = make("button", "", "Save place"); save.type = "button"; save.dataset.savePlace = place.id; save.dataset.placeName = place.name;
    const share = make("button", "", "Share"); share.type = "button"; share.dataset.sharePlace = place.id; share.dataset.placeName = place.name;
    actions.append(details, save, share);
    content.append(category, title, distance, actions);
    card.append(art, content);
    nearbyGrid.append(card);
  }
  nearbyStatus.textContent = `${selected.length} nearby ideas within ${nearbyRadius.value} km. Distances are approximate.`;
  window.WseDiscovery?.updateSaveButtons();
  return selected.length;
}

async function findNearbyDestinations(latitude, longitude) {
  const requestId = ++nearbySearchRequest;
  const radiusKm = Number(nearbyRadius.value);
  const roundedLatitude = Number(latitude.toFixed(3));
  const roundedLongitude = Number(longitude.toFixed(3));
  const wrapLongitude = value => ((value + 180) % 360 + 360) % 360 - 180;
  const latitudeDelta = radiusKm / 110.574;
  const longitudeDelta = radiusKm / (111.32 * Math.max(0.087, Math.cos(roundedLatitude * Math.PI / 180)));
  const south = Math.max(-85, roundedLatitude - latitudeDelta);
  const north = Math.min(85, roundedLatitude + latitudeDelta);
  const west = wrapLongitude(roundedLongitude - longitudeDelta);
  const east = wrapLongitude(roundedLongitude + longitudeDelta);
  let attractionError;
  let attractionSearchSucceeded = false;

  try {
    if (south >= north) throw new Error("Live attraction search is unavailable this close to the poles.");
    const bbox = [south, west, north, east].map(value => value.toFixed(3)).join(",");
    const response = await fetch(`/api/locations/nearby?bbox=${encodeURIComponent(bbox)}`, { credentials: "same-origin" });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || "Nearby place search is temporarily unavailable.");
    attractionSearchSucceeded = true;
    if (requestId !== nearbySearchRequest) return;
    if (Array.isArray(result.locations) && result.locations.length) {
      const count = renderNearbyPlaces(result.locations, roundedLatitude, roundedLongitude);
      if (count) return;
    }
  } catch (error) { attractionError = error; }

  if (requestId !== nearbySearchRequest) return;
  try {
    const response = await fetch("/locations.json", { credentials: "same-origin" });
    if (!response.ok) throw new Error("Could not load the destination catalog.");
    const catalog = await response.json();
    if (requestId !== nearbySearchRequest) return;
    const nearbyCities = catalog.filter(place => Number.isFinite(place.latitude) && Number.isFinite(place.longitude))
      .map(place => ({ ...place, category: "Nearby town", source: "GeoNames", distance: distanceBetween(latitude, longitude, place.latitude, place.longitude) }))
      .filter(place => place.distance <= radiusKm).sort((left, right) => left.distance - right.distance)
      .map(place => ({ ...place, suggestionCategory: "Local discovery" }));
    const count = renderNearbyPlaces(nearbyCities, roundedLatitude, roundedLongitude);
    if (count && activeNearbyFilter === "all") {
      nearbyStatus.textContent = attractionSearchSucceeded
        ? `No mapped attractions were found nearby; showing populated places within ${radiusKm} km.`
        : `Showing populated places within ${radiusKm} km because live attractions are unavailable.`;
    } else if (!count) nearbyStatus.textContent = `No places found within ${radiusKm} km. Try a wider search or another category.`;
  } catch (error) {
    if (requestId === nearbySearchRequest) nearbyStatus.textContent = attractionError
      ? "Nearby attractions are temporarily unavailable. Please try again or explore the global map."
      : error.message || "Could not load nearby places. Please try again.";
  }
}

function getCurrentDeviceLocation() {
  if (!window.isSecureContext || !navigator.geolocation) return Promise.reject(new Error("Location access requires HTTPS and a browser that supports location."));
  return new Promise((resolve, reject) => navigator.geolocation.getCurrentPosition(
    position => resolve({ latitude: position.coords.latitude, longitude: position.coords.longitude }),
    reject,
    { enableHighAccuracy: false, timeout: 12000, maximumAge: 120000 }
  ));
}

function showLocationError(status, error) {
  status.textContent = error.code === 1
    ? "Location access was not allowed. Enable it in browser settings or explore the global map."
    : error.code === 3
      ? "We could not get your location in time. Please try again."
      : error.message || "Your location is unavailable right now. Please try again.";
}

window.getCurrentDeviceLocation = getCurrentDeviceLocation;

nearbyButton?.addEventListener("click", async () => {
  nearbyGrid.replaceChildren();
  nearbyButton.disabled = true;
  nearbyStatus.textContent = "Requesting your location…";
  try {
    nearbyLocation = await getCurrentDeviceLocation();
    nearbyStatus.textContent = `Finding places within ${nearbyRadius.value} km…`;
    await findNearbyDestinations(nearbyLocation.latitude, nearbyLocation.longitude);
  } catch (error) { showLocationError(nearbyStatus, error); }
  finally { nearbyButton.disabled = false; }
});

for (const filter of nearbyFilters) {
  filter.addEventListener("click", () => {
    activeNearbyFilter = filter.dataset.nearbyFilter;
    for (const option of nearbyFilters) {
      const isActive = option === filter;
      option.classList.toggle("active", isActive);
      option.setAttribute("aria-pressed", String(isActive));
    }
    if (nearbyLocation) findNearbyDestinations(nearbyLocation.latitude, nearbyLocation.longitude);
  });
}

nearbyRadius?.addEventListener("change", () => { if (nearbyLocation) findNearbyDestinations(nearbyLocation.latitude, nearbyLocation.longitude); });
document.getElementById("check-weather")?.addEventListener("click", checkLocalWeather);
document.getElementById("featured-open-map")?.addEventListener("click", () => document.getElementById("open-map-dialog")?.click());
document.getElementById("open-map-dialog")?.addEventListener("click", event => event.currentTarget.setAttribute("aria-expanded", "true"));

renderFeaturedDestinations();
initSlideshow();
initializeDates();
renderSeasonalFeature();
configureSlides();
renderSavedPreview();
window.addEventListener("wse:saved-updated", renderSavedPreview);
window.WseDiscovery?.ready.then(() => { initializeDates(); loadSeasonalCampaign(); renderSavedPreview(); resetSlideTimer(); });
