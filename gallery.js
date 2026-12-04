"use strict";

const galleryGrid = document.getElementById("gallery-grid");
const galleryStatus = document.getElementById("gallery-status");
const galleryEmpty = document.getElementById("gallery-empty");
const galleryRegion = document.getElementById("gallery-region");
const galleryFilters = [...document.querySelectorAll("[data-gallery-filter]")];
const lightbox = document.getElementById("gallery-lightbox");
const lightboxPanel = lightbox.querySelector(".lightbox-panel");
const lightboxImage = document.getElementById("lightbox-image");
const lightboxTitle = document.getElementById("lightbox-title");
const lightboxDescription = document.getElementById("lightbox-description");
const lightboxLink = document.getElementById("lightbox-destination-link");
let activeCategory = "all";
let visibleDestinations = [];
let lightboxIndex = 0;
let lastFocus = null;

function make(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function imageUrl(destination, width = 900) {
  return `https://images.unsplash.com/${destination.image}?auto=format&fit=crop&w=${width}&q=82`;
}

function destinationMatchesCategory(destination) {
  if (activeCategory === "all") return true;
  return Array.isArray(destination.bestFor) && destination.bestFor.includes(activeCategory);
}

function renderGallery() {
  const all = window.WSE_DESTINATIONS || [];
  visibleDestinations = all.filter(destination => destinationMatchesCategory(destination)
    && (!galleryRegion.value || destination.region === galleryRegion.value));
  galleryGrid.replaceChildren();
  for (const [index, destination] of visibleDestinations.entries()) {
    const card = make("article", "gallery-card");
    const imageButton = make("button", "gallery-image-button");
    imageButton.type = "button";
    imageButton.setAttribute("aria-label", `View photo ${index + 1} of ${visibleDestinations.length}: ${destination.name}`);
    const image = document.createElement("img");
    image.src = imageUrl(destination, 960);
    image.alt = destination.alt || `Scenery in ${destination.name}`;
    image.loading = "lazy";
    image.decoding = "async";
    image.addEventListener("error", () => {
      image.remove();
      imageButton.classList.add("photo-missing");
      imageButton.append(make("span", "photo-missing-label", "Photo unavailable"));
    }, { once: true });
    imageButton.append(image);
    imageButton.addEventListener("click", () => openLightbox(index, imageButton));

    const content = make("div", "gallery-card-content");
    const title = make("h2", "", destination.name);
    const subtitle = make("p", "", `${destination.country} · ${destination.region} · ${destination.category}`);
    const actions = make("div", "gallery-card-actions");
    const details = make("a", "", "View destination");
    details.href = `/places/${encodeURIComponent(destination.id)}`;
    const save = make("button", "", "Save place");
    save.type = "button"; save.dataset.savePlace = destination.id; save.dataset.placeName = destination.name;
    const share = make("button", "", "Share");
    share.type = "button"; share.dataset.sharePlace = destination.id; share.dataset.placeName = destination.name;
    actions.append(details, save, share);
    content.append(title, subtitle, actions);
    card.append(imageButton, content);
    galleryGrid.append(card);
  }
  galleryStatus.textContent = `${visibleDestinations.length} destination${visibleDestinations.length === 1 ? "" : "s"} in the gallery.`;
  galleryEmpty.hidden = visibleDestinations.length !== 0;
  window.WseDiscovery?.updateSaveButtons();
}

function renderRegionOptions() {
  const regions = [...new Set((window.WSE_DESTINATIONS || []).map(place => place.region).filter(Boolean))].sort();
  for (const region of regions) galleryRegion.add(new Option(region, region));
}

function showLightboxPhoto(index) {
  if (!visibleDestinations.length) return;
  lightboxIndex = (index + visibleDestinations.length) % visibleDestinations.length;
  const destination = visibleDestinations[lightboxIndex];
  lightboxImage.src = imageUrl(destination, 1800);
  lightboxImage.alt = destination.alt || `Scenery in ${destination.name}`;
  lightboxTitle.textContent = destination.name;
  lightboxDescription.textContent = `${lightboxIndex + 1} of ${visibleDestinations.length} · ${destination.country} · ${destination.category}`;
  lightboxLink.href = `/places/${encodeURIComponent(destination.id)}`;
  lightbox.setAttribute("aria-label", `Destination photo: ${destination.name}`);
  document.getElementById("lightbox-prev").disabled = visibleDestinations.length < 2;
  document.getElementById("lightbox-next").disabled = visibleDestinations.length < 2;
}

function openLightbox(index, trigger) {
  lastFocus = trigger;
  showLightboxPhoto(index);
  lightbox.hidden = false;
  document.body.classList.add("dialog-open");
  document.getElementById("lightbox-close").focus();
}

function closeLightbox() {
  lightbox.hidden = true;
  document.body.classList.remove("dialog-open");
  lastFocus?.focus();
}

function trapLightboxFocus(event) {
  const focusable = [...lightboxPanel.querySelectorAll("button:not([disabled]), a[href]")];
  if (!focusable.length) return;
  if (event.shiftKey && document.activeElement === focusable[0]) {
    event.preventDefault(); focusable.at(-1).focus();
  } else if (!event.shiftKey && document.activeElement === focusable.at(-1)) {
    event.preventDefault(); focusable[0].focus();
  }
}

for (const filter of galleryFilters) {
  filter.addEventListener("click", () => {
    activeCategory = filter.dataset.galleryFilter;
    for (const option of galleryFilters) option.setAttribute("aria-pressed", String(option === filter));
    renderGallery();
  });
}
galleryRegion.addEventListener("change", renderGallery);
document.getElementById("lightbox-prev").addEventListener("click", () => showLightboxPhoto(lightboxIndex - 1));
document.getElementById("lightbox-next").addEventListener("click", () => showLightboxPhoto(lightboxIndex + 1));
document.getElementById("lightbox-close").addEventListener("click", closeLightbox);
lightbox.querySelector("[data-close-lightbox]").addEventListener("click", closeLightbox);
lightbox.addEventListener("keydown", event => {
  if (event.key === "Escape") { event.preventDefault(); closeLightbox(); }
  else if (event.key === "ArrowLeft") { event.preventDefault(); showLightboxPhoto(lightboxIndex - 1); }
  else if (event.key === "ArrowRight") { event.preventDefault(); showLightboxPhoto(lightboxIndex + 1); }
  else if (event.key === "Tab") trapLightboxFocus(event);
});

renderRegionOptions();
renderGallery();
