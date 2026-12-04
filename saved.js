"use strict";

const savedGrid = document.getElementById("saved-grid");
const savedStatus = document.getElementById("saved-status");
const savedEmpty = document.getElementById("saved-empty");
const savedSearch = document.getElementById("saved-search");
const accountNote = document.getElementById("saved-account-note");
let allSaved = [];
let catalogById = new Map();

function make(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function imageUrl(destination) {
  return `https://images.unsplash.com/${destination.image}?auto=format&fit=crop&w=420&q=78`;
}

function findDestination(entry) {
  return window.WseDiscovery.destinationById(entry.id) || catalogById.get(entry.id) || null;
}

function renderSaved() {
  const query = savedSearch.value.trim().toLocaleLowerCase();
  const filtered = allSaved.filter(entry => `${entry.name} ${findDestination(entry)?.country || ""} ${findDestination(entry)?.category || ""}`.toLocaleLowerCase().includes(query));
  savedGrid.replaceChildren();
  for (const entry of filtered) {
    const destination = findDestination(entry);
    const card = make("article", "saved-card");
    if (destination?.image) {
      const image = document.createElement("img");
      image.className = "saved-card-image";
      image.src = imageUrl(destination);
      image.alt = destination.alt || `Scenery in ${destination.name}`;
      image.loading = "lazy";
      image.decoding = "async";
      image.addEventListener("error", () => { image.removeAttribute("src"); image.alt = "Photo unavailable"; }, { once: true });
      card.append(image);
    } else {
      const placeholder = make("div", "saved-card-image saved-photo-placeholder", "⌖");
      placeholder.setAttribute("aria-hidden", "true");
      card.append(placeholder);
    }
    const content = make("div", "saved-card-content");
    content.append(make("h2", "", entry.name));
    content.append(make("p", "", destination ? `${destination.country || window.WseDiscovery.countryName(destination.countryCode)}${destination.category ? ` · ${destination.category}` : ""}` : "Saved place"));
    const actions = make("div", "saved-actions");
    const details = make("a", "", "View details");
    details.href = entry.id ? `/places/${encodeURIComponent(entry.id)}` : `/places?q=${encodeURIComponent(entry.name)}`;
    actions.append(details);
    if (entry.id) {
      const map = make("a", "", "Map");
      map.href = `/?map=1&place=${encodeURIComponent(entry.id)}`;
      actions.append(map);
      const share = make("button", "", "Share"); share.type = "button"; share.dataset.sharePlace = entry.id; share.dataset.placeName = entry.name; actions.append(share);
      const remove = make("button", "", "Remove"); remove.type = "button"; remove.dataset.savePlace = entry.id; remove.dataset.placeName = entry.name; actions.append(remove);
    } else {
      const remove = make("button", "", "Remove"); remove.type = "button";
      remove.addEventListener("click", () => window.WseDiscovery.removeLegacySaved(entry.name, remove));
      actions.append(remove);
    }
    content.append(actions);
    card.append(content);
    savedGrid.append(card);
  }
  const hasSaved = allSaved.length > 0;
  savedEmpty.hidden = hasSaved;
  savedStatus.textContent = hasSaved
    ? `${filtered.length} of ${allSaved.length} saved place${allSaved.length === 1 ? "" : "s"}.`
    : "No saved places yet.";
  if (hasSaved && !filtered.length) savedStatus.textContent = "No saved places match this search.";
  window.WseDiscovery.updateSaveButtons();
}

async function initializeSavedPage() {
  savedStatus.textContent = "Loading saved places…";
  const state = await window.WseDiscovery.refreshSaved();
  allSaved = [...state];
  accountNote.hidden = Boolean(window.WseDiscovery.getState().user);
  if (allSaved.some(entry => entry.id && !window.WseDiscovery.destinationById(entry.id))) {
    try {
      const catalog = await window.WseDiscovery.loadCatalog();
      catalogById = new Map(catalog.map(place => [place.id, place]));
      for (let offset = 0; offset < 1000; offset += 200) {
        const response = await fetch(`/api/map/managed?limit=200&offset=${offset}`, { credentials: "same-origin" });
        if (!response.ok) break;
        const result = await response.json();
        for (const place of result.locations || []) catalogById.set(place.id, place);
        if ((result.locations || []).length < 200 || offset + 200 >= Number(result.total || 0)) break;
      }
    } catch {
      savedStatus.textContent = "Some saved locations could not be loaded. Your saved list is still available.";
    }
  }
  renderSaved();
}

savedSearch.addEventListener("input", renderSaved);
window.addEventListener("wse:saved-updated", event => { allSaved = [...(event.detail?.saved || [])]; renderSaved(); });
initializeSavedPage().catch(error => {
  savedStatus.textContent = error.message || "Saved places are temporarily unavailable.";
  savedEmpty.hidden = false;
});
