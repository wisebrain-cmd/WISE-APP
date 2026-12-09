(() => {
  "use strict";

  const categories = ["attractions", "beaches", "hotels", "restaurants", "historical", "nature", "museums", "shopping", "entertainment", "transport", "events"];
  const root = document.getElementById("map-admin-root");
  let csrfToken = "";
  let locations = [];
  let selectedId = "";
  let listPage = 0;
  const listPageSize = 50;
  let picker;
  let pickerMarker;
  let imageData = "";

  function make(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  async function api(url, options = {}) {
    const headers = { ...(options.headers || {}) };
    if (options.method && options.method !== "GET") {
      if (!csrfToken) {
        const tokenResult = await fetch("/api/csrf", { credentials: "same-origin", cache: "no-store" });
        if (!tokenResult.ok) throw new Error("Could not start a secure request.");
        csrfToken = (await tokenResult.json()).csrfToken;
      }
      headers["Content-Type"] = "application/json";
      headers["X-CSRF-Token"] = csrfToken;
    }
    const response = await fetch(url, { ...options, headers, credentials: "same-origin", cache: "no-store" });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) {
      if (response.status === 401) window.location.assign("/login.html?next=%2Fadmin%2Fmap-locations");
      if (response.status === 403 && options.method) csrfToken = "";
      throw new Error(payload.error || `Request failed (${response.status}).`);
    }
    return payload;
  }

  function showMessage(message, isError = false) {
    const node = document.getElementById("map-admin-message");
    node.textContent = message;
    node.className = isError ? "platform-error" : "platform-success";
    node.hidden = false;
  }

  function field(labelText, name, type = "text", required = false) {
    const wrapper = make("label", `map-admin-field${type === "textarea" ? " map-admin-field-wide" : ""}`);
    wrapper.append(make("span", "", labelText));
    let input;
    if (type === "textarea") input = document.createElement("textarea");
    else if (type === "select") input = document.createElement("select");
    else input = document.createElement("input");
    input.name = name;
    input.id = `map-admin-${name}`;
    if (!["textarea", "select"].includes(type)) input.type = type;
    if (required) input.required = true;
    wrapper.append(input);
    return { wrapper, input };
  }

  function setPickerCoordinates(latitude, longitude, pan = true) {
    const lat = Number(latitude);
    const lng = Number(longitude);
    if (!Number.isFinite(lat) || lat < -90 || lat > 90 || !Number.isFinite(lng) || lng < -180 || lng > 180) return;
    document.getElementById("map-admin-latitude").value = String(lat);
    document.getElementById("map-admin-longitude").value = String(lng);
    if (pickerMarker) pickerMarker.setLatLng([lat, lng]);
    else pickerMarker = L.marker([lat, lng]).addTo(picker);
    if (pan) picker.setView([lat, lng], Math.max(picker.getZoom(), 12));
  }

  function initPicker() {
    picker = L.map("map-admin-picker", { zoomControl: true }).setView([20, 0], 2);
    L.tileLayer("https://tile.openstreetmap.de/{z}/{x}/{y}.png", {
      maxZoom: 19,
      attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap contributors</a>'
    }).addTo(picker);
    picker.on("click", event => setPickerCoordinates(event.latlng.lat.toFixed(6), event.latlng.lng.toFixed(6), false));
  }

  function buildPage() {
    root.replaceChildren();
    const heading = make("section", "platform-heading");
    const title = make("div");
    title.append(make("p", "platform-eyebrow", "WSE ADVENTURES · ADMIN"));
    title.append(make("h1", "platform-title", "Map locations"));
    title.append(make("p", "platform-lead", "Add and maintain WSE destinations used by map search and markers. Only administrators can edit these locations."));
    heading.append(title);
    root.append(heading);

    const message = make("p", "platform-error");
    message.id = "map-admin-message";
    message.hidden = true;
    message.setAttribute("role", "status");
    root.append(message);

    const grid = make("div", "platform-grid");
    const listCard = make("section", "platform-card platform-span-12");
    listCard.append(make("h2", "", "Managed destinations"));
    const listStatus = make("p", "platform-empty", "");
    listStatus.id = "map-admin-list-status";
    const toolbar = make("div", "platform-toolbar");
    const search = document.createElement("input");
    search.type = "search";
    search.placeholder = "Filter destinations";
    search.setAttribute("aria-label", "Filter managed destinations");
    const addButton = make("button", "platform-button", "Add destination");
    addButton.type = "button";
    addButton.addEventListener("click", resetForm);
    toolbar.append(search, addButton);
    const list = make("div", "platform-table-wrap");
    list.id = "map-admin-list";
    const listPagination = make("div", "platform-pagination");
    const listPageLabel = make("span", "", "");
    listPageLabel.id = "map-admin-page-label";
    const previousPage = make("button", "platform-button secondary", "Previous");
    previousPage.type = "button";
    previousPage.id = "map-admin-previous";
    previousPage.addEventListener("click", () => { listPage -= 1; renderList(search.value); });
    const nextPage = make("button", "platform-button secondary", "Next");
    nextPage.type = "button";
    nextPage.id = "map-admin-next";
    nextPage.addEventListener("click", () => { listPage += 1; renderList(search.value); });
    listPagination.append(listPageLabel, previousPage, nextPage);
    listCard.append(toolbar, listStatus, list, listPagination);
    search.addEventListener("input", () => { listPage = 0; renderList(search.value); });

    const formCard = make("section", "platform-card platform-span-12");
    formCard.id = "map-admin-form-card";
    formCard.append(make("h2", "", "Add or edit a destination"));
    const form = document.createElement("form");
    form.id = "map-admin-form";
    form.className = "map-admin-form";
    const fields = [
      field("Destination name", "name", "text", true),
      field("Category", "category", "select", true),
      field("Latitude", "latitude", "number", true),
      field("Longitude", "longitude", "number", true),
      field("Address", "address"),
      field("Region", "region"),
      field("Country", "country"),
      field("Country code (ISO 3166-1 alpha-2)", "countryCode"),
      field("City or locality", "city"),
      field("Continent", "continent"),
      field("Description", "description", "textarea"),
      field("Website", "website", "url"),
      field("Opening hours", "openingHours"),
      field("Price information", "price"),
      field("Tags (comma-separated)", "tags"),
      field("Amenities (comma-separated)", "amenities"),
      field("Accessibility information (comma-separated)", "accessibility")
    ];
    for (const item of fields) form.append(item.wrapper);
    const categorySelect = fields.find(item => item.input.name === "category").input;
    for (const category of categories) {
      const option = make("option", "", category.replaceAll("_", " "));
      option.value = category;
      categorySelect.append(option);
    }
    const imageField = field("Destination image (PNG, JPEG or WebP; up to 256 KB)", "imageFile", "file");
    imageField.input.accept = "image/png,image/jpeg,image/webp";
    imageField.input.required = true;
    form.append(imageField.wrapper);
    const imageClear = make("label", "map-admin-check");
    const clearImage = document.createElement("input");
    clearImage.type = "checkbox";
    clearImage.name = "clearImage";
    imageClear.append(clearImage, document.createTextNode("Remove current image"));
    form.append(imageClear);
    for (const [name, label] of [["featured", "Featured destination"], ["seasonal", "Seasonal destination"], ["active", "Visible on the map"]]) {
      const wrapper = make("label", "map-admin-check");
      const input = document.createElement("input");
      input.type = "checkbox";
      input.name = name;
      input.checked = name !== "active" ? false : true;
      wrapper.append(input, document.createTextNode(label));
      form.append(wrapper);
    }
    const pickerLabel = make("h3", "", "Choose coordinates on the map");
    const pickerHelp = make("p", "map-admin-help", "Click the map to set coordinates, search for a place above, or enter latitude and longitude.");
    const geocodeRow = make("div", "map-admin-toolbar");
    const geocode = document.createElement("input");
    geocode.type = "search";
    geocode.placeholder = "Search for a place";
    geocode.setAttribute("aria-label", "Search for a place to set coordinates");
    const geocodeButton = make("button", "platform-button secondary", "Find");
    geocodeButton.type = "button";
    geocodeRow.append(geocode, geocodeButton);
    const geocodeResults = make("div", "map-admin-geocode-results");
    geocodeButton.addEventListener("click", async () => {
      const query = geocode.value.trim();
      if (query.length < 2) return;
      geocodeButton.disabled = true;
      try {
        const result = await api(`/api/map/search?q=${encodeURIComponent(query)}`);
        geocodeResults.replaceChildren();
        if (!result.results?.length) {
          geocodeResults.append(make("p", "platform-empty", result.message || "No matching places found."));
          return;
        }
        for (const place of result.results) {
          const button = make("button", "platform-button secondary", `${place.name} · ${place.category || "Place"}`);
          button.type = "button";
          button.addEventListener("click", () => {
            setPickerCoordinates(place.latitude, place.longitude);
            if (!document.getElementById("map-admin-address").value && place.address) document.getElementById("map-admin-address").value = place.address;
          });
          geocodeResults.append(button);
        }
      } catch (error) {
        showMessage(error.message || "Location search failed.", true);
      } finally {
        geocodeButton.disabled = false;
      }
    });
    const pickerMap = make("div", "map-admin-picker");
    pickerMap.id = "map-admin-picker";
    form.append(pickerLabel, pickerHelp, geocodeRow, geocodeResults, pickerMap);
    const actions = make("div", "platform-quick-actions");
    const save = make("button", "platform-button", "Save destination");
    save.type = "submit";
    const cancel = make("button", "platform-button secondary", "Clear form");
    cancel.type = "button";
    cancel.addEventListener("click", resetForm);
    const del = make("button", "platform-button danger", "Deactivate destination");
    del.type = "button";
    del.id = "map-admin-delete";
    del.hidden = true;
    del.addEventListener("click", deactivateLocation);
    actions.append(save, cancel, del);
    form.append(actions);
    form.addEventListener("submit", saveLocation);
    formCard.append(form);
    grid.append(listCard, formCard);
    root.append(grid);
    initPicker();
  }

  function renderList(filter = "") {
    const host = document.getElementById("map-admin-list");
    const table = document.createElement("table");
    table.className = "platform-table";
    table.setAttribute("aria-label", "Managed map destinations");
    const head = document.createElement("thead");
    const headRow = document.createElement("tr");
    ["Name", "Category", "Coordinates", "Status", "Actions"].forEach(label => headRow.append(make("th", "", label)));
    head.append(headRow);
    const body = document.createElement("tbody");
    const query = filter.trim().toLocaleLowerCase();
    const filtered = locations.filter(place => `${place.name} ${place.category} ${place.region} ${place.address} ${place.city} ${place.country} ${place.continent}`.toLocaleLowerCase().includes(query));
    const pageCount = Math.max(1, Math.ceil(filtered.length / listPageSize));
    listPage = Math.min(listPage, pageCount - 1);
    const pageLocations = filtered.slice(listPage * listPageSize, (listPage + 1) * listPageSize);
    document.getElementById("map-admin-list-status").textContent = `${filtered.length.toLocaleString()} destinations · ${locations.length.toLocaleString()} total`;
    document.getElementById("map-admin-page-label").textContent = `${listPage + 1} of ${pageCount}`;
    document.getElementById("map-admin-previous").disabled = listPage === 0;
    document.getElementById("map-admin-next").disabled = listPage >= pageCount - 1;
    if (!pageLocations.length) {
      const row = document.createElement("tr");
      const cell = make("td", "", "No managed destinations match this filter.");
      cell.colSpan = 5;
      row.append(cell);
      body.append(row);
    }
    for (const place of pageLocations) {
      const row = document.createElement("tr");
      const name = document.createElement("td");
      name.append(make("strong", "", place.name));
      if (place.country || place.city) name.append(make("small", "", [place.city, place.country].filter(Boolean).join(" · ")));
      if (place.featured || place.seasonal) name.append(make("small", "", [place.featured && "Featured", place.seasonal && "Seasonal"].filter(Boolean).join(" · ")));
      row.append(name, make("td", "", place.category), make("td", "", `${place.latitude.toFixed(5)}, ${place.longitude.toFixed(5)}`), make("td", "", place.active ? "Visible" : "Inactive"));
      const actions = document.createElement("td");
      const edit = make("button", "platform-button secondary", "Edit");
      edit.type = "button";
      edit.addEventListener("click", () => editLocation(place));
      actions.append(edit);
      row.append(actions);
      body.append(row);
    }
    table.append(head, body);
    host.replaceChildren(table);
  }

  function resetForm() {
    selectedId = "";
    imageData = "";
    const form = document.getElementById("map-admin-form");
    form.reset();
    form.elements.active.checked = true;
    form.elements.imageFile.required = true;
    document.getElementById("map-admin-form-card").querySelector("h2").textContent = "Add or edit a destination";
    document.getElementById("map-admin-delete").hidden = true;
    document.getElementById("map-admin-form-card").scrollIntoView({ behavior: "smooth", block: "start" });
    setPickerCoordinates(20, 0);
  }

  function editLocation(place) {
    selectedId = place.id;
    imageData = "";
    const form = document.getElementById("map-admin-form");
    form.elements.imageFile.required = false;
    for (const name of ["name", "category", "latitude", "longitude", "address", "region", "country", "countryCode", "city", "continent", "description", "website", "openingHours", "price"]) {
      form.elements[name].value = place[name] ?? "";
    }
    for (const name of ["tags", "amenities", "accessibility"]) form.elements[name].value = (place[name] || []).join(", ");
    for (const name of ["featured", "seasonal", "active"]) form.elements[name].checked = Boolean(place[name]);
    form.elements.clearImage.checked = false;
    document.getElementById("map-admin-form-card").querySelector("h2").textContent = `Edit ${place.name}`;
    document.getElementById("map-admin-delete").hidden = !place.active;
    setPickerCoordinates(place.latitude, place.longitude);
    document.getElementById("map-admin-form-card").scrollIntoView({ behavior: "smooth", block: "start" });
  }

  async function imageToDataUrl(file) {
    if (!file) return "";
    if (!/^image\/(?:png|jpeg|webp)$/.test(file.type) || file.size > 256 * 1024) {
      throw new Error("Choose a PNG, JPEG or WebP image up to 256 KB.");
    }
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.addEventListener("load", () => resolve(String(reader.result)));
      reader.addEventListener("error", () => reject(new Error("Could not read the selected image.")));
      reader.readAsDataURL(file);
    });
  }

  async function saveLocation(event) {
    event.preventDefault();
    const form = event.currentTarget;
    const latitude = Number(form.elements.latitude.value);
    const longitude = Number(form.elements.longitude.value);
    if (!Number.isFinite(latitude) || latitude < -90 || latitude > 90 || !Number.isFinite(longitude) || longitude < -180 || longitude > 180) {
      showMessage("Enter a latitude from -90 to 90 and longitude from -180 to 180.", true);
      return;
    }
    const submit = form.querySelector('[type="submit"]');
    submit.disabled = true;
    try {
      const uploaded = await imageToDataUrl(form.elements.imageFile.files?.[0]);
      const body = {
        name: form.elements.name.value.trim(),
        category: form.elements.category.value,
        latitude,
        longitude,
        address: form.elements.address.value.trim(),
        region: form.elements.region.value.trim(),
        country: form.elements.country.value.trim(),
        countryCode: form.elements.countryCode.value.trim().toUpperCase(),
        city: form.elements.city.value.trim(),
        continent: form.elements.continent.value.trim(),
        description: form.elements.description.value.trim(),
        website: form.elements.website.value.trim(),
        openingHours: form.elements.openingHours.value.trim(),
        price: form.elements.price.value.trim(),
        tags: form.elements.tags.value.split(",").map(value => value.trim()).filter(Boolean),
        amenities: form.elements.amenities.value.split(",").map(value => value.trim()).filter(Boolean),
        accessibility: form.elements.accessibility.value.split(",").map(value => value.trim()).filter(Boolean),
        featured: form.elements.featured.checked,
        seasonal: form.elements.seasonal.checked,
        active: form.elements.active.checked,
        clearImage: form.elements.clearImage.checked
      };
      if (uploaded) body.imageData = uploaded;
      const result = await api(selectedId ? `/api/admin/map-locations/${encodeURIComponent(selectedId)}` : "/api/admin/map-locations", {
        method: selectedId ? "PUT" : "POST",
        body: JSON.stringify(body)
      });
      showMessage(selectedId ? "Destination updated." : "Destination added.");
      locations = selectedId
        ? locations.map(place => place.id === result.place.id ? result.place : place)
        : [result.place, ...locations];
      listPage = 0;
      renderList(document.querySelector('[aria-label="Filter managed destinations"]')?.value || "");
      resetForm();
    } catch (error) {
      showMessage(error.message || "Could not save this destination.", true);
    } finally {
      submit.disabled = false;
    }
  }

  async function deactivateLocation() {
    if (!selectedId) return;
    const button = document.getElementById("map-admin-delete");
    button.disabled = true;
    try {
      await api(`/api/admin/map-locations/${encodeURIComponent(selectedId)}`, { method: "DELETE", body: "{}" });
      locations = locations.map(place => place.id === selectedId ? { ...place, active: false } : place);
      renderList(document.querySelector('[aria-label="Filter managed destinations"]')?.value || "");
      resetForm();
      showMessage("Destination deactivated.");
    } catch (error) {
      showMessage(error.message || "Could not deactivate this destination.", true);
    } finally {
      button.disabled = false;
    }
  }

  async function initialize() {
    try {
      if (!window.L) throw new Error("The map location picker did not load. Refresh the page to try again.");
      const result = await api("/api/admin/map-locations");
      locations = result.locations || [];
      buildPage();
      renderList();
    } catch (error) {
      root.replaceChildren();
      root.append(make("p", "platform-error", error.message || "Could not load map administration."));
    }
  }

  initialize();
})();
