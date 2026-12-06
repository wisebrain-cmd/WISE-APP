(() => {
  "use strict";

  const placeIdPattern = /^(?:geonames-\d+|osm-(?:node|way|relation)-\d+|wse-[0-9a-f-]{36})$/;
  const categories = [
    ["all", "All"], ["attractions", "Attractions"], ["beaches", "Beaches"], ["hotels", "Hotels"],
    ["restaurants", "Restaurants"], ["historical", "Historical"], ["nature", "Nature"],
    ["museums", "Museums"], ["shopping", "Shopping"], ["entertainment", "Entertainment"],
    ["transport", "Transport"], ["events", "Events"]
  ];
  const $ = id => document.getElementById(id);
  const stage = $("map-stage");
  const status = $("map-status");
  const searchInput = $("map-search-input");
  const suggestions = $("map-search-results");
  const explorer = $("map-explorer");
  const detailPanel = $("map-detail-panel");
  const directionsPanel = $("map-directions-panel");
  const nearbyPanel = $("map-nearby-panel");
  const mapTypeSelect = $("map-type");
  let resultPhotoObserver = null;
  const state = {
    config: null,
    map: null,
    cluster: null,
    tile: null,
    places: new Map(),
    markers: new Map(),
    viewportIds: new Set(),
    activeCategories: new Set(),
    selectedPlace: null,
    userCoordinates: null,
    userMarker: null,
    accuracyCircle: null,
    watchId: null,
    following: false,
    viewportController: null,
    nearbyController: null,
    searchController: null,
    routeLines: [],
    routes: [],
    selectedRoute: 0,
    activeSearchResults: false,
    searchResults: [],
    lastViewport: "",
    searchTimer: 0,
    statusTimer: 0
  };

  function setStatus(message) {
    status.textContent = message;
  }

  function toast(message) {
    const node = $("map-toast");
    node.textContent = message;
    node.hidden = false;
    clearTimeout(state.statusTimer);
    state.statusTimer = window.setTimeout(() => { node.hidden = true; }, 3200);
  }

  async function requestJson(url, options = {}) {
    const response = await fetch(url, { credentials: "same-origin", ...options });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(result.error || `Request failed (${response.status}).`);
    return result;
  }

  function validPoint(latitude, longitude) {
    return Number.isFinite(latitude) && latitude >= -90 && latitude <= 90
      && Number.isFinite(longitude) && longitude >= -180 && longitude <= 180;
  }

  function placeCategory(place) {
    const value = String(place.category || "").toLowerCase().replaceAll("_", " ");
    if (place.source === "GeoNames" || value === "city" || value === "town") return "cities";
    if (/beach/.test(value)) return "beaches";
    if (/hotel|motel|hostel|guest house|guest_house/.test(value)) return "hotels";
    if (/restaurant|cafe|fast food|food court|pub|bar/.test(value)) return "restaurants";
    if (/historic|historical|fort|monument|castle|ruins/.test(value)) return "historical";
    if (/park|garden|nature|peak|cave|hot spring|picnic/.test(value)) return "nature";
    if (/museum|gallery|artwork/.test(value)) return "museums";
    if (/shop|market/.test(value)) return "shopping";
    if (/cinema|theatre|theater|casino|entertainment/.test(value)) return "entertainment";
    if (/airport|aerodrome|station|transport|railway|bus/.test(value)) return "transport";
    if (/event/.test(value)) return "events";
    return "attractions";
  }

  function matchesFilters(place) {
    return !state.activeCategories.size || state.activeCategories.has(placeCategory(place));
  }

  function createCategoryFilters() {
    const host = $("map-filter-bar");
    for (const [key, label] of categories) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "map-filter";
      button.dataset.category = key;
      button.textContent = label;
      button.setAttribute("aria-pressed", String(key === "all"));
      if (key === "all") button.classList.add("active");
      button.addEventListener("click", () => {
        if (key === "all") state.activeCategories.clear();
        else {
          state.activeCategories.delete("cities");
          if (state.activeCategories.has(key)) state.activeCategories.delete(key);
          else state.activeCategories.add(key);
        }
        for (const item of host.querySelectorAll("button")) {
          const pressed = item.dataset.category === "all"
            ? !state.activeCategories.size
            : state.activeCategories.has(item.dataset.category);
          item.classList.toggle("active", pressed);
          item.setAttribute("aria-pressed", String(pressed));
        }
        renderMarkers();
        if (state.activeSearchResults) renderResults(state.searchResults.filter(matchesFilters), $("map-result-list"), $("map-results-empty"));
      });
      state.map.on("dragstart", () => {
        if (state.following) {
          stopFollowing();
          setStatus("Location follow stopped because you moved the map.");
        }
      });
      host.append(button);
    }
  }

  function markerIcon(place) {
    const colorClass = ["nature", "museums", "historical"].includes(placeCategory(place))
      ? placeCategory(place) === "nature" ? "nature" : "culture"
      : place.source === "OpenStreetMap" ? "attraction" : "";
    return L.divIcon({ className: `map-marker ${colorClass}`.trim(), html: "", iconSize: [16, 16], iconAnchor: [8, 8] });
  }

  function addOrUpdateMarker(place) {
    if (!place?.id || !validPoint(place.latitude, place.longitude)) return;
    state.places.set(place.id, { ...state.places.get(place.id), ...place });
    if (state.markers.has(place.id)) return;
    const marker = L.marker([place.latitude, place.longitude], {
      icon: markerIcon(place),
      title: `${place.name} · ${place.category || "Destination"}`
    });
    marker.on("click", () => selectPlace(state.places.get(place.id)));
    state.markers.set(place.id, marker);
  }

  function renderMarkers() {
    if (!state.cluster) return;
    state.cluster.clearLayers();
    for (const id of state.viewportIds) {
      const place = state.places.get(id);
      const marker = state.markers.get(id);
      if (place && marker && matchesFilters(place)) state.cluster.addLayer(marker);
    }
  }

  function getViewportBox(bounds) {
    const clampLatitude = value => Math.max(-84.9, Math.min(84.9, value));
    const wrapLongitude = value => ((value + 180) % 360 + 360) % 360 - 180;
    const worldWidth = bounds.getEast() - bounds.getWest() >= 360;
    const west = worldWidth ? -180 : wrapLongitude(bounds.getWest());
    const east = worldWidth ? 180 : wrapLongitude(bounds.getEast());
    return [clampLatitude(bounds.getSouth()), west, clampLatitude(bounds.getNorth()), east]
      .map(value => value.toFixed(5)).join(",");
  }

  function isInBounds(place, bounds) {
    if (!bounds || !validPoint(place.latitude, place.longitude)) return false;
    const latInside = place.latitude >= bounds.getSouth() && place.latitude <= bounds.getNorth();
    const west = bounds.getWest();
    const east = bounds.getEast();
    const lngInside = east - west >= 360 || (east >= west
      ? place.longitude >= west && place.longitude <= east
      : place.longitude >= west || place.longitude <= east);
    return latInside && lngInside;
  }

  let viewportTimer;
  function scheduleViewportLoad() {
    clearTimeout(viewportTimer);
    updateUrlPosition();
    viewportTimer = window.setTimeout(() => loadViewport().catch(error => {
      if (error.name !== "AbortError") setStatus(error.message || "Destinations for this area could not be loaded.");
    }), 350);
  }

  async function loadViewport() {
    if (!state.map) return;
    const bbox = getViewportBox(state.map.getBounds());
    if (bbox === state.lastViewport) return;
    state.lastViewport = bbox;
    state.viewportController?.abort();
    state.nearbyController?.abort();
    state.viewportController = new AbortController();
    const bounds = state.map.getBounds();
    setStatus("Loading destinations in this area…");
    try {
      const [managed] = await Promise.all([
        requestJson(`/api/map/locations?bbox=${encodeURIComponent(bbox)}`, { signal: state.viewportController.signal })
      ]);
      const currentIds = new Set();
      for (const place of managed.locations || []) {
        addOrUpdateMarker(place);
        currentIds.add(place.id);
      }
      if (state.map.getZoom() >= 8) {
        state.nearbyController?.abort();
        state.nearbyController = new AbortController();
        try {
          const result = await requestJson(`/api/locations/nearby?bbox=${encodeURIComponent(bbox)}`, { signal: state.nearbyController.signal });
          for (const place of result.locations || []) {
            addOrUpdateMarker(place);
            currentIds.add(place.id);
          }
        } catch (error) {
          if (error.name === "AbortError") return;
          setStatus(`${error.message} WSE destinations remain available.`);
        }
      }
      state.viewportIds = currentIds;
      if (state.selectedPlace?.id && isInBounds(state.selectedPlace, bounds)) {
        addOrUpdateMarker(state.selectedPlace);
        state.viewportIds.add(state.selectedPlace.id);
      }
      renderMarkers();
      if (!state.activeSearchResults) {
        const places = [...currentIds].map(id => state.places.get(id)).filter(matchesFilters);
        renderResults(places, $("map-result-list"), $("map-results-empty"));
      }
      setStatus(state.map.getZoom() < 8
        ? `${currentIds.size.toLocaleString()} destinations in view. Zoom in to discover mapped attractions.`
        : `${currentIds.size.toLocaleString()} destinations and mapped attractions in view.`);
    } catch (error) {
      if (error.name === "AbortError") return;
      throw error;
    }
  }

  function renderResults(places, host, emptyNode) {
    resultPhotoObserver?.disconnect();
    resultPhotoObserver = "IntersectionObserver" in window
      ? new IntersectionObserver(entries => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          const image = entry.target.querySelector("img");
          const fallback = entry.target.querySelector(".destination-image-fallback");
          const badge = entry.target.querySelector(".destination-gallery-badge");
          const place = entry.target._galleryPlace;
          resultPhotoObserver.unobserve(entry.target);
          if (place && image) window.WseGalleryPreview?.apply(place, image, badge, fallback);
        }
      }, { root: host.closest(".map-explorer, .map-flyout") || host, rootMargin: "160px" })
      : null;
    host.replaceChildren();
    const unique = [...new Map(places.map(place => [place.id, place])).values()]
      .filter(place => place && place.id && validPoint(place.latitude, place.longitude))
      .sort((left, right) => Number(Boolean(right.featured)) - Number(Boolean(left.featured))
        || Number(right.population || 0) - Number(left.population || 0)
        || left.name.localeCompare(right.name))
      .slice(0, 40);
    emptyNode.hidden = unique.length > 0;
    if (!unique.length) {
      emptyNode.textContent = "No destinations found in this area.";
      return;
    }
    for (const place of unique) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "map-result-card";
      button.addEventListener("click", () => selectPlace(place));
      const media = document.createElement("span");
      media.className = "map-result-media";
      const image = document.createElement("img");
      image.alt = "";
      image.loading = "lazy";
      image.decoding = "async";
      image.hidden = true;
      const fallback = document.createElement("span");
      fallback.className = "destination-image-fallback";
      fallback.textContent = "Destination photo";
      const badge = document.createElement("span");
      badge.className = "destination-gallery-badge";
      badge.hidden = true;
      media.append(image, fallback, badge);
      const currentImage = place.image || place.imageData;
      if (typeof currentImage === "string"
        && (currentImage.startsWith("https://") || currentImage.startsWith("http://")
          || /^data:image\/(?:png|jpeg|webp);base64,/i.test(currentImage))) {
        image.src = currentImage;
        image.alt = `Photo of ${place.name}`;
        image.hidden = false;
        fallback.hidden = true;
        image.addEventListener("error", () => {
          image.hidden = true;
          fallback.hidden = false;
          fallback.textContent = "Photo temporarily unavailable";
        }, { once: true });
      }
      const copy = document.createElement("span");
      copy.className = "map-result-copy";
      const name = document.createElement("strong");
      name.textContent = place.name;
      const summary = document.createElement("small");
      summary.textContent = [place.category || "Destination", place.region || place.country || ""].filter(Boolean).join(" · ");
      copy.append(name, summary);
      if (place.description) {
        const description = document.createElement("small");
        description.className = "map-result-description";
        description.textContent = place.description;
        copy.append(description);
      }
      button.append(media, copy);
      host.append(button);
      if (resultPhotoObserver) {
        media._galleryPlace = place;
        resultPhotoObserver.observe(media);
      } else {
        window.WseGalleryPreview?.apply(place, image, badge, fallback);
      }
    }
  }

  function closePanels() {
    explorer.hidden = true;
    detailPanel.hidden = true;
    directionsPanel.hidden = true;
    nearbyPanel.hidden = true;
    $("map-directions-toggle").setAttribute("aria-expanded", "false");
    $("map-nearby-toggle").setAttribute("aria-expanded", "false");
  }

  function openPanel(panel) {
    closePanels();
    panel.hidden = false;
    if (panel === directionsPanel) $("map-directions-toggle").setAttribute("aria-expanded", "true");
    if (panel === nearbyPanel) $("map-nearby-toggle").setAttribute("aria-expanded", "true");
  }

  function addFact(host, label, value) {
    if (value === undefined || value === null || value === "") return;
    const wrapper = document.createElement("div");
    const term = document.createElement("dt");
    term.textContent = label;
    const detail = document.createElement("dd");
    detail.textContent = String(value);
    wrapper.append(term, detail);
    host.append(wrapper);
  }

  function countryLabel(place) {
    if (place.country) return place.country;
    if (!place.countryCode) return "";
    try { return new Intl.DisplayNames(["en"], { type: "region" }).of(place.countryCode) || place.countryCode; }
    catch { return place.countryCode; }
  }

  function setPlaceImage(place) {
    const image = $("map-place-image");
    const fallback = $("map-place-image-fallback");
    const source = place.image || place.imageData;
    if (typeof source !== "string" || !source) {
      image.hidden = true;
      image.removeAttribute("src");
      fallback.hidden = false;
      fallback.textContent = "Loading destination photo…";
      return;
    }
    image.src = source;
    image.alt = `Photo of ${place.name}`;
    image.hidden = false;
    fallback.hidden = true;
    image.onerror = () => {
      image.hidden = true;
      fallback.hidden = false;
      fallback.textContent = "Finding another destination photo…";
    };
  }

  async function loadGalleryPreview(place) {
    if (!placeIdPattern.test(place.id || "")) return;
    try {
      const result = await window.WseGalleryPreview?.load(place.id);
      if (state.selectedPlace?.id !== place.id) return;
      if (!result) return;
      const image = $("map-place-image");
      const fallback = $("map-place-image-fallback");
      const photos = [...(result.photos || []), ...(result.displayPhotos || [])];
      window.WseGalleryPreview?.applyPhotoFallback(image, fallback, photos, place.name);
      if (result.summary?.verified) $("map-place-photos").textContent = `View photos (${result.summary.verified})`;
      else if (photos.length) $("map-place-photos").textContent = "View photos";
      else if (image.hidden) {
        fallback.hidden = false;
        fallback.textContent = "No destination photograph found";
      }
    } catch (error) {
      console.warn("Could not load a destination photo preview:", error.message);
      if (state.selectedPlace?.id === place.id && $("map-place-image").hidden) {
        $("map-place-image-fallback").hidden = false;
        $("map-place-image-fallback").textContent = "Destination photo unavailable";
      }
    }
  }

  async function loadFullManagedPlace(place) {
    if (!place.id?.startsWith("wse-") || place.image || !place.hasImage) return place;
    const result = await requestJson(`/api/map/locations/${encodeURIComponent(place.id)}`);
    return { ...place, ...result.place };
  }

  async function loadWeather(place) {
    const node = $("map-weather");
    node.hidden = true;
    if (!validPoint(place.latitude, place.longitude)) return;
    try {
      const query = new URLSearchParams({ latitude: String(place.latitude), longitude: String(place.longitude) });
      const result = await requestJson(`/api/weather?${query}`);
      const current = result.current;
      if (!current) return;
      const unit = result.units?.temperature_2m || "°C";
      node.textContent = `Current weather · ${Math.round(current.temperature_2m)}${unit} · ${current.time.replace("T", " ")}`;
      node.hidden = false;
    } catch {
      node.hidden = true;
    }
  }

  function shareSelectedPlace(place) {
    if (placeIdPattern.test(place.id || "")) {
      window.WseDiscovery?.sharePlace(place.id, place.name);
      return;
    }
    const url = new URL("/map", window.location.origin);
    url.searchParams.set("lat", place.latitude.toFixed(5));
    url.searchParams.set("lng", place.longitude.toFixed(5));
    url.searchParams.set("zoom", String(state.map.getZoom()));
    if (navigator.share) {
      navigator.share({ title: `${place.name} · WSE Adventures`, url: url.href })
        .catch(error => { if (error.name !== "AbortError") copyMapLink(url.href); });
    } else {
      copyMapLink(url.href);
    }
  }

  function copyMapLink(url) {
    const copied = navigator.clipboard?.writeText(url);
    if (copied) copied.then(() => toast("Map link copied.")).catch(() => toast(url));
    else toast(url);
  }

  function updateDetailPanel(place) {
    $("map-place-name").textContent = place.name;
    $("map-place-category").textContent = [place.category || "Selected location", place.source || ""].filter(Boolean).join(" · ");
    $("map-place-description").textContent = place.description || "";
    $("map-place-description").hidden = !place.description;
    const facts = $("map-place-facts");
    facts.replaceChildren();
    addFact(facts, "Address", place.address);
    addFact(facts, "Region", place.region || countryLabel(place));
    addFact(facts, "Opening hours", place.openingHours);
    addFact(facts, "Price", place.price);
    addFact(facts, "Rating", Number.isFinite(place.rating) ? `${place.rating} / 5` : "");
    addFact(facts, "Coordinates", `${place.latitude.toFixed(5)}, ${place.longitude.toFixed(5)}`);
    if (place.seasonal) addFact(facts, "Seasonal", "Seasonal destination");
    setPlaceImage(place);
    const save = $("map-place-save");
    save.hidden = !placeIdPattern.test(place.id || "");
    save.dataset.savePlace = place.id || "";
    save.dataset.placeName = place.name;
    const share = $("map-place-share");
    share.dataset.sharePlace = placeIdPattern.test(place.id || "") ? place.id : "";
    share.dataset.placeName = place.name;
    $("map-place-details").hidden = !placeIdPattern.test(place.id || "");
    $("map-place-details").href = placeIdPattern.test(place.id || "") ? `/places/${encodeURIComponent(place.id)}` : "#";
    $("map-place-photos").hidden = !placeIdPattern.test(place.id || "");
    $("map-place-photos").href = placeIdPattern.test(place.id || "") ? `/places/${encodeURIComponent(place.id)}#destination-photos` : "#";
    $("map-place-photos").textContent = "View photos";
    loadGalleryPreview(place);
    $("map-route-destination").value = place.id ? place.name : `${place.latitude.toFixed(5)}, ${place.longitude.toFixed(5)}`;
    window.WseDiscovery?.updateSaveButtons();
  }

  function selectPlace(place, { push = true, zoom = 14 } = {}) {
    if (!place || !validPoint(place.latitude, place.longitude)) return;
    state.selectedPlace = { ...place };
    addOrUpdateMarker(state.selectedPlace);
    state.viewportIds.add(place.id);
    renderMarkers();
    updateDetailPanel(state.selectedPlace);
    openPanel(detailPanel);
    if (state.map.getZoom() < zoom || !state.map.getBounds().contains([place.latitude, place.longitude])) {
      state.map.flyTo([place.latitude, place.longitude], Math.max(state.map.getZoom(), zoom), { duration: .5 });
    }
    if (push) {
      const url = new URL(window.location.href);
      if (placeIdPattern.test(place.id || "")) {
        url.searchParams.set("destination", place.id);
        url.searchParams.delete("lat");
        url.searchParams.delete("lng");
      } else {
        url.searchParams.delete("destination");
        url.searchParams.set("lat", place.latitude.toFixed(5));
        url.searchParams.set("lng", place.longitude.toFixed(5));
      }
      url.searchParams.set("zoom", String(Math.max(state.map.getZoom(), zoom)));
      history.pushState({ mapPlace: place.id || "point" }, "", url);
    }
    loadFullManagedPlace(state.selectedPlace).then(fullPlace => {
      if (state.selectedPlace?.id !== place.id) return;
      state.selectedPlace = fullPlace;
      updateDetailPanel(fullPlace);
      addOrUpdateMarker(fullPlace);
    }).catch(error => {
      if (state.selectedPlace?.id === place.id) setStatus(error.message || "Some destination details could not be loaded.");
    });
    loadWeather(place);
  }

  function selectMapPoint(latitude, longitude) {
    const place = {
      name: "Selected map point",
      category: "Map location",
      latitude,
      longitude,
      source: "Map"
    };
    selectPlace(place);
  }

  async function loadPlaceById(id) {
    if (!placeIdPattern.test(id)) return null;
    const inMemory = state.places.get(id);
    if (inMemory) return inMemory;
    if (id.startsWith("wse-")) return (await requestJson(`/api/map/locations/${encodeURIComponent(id)}`)).place;
    if (id.startsWith("osm-")) return (await requestJson(`/api/locations/${encodeURIComponent(id)}`)).place;
    const response = await fetch("/locations.json");
    if (!response.ok) throw new Error("The shared destination could not be loaded.");
    const catalog = await response.json();
    const place = catalog.find(item => item.id === id);
    return place ? { ...place, category: place.category || "city", source: place.source || "GeoNames" } : null;
  }

  function updateUrlPosition() {
    if (!state.map || state.selectedPlace) return;
    const center = state.map.getCenter();
    const url = new URL(window.location.href);
    url.searchParams.delete("destination");
    url.searchParams.set("lat", center.lat.toFixed(5));
    url.searchParams.set("lng", center.lng.toFixed(5));
    url.searchParams.set("zoom", String(state.map.getZoom()));
    history.replaceState(history.state, "", url);
  }

  async function initializeUrlState() {
    const params = new URLSearchParams(window.location.search);
    const lat = Number(params.get("lat"));
    const lng = Number(params.get("lng"));
    const zoom = Number(params.get("zoom"));
    if (validPoint(lat, lng)) state.map.setView([lat, lng], Number.isFinite(zoom) ? Math.min(18, Math.max(2, zoom)) : 13);
    const id = params.get("destination");
    if (id) {
      try {
        const place = await loadPlaceById(id);
        if (place) selectPlace(place, { push: false });
        else setStatus("That destination is no longer available.");
      } catch (error) {
        setStatus(error.message || "The shared destination could not be loaded.");
      }
    }
  }

  async function renderSearchResults(query, { suggestionsOnly = false } = {}) {
    const endpoint = suggestionsOnly ? "/api/map/suggestions" : "/api/map/search";
    const params = new URLSearchParams({ q: query });
    state.searchController?.abort();
    state.searchController = new AbortController();
    try {
      const result = await requestJson(`${endpoint}?${params}`, { signal: state.searchController.signal });
      const places = (result.results || []).filter(matchesFilters);
      state.searchResults = places;
      suggestions.replaceChildren();
      for (const place of places) {
        addOrUpdateMarker(place);
        const option = document.createElement("button");
        option.type = "button";
        option.role = "option";
        option.setAttribute("aria-selected", "false");
        const name = document.createElement("strong");
        name.textContent = place.name;
        const meta = document.createElement("small");
        meta.textContent = [place.category || "Place", place.region || place.country || ""].filter(Boolean).join(" · ");
        option.append(name, meta);
        option.addEventListener("click", () => {
          suggestions.hidden = true;
          searchInput.setAttribute("aria-expanded", "false");
          state.activeSearchResults = true;
          renderResults(places, $("map-result-list"), $("map-results-empty"));
          selectPlace(place);
        });
        suggestions.append(option);
      }
      if (suggestionsOnly) {
        suggestions.hidden = !places.length;
        searchInput.setAttribute("aria-expanded", String(!suggestions.hidden));
      } else {
        state.activeSearchResults = true;
        renderResults(places, $("map-result-list"), $("map-results-empty"));
        openPanel(explorer);
        setStatus(result.message || `${places.length} matching places${result.source ? ` · ${result.source}` : ""}.`);
        suggestions.hidden = true;
        searchInput.setAttribute("aria-expanded", "false");
      }
    } catch (error) {
      if (error.name === "AbortError") return;
      if (!suggestionsOnly) {
        setStatus(error.message || "Search is temporarily unavailable; you can still explore the map.");
        $("map-results-empty").textContent = error.message || "Search is temporarily unavailable.";
      }
    }
  }

  function renderEmptySearchOptions() {
    suggestions.replaceChildren();
    const stateData = window.WseDiscovery?.getState() || {};
    const entries = [
      ...(stateData.recent || []).slice(0, 5).map(item => typeof item === "string" ? { name: item, category: "Recent search" } : item),
      ...(window.WSE_DESTINATIONS || []).slice(0, 4)
    ];
    const unique = [...new Map(entries.map(item => [item.name, item])).values()];
    for (const item of unique) {
      const button = document.createElement("button");
      button.type = "button";
      button.role = "option";
      button.setAttribute("aria-selected", "false");
      const name = document.createElement("strong");
      name.textContent = item.name;
      const meta = document.createElement("small");
      meta.textContent = item.category || item.country || "Popular destination";
      button.append(name, meta);
      button.addEventListener("click", () => {
        searchInput.value = item.name;
        searchInput.dispatchEvent(new Event("input", { bubbles: true }));
        searchInput.form.requestSubmit();
      });
      suggestions.append(button);
    }
    suggestions.hidden = !unique.length;
    searchInput.setAttribute("aria-expanded", String(!suggestions.hidden));
  }

  function getCurrentLocation(options = {}) {
    return new Promise((resolve, reject) => {
      if (!navigator.geolocation) {
        reject(new Error("Location services are not available in this browser."));
        return;
      }
      navigator.geolocation.getCurrentPosition(position => resolve({
        latitude: position.coords.latitude,
        longitude: position.coords.longitude,
        accuracy: position.coords.accuracy
      }), reject, { enableHighAccuracy: true, timeout: 12000, maximumAge: 30000, ...options });
    });
  }

  function showUserLocation(position, recenter) {
    const { latitude, longitude, accuracy } = position;
    if (!validPoint(latitude, longitude)) return;
    state.userCoordinates = { latitude, longitude };
    if (state.userMarker) state.map.removeLayer(state.userMarker);
    if (state.accuracyCircle) state.map.removeLayer(state.accuracyCircle);
    state.accuracyCircle = L.circle([latitude, longitude], {
      radius: Number.isFinite(accuracy) ? accuracy : 0,
      color: "#4285f4",
      weight: 1,
      fillColor: "#4285f4",
      fillOpacity: .12,
      interactive: false
    }).addTo(state.map);
    state.userMarker = L.circleMarker([latitude, longitude], {
      radius: 8,
      className: "map-current-location",
      interactive: false
    }).addTo(state.map);
    if (recenter) state.map.setView([latitude, longitude], Math.max(state.map.getZoom(), 14));
  }

  async function locateUser() {
    const button = $("map-locate");
    button.disabled = true;
    setStatus("Finding your current location…");
    try {
      const position = await getCurrentLocation();
      showUserLocation(position, true);
      setStatus(`Your location is shown with approximately ${Math.round(position.accuracy || 0)} m accuracy. It is not saved.`);
    } catch (error) {
      setStatus(error.code === 1
        ? "Location access was denied. Allow location in browser settings or continue exploring manually."
        : error.code === 3 ? "Location lookup timed out. Try again or keep exploring manually."
          : error.message || "Your location is unavailable right now.");
    } finally {
      button.disabled = false;
    }
  }

  function stopFollowing() {
    if (state.watchId !== null) navigator.geolocation.clearWatch(state.watchId);
    state.watchId = null;
    state.following = false;
    $("map-follow").setAttribute("aria-pressed", "false");
  }

  function toggleFollow() {
    if (state.following) {
      stopFollowing();
      setStatus("Location follow is off.");
      return;
    }
    if (!navigator.geolocation) {
      setStatus("Location services are not available in this browser.");
      return;
    }
    state.following = true;
    $("map-follow").setAttribute("aria-pressed", "true");
    state.watchId = navigator.geolocation.watchPosition(position => {
      showUserLocation({
        latitude: position.coords.latitude,
        longitude: position.coords.longitude,
        accuracy: position.coords.accuracy
      }, state.following);
    }, error => {
      stopFollowing();
      setStatus(error.code === 1
        ? "Location access was denied. Follow mode is off."
        : error.message || "Location updates stopped.");
    }, { enableHighAccuracy: true, maximumAge: 5000, timeout: 15000 });
    setStatus("Following your location. Drag the map to stop recentering.");
  }

  function mapTypeSettings(type) {
    if (type === "satellite") return {
      url: "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}",
      attribution: "Tiles &copy; Esri"
    };
    if (type === "terrain") return {
      url: "https://server.arcgisonline.com/ArcGIS/rest/services/World_Topo_Map/MapServer/tile/{z}/{y}/{x}",
      attribution: "Tiles &copy; Esri"
    };
    return { url: state.config?.tileUrl || "https://tile.openstreetmap.de/{z}/{x}/{y}.png", attribution: state.config?.tileAttribution || "&copy; OpenStreetMap contributors" };
  }

  function changeMapType(type) {
    const settings = mapTypeSettings(type);
    if (state.tile) state.map.removeLayer(state.tile);
    state.tile = L.tileLayer(settings.url, { maxZoom: 19, attribution: settings.attribution }).addTo(state.map);
    try { localStorage.setItem("wse-map-type", type); }
    catch (error) { console.warn("Could not save the selected map type:", error); }
  }

  function renderRouteModes() {
    const select = $("map-route-mode");
    select.replaceChildren();
    for (const mode of state.config?.routeModes || []) {
      const option = document.createElement("option");
      option.value = mode;
      option.textContent = mode[0].toUpperCase() + mode.slice(1);
      select.append(option);
    }
    if (!select.options.length) {
      const option = document.createElement("option");
      option.textContent = "Unavailable";
      option.value = "";
      select.append(option);
      $("map-route-submit").disabled = true;
      $("map-route-status").textContent = "Directions are unavailable until a routing service is configured.";
    }
  }

  function formatDistance(meters) {
    return meters >= 1000 ? `${(meters / 1000).toFixed(1)} km` : `${Math.round(meters)} m`;
  }

  function formatDuration(seconds) {
    const minutes = Math.max(1, Math.round(seconds / 60));
    if (minutes >= 60) return `${Math.floor(minutes / 60)} hr ${minutes % 60} min`;
    return `${minutes} min`;
  }

  async function resolveRoutePoint(value, isStart) {
    const query = value.trim();
    if (isStart && /^my location$/i.test(query)) {
      const position = state.userCoordinates || await getCurrentLocation();
      return { latitude: position.latitude, longitude: position.longitude };
    }
    const coordinateParts = query.split(",").map(part => part.trim());
    const coordinates = coordinateParts.map(Number);
    if (coordinateParts.length === 2 && coordinateParts.every(Boolean) && validPoint(coordinates[0], coordinates[1])) {
      return { latitude: coordinates[0], longitude: coordinates[1] };
    }
    const results = await requestJson(`/api/map/search?q=${encodeURIComponent(query)}`);
    const place = results.results?.[0];
    if (!place) throw new Error(`Could not find “${query}”. Choose a map result or enter coordinates.`);
    addOrUpdateMarker(place);
    return { latitude: place.latitude, longitude: place.longitude };
  }

  function clearRouteLines() {
    for (const line of state.routeLines) state.map.removeLayer(line);
    state.routeLines = [];
  }

  function renderRouteResults(routes) {
    const host = $("map-route-results");
    host.replaceChildren();
    clearRouteLines();
    state.routes = routes;
    state.selectedRoute = 0;
    routes.forEach((route, index) => {
      const line = L.geoJSON(route.geometry, {
        style: { color: index === 0 ? "#375f94" : "#7f9abd", weight: index === 0 ? 6 : 4, opacity: index === 0 ? .9 : .55, dashArray: index === 0 ? null : "7 6" }
      }).addTo(state.map);
      line.on("click", () => selectRoute(index));
      state.routeLines.push(line);
      const option = document.createElement("button");
      option.type = "button";
      option.className = "map-route-option";
      option.setAttribute("aria-pressed", String(index === 0));
      option.dataset.routeIndex = String(index);
      const summary = document.createElement("span");
      summary.textContent = route.summary || `Route ${index + 1}`;
      const metrics = document.createElement("strong");
      metrics.textContent = `${formatDuration(route.duration)} · ${formatDistance(route.distance)}`;
      option.append(summary, metrics);
      option.addEventListener("click", () => selectRoute(index));
      host.append(option);
    });
    selectRoute(0);
  }

  function selectRoute(index) {
    if (!state.routes[index]) return;
    state.selectedRoute = index;
    for (const [lineIndex, line] of state.routeLines.entries()) {
      line.setStyle({ color: lineIndex === index ? "#375f94" : "#7f9abd", weight: lineIndex === index ? 7 : 4, opacity: lineIndex === index ? .95 : .52, dashArray: lineIndex === index ? null : "7 6" });
      if (lineIndex === index) line.bringToFront();
    }
    for (const button of $("map-route-results").querySelectorAll("[data-route-index]")) {
      button.setAttribute("aria-pressed", String(Number(button.dataset.routeIndex) === index));
    }
    const route = state.routes[index];
    const stepsHost = $("map-route-steps");
    stepsHost.replaceChildren();
    const steps = document.createElement("ol");
    steps.className = "map-route-steps";
    for (const step of route.steps || []) {
      const item = document.createElement("li");
      item.textContent = `${step.instruction} · ${formatDistance(step.distance)} · ${formatDuration(step.duration)}`;
      steps.append(item);
    }
    stepsHost.append(steps);
    const bounds = state.routeLines[index].getBounds();
    const isMobile = window.matchMedia("(max-width: 760px)").matches;
    if (bounds.isValid()) state.map.fitBounds(bounds, {
      paddingTopLeft: isMobile ? [18, 150] : [420, 90],
      paddingBottomRight: isMobile ? [18, 220] : [90, 90],
      maxZoom: 15
    });
  }

  async function calculateRoute(event) {
    event.preventDefault();
    if (!state.config?.routeModes?.length) return;
    const submit = $("map-route-submit");
    submit.disabled = true;
    $("map-route-results").replaceChildren();
    $("map-route-status").textContent = "Finding the route…";
    try {
      const [start, destination] = await Promise.all([
        resolveRoutePoint($("map-route-start").value, true),
        resolveRoutePoint($("map-route-destination").value, false)
      ]);
      const csrf = await requestJson("/api/csrf");
      const result = await requestJson("/api/map/routes", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-CSRF-Token": csrf.csrfToken },
        body: JSON.stringify({ start: [start.latitude, start.longitude], destination: [destination.latitude, destination.longitude], mode: $("map-route-mode").value })
      });
      if (!result.routes?.length) throw new Error("No route was found for these locations.");
      $("map-route-status").textContent = `${result.routes.length} route${result.routes.length === 1 ? "" : "s"} available. Select a route to view its steps.`;
      renderRouteResults(result.routes);
    } catch (error) {
      $("map-route-status").textContent = error.message || "Route calculation failed. Continue exploring the map.";
    } finally {
      submit.disabled = !state.config?.routeModes?.length;
    }
  }

  function openDirections(place = state.selectedPlace) {
    openPanel(directionsPanel);
    if (place) $("map-route-destination").value = place.id ? place.name : `${place.latitude.toFixed(5)}, ${place.longitude.toFixed(5)}`;
    if (place && !state.config?.routeModes?.length) {
      $("map-route-status").textContent = "Directions are unavailable until a routing service is configured.";
    }
    $("map-route-start").focus();
  }

  function distanceKm(a, b) {
    const radians = value => value * Math.PI / 180;
    const dLat = radians(b.latitude - a.latitude);
    const dLng = radians(b.longitude - a.longitude);
    const value = Math.sin(dLat / 2) ** 2 + Math.cos(radians(a.latitude)) * Math.cos(radians(b.latitude)) * Math.sin(dLng / 2) ** 2;
    return 6371 * 2 * Math.atan2(Math.sqrt(value), Math.sqrt(1 - value));
  }

  async function searchNearby(event) {
    event.preventDefault();
    const host = $("map-nearby-results");
    const message = $("map-nearby-status");
    host.replaceChildren();
    message.textContent = "Searching nearby map data…";
    state.nearbyController?.abort();
    state.nearbyController = new AbortController();
    try {
      const location = state.userCoordinates || state.map.getCenter();
      const center = {
        latitude: location.latitude ?? location.lat,
        longitude: location.longitude ?? location.lng
      };
      const radius = Number($("map-nearby-radius").value);
      const latDelta = radius / 111;
      const lngDelta = Math.min(180, radius / Math.max(15, 111 * Math.cos(center.latitude * Math.PI / 180)));
      const clampLat = value => Math.max(-85, Math.min(85, value));
      const wrapLng = value => ((value + 180) % 360 + 360) % 360 - 180;
      const bbox = [clampLat(center.latitude - latDelta), wrapLng(center.longitude - lngDelta), clampLat(center.latitude + latDelta), wrapLng(center.longitude + lngDelta)].join(",");
      const result = await requestJson(`/api/locations/nearby?bbox=${encodeURIComponent(bbox)}`, { signal: state.nearbyController.signal });
      const category = $("map-nearby-category").value;
      const places = (result.locations || []).map(place => ({ ...place, distance: distanceKm(center, place) }))
        .filter(place => place.distance <= radius && (category === "all" || category === placeCategory(place)))
        .sort((left, right) => left.distance - right.distance);
      for (const place of places) addOrUpdateMarker(place);
      $("map-nearby-empty").hidden = places.length > 0;
      renderResults(places.map(place => ({ ...place, region: `${place.distance.toFixed(1)} km away` })), host, $("map-nearby-empty"));
      message.textContent = places.length ? `${places.length} nearby places · OpenStreetMap` : "No nearby places found in this radius.";
    } catch (error) {
      if (error.name === "AbortError") return;
      message.textContent = error.message || "Nearby search is temporarily unavailable.";
    }
  }

  function toggleFullscreen() {
    if (document.fullscreenElement === stage) {
      document.exitFullscreen?.();
      return;
    }
    stage.requestFullscreen?.().catch(() => toast("Full-screen mode is unavailable in this browser."));
  }

  function wireControls() {
    $("map-zoom-in").addEventListener("click", () => state.map.zoomIn());
    $("map-zoom-out").addEventListener("click", () => state.map.zoomOut());
    $("map-home").addEventListener("click", () => {
      state.selectedPlace = null;
      openPanel(explorer);
      const view = state.config?.defaultView || { latitude: 20, longitude: 0, zoom: 2 };
      state.map.setView([view.latitude, view.longitude], view.zoom);
    });
    $("map-locate").addEventListener("click", locateUser);
    $("map-follow").addEventListener("click", toggleFollow);
    $("map-fullscreen").addEventListener("click", toggleFullscreen);
    document.addEventListener("fullscreenchange", () => {
      const active = document.fullscreenElement === stage;
      $("map-fullscreen").setAttribute("aria-pressed", String(active));
      $("map-fullscreen").setAttribute("aria-label", active ? "Exit full screen map" : "View map full screen");
      window.setTimeout(() => state.map.invalidateSize(), 50);
    });
    mapTypeSelect.addEventListener("change", () => changeMapType(mapTypeSelect.value));
    $("map-directions-toggle").addEventListener("click", () => openDirections());
    $("map-nearby-toggle").addEventListener("click", () => openPanel(nearbyPanel));
    $("map-place-directions").addEventListener("click", () => openDirections(state.selectedPlace));
    $("map-place-share").addEventListener("click", event => {
      event.preventDefault();
      event.stopPropagation();
      if (state.selectedPlace) shareSelectedPlace(state.selectedPlace);
    });
    $("map-place-close").addEventListener("click", () => {
      state.selectedPlace = null;
      openPanel(explorer);
      updateUrlPosition();
    });
    $("map-route-form").addEventListener("submit", calculateRoute);
    $("map-route-swap").addEventListener("click", () => {
      const start = $("map-route-start");
      const destination = $("map-route-destination");
      [start.value, destination.value] = [destination.value, start.value];
    });
    $("map-nearby-form").addEventListener("submit", searchNearby);
    $("map-search-clear").addEventListener("click", () => {
      searchInput.value = "";
      $("map-search-clear").hidden = true;
      state.activeSearchResults = false;
      suggestions.hidden = true;
      searchInput.focus();
      loadViewport().catch(error => setStatus(error.message));
    });
    searchInput.addEventListener("focus", () => {
      if (searchInput.value.trim().length >= 2) renderSearchResults(searchInput.value.trim(), { suggestionsOnly: true });
      else renderEmptySearchOptions();
    });
    searchInput.addEventListener("input", () => {
      const query = searchInput.value.trim();
      $("map-search-clear").hidden = !query;
      clearTimeout(state.searchTimer);
      if (query.length < 2) {
        renderEmptySearchOptions();
        return;
      }
      state.searchTimer = window.setTimeout(() => renderSearchResults(query, { suggestionsOnly: true }), 250);
    });
    searchInput.addEventListener("keydown", event => {
      if (event.key === "Escape") {
        suggestions.hidden = true;
        searchInput.setAttribute("aria-expanded", "false");
      }
    });
    $("map-search-form").addEventListener("submit", async event => {
      event.preventDefault();
      const query = searchInput.value.trim();
      if (query.length < 2) return;
      suggestions.hidden = true;
      searchInput.setAttribute("aria-expanded", "false");
      await window.WseDiscovery?.rememberSearch(query);
      await renderSearchResults(query);
    });
    document.addEventListener("click", event => {
      if (!event.target.closest(".map-app-search")) {
        suggestions.hidden = true;
        searchInput.setAttribute("aria-expanded", "false");
      }
    });
    for (const button of document.querySelectorAll("[data-close-panel]")) {
      button.addEventListener("click", () => {
        closePanels();
        if (state.selectedPlace) state.selectedPlace = null;
        updateUrlPosition();
      });
    }
    state.map.on("movestart", event => {
      if (event.originalEvent && state.following) {
        stopFollowing();
        setStatus("Location follow stopped because you moved the map.");
      }
    });
    state.map.on("moveend", scheduleViewportLoad);
    state.map.on("click", event => selectMapPoint(event.latlng.lat, event.latlng.lng));
    window.addEventListener("popstate", async () => {
      const params = new URLSearchParams(window.location.search);
      const id = params.get("destination");
      if (id) {
        try {
          const place = await loadPlaceById(id);
          if (place) selectPlace(place, { push: false });
        } catch (error) { setStatus(error.message); }
      } else {
        state.selectedPlace = null;
        closePanels();
        const latitude = Number(params.get("lat"));
        const longitude = Number(params.get("lng"));
        const zoom = Number(params.get("zoom"));
        if (validPoint(latitude, longitude)) state.map.setView([latitude, longitude], Number.isFinite(zoom) ? zoom : state.map.getZoom());
        openPanel(explorer);
      }
    });
  }

  async function initialize() {
    try {
      if (!window.L || typeof L.markerClusterGroup !== "function") throw new Error("The map library did not load. Refresh the page to try again.");
      try { state.config = await requestJson("/api/map/config"); }
      catch (error) {
        state.config = { defaultView: { latitude: 20, longitude: 0, zoom: 2 }, routeModes: [] };
        setStatus(`${error.message} Loading the map with standard settings.`);
      }
      const view = state.config.defaultView;
      state.map = L.map("adventure-map", { minZoom: 2, maxZoom: 19, worldCopyJump: true, zoomControl: false })
        .setView([view.latitude, view.longitude], view.zoom);
      state.cluster = L.markerClusterGroup({
        chunkedLoading: true,
        maxClusterRadius: 54,
        iconCreateFunction(cluster) {
          return L.divIcon({ html: `<span>${cluster.getChildCount().toLocaleString()}</span>`, className: "map-marker-cluster", iconSize: L.point(42, 42) });
        }
      }).addTo(state.map);
      const savedType = (() => {
        try { return localStorage.getItem("wse-map-type"); } catch { return null; }
      })();
      const preferenceType = window.WsePreferences?.readAppSettings()?.map?.defaultType;
      const initialType = ["standard", "satellite", "terrain"].includes(savedType) ? savedType
        : ["standard", "satellite", "terrain"].includes(preferenceType) ? preferenceType : "standard";
      mapTypeSelect.value = initialType;
      changeMapType(initialType);
      createCategoryFilters();
      renderRouteModes();
      wireControls();
      await window.WseDiscovery?.ready;
      await initializeUrlState();
      await loadViewport();
    } catch (error) {
      setStatus(error.message || "The map could not be started.");
      const mapHost = $("adventure-map");
      mapHost.setAttribute("aria-label", error.message || "The map could not be started.");
    }
  }

  initialize();
})();
