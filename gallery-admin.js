(() => {
  "use strict";

  const root = document.getElementById("gallery-admin-root");
  const pageSize = 30;
  const categories = [
    ["", "Uncategorized"], ["attractions", "Main attractions"], ["landscapes", "Landscapes"],
    ["architecture", "Architecture"], ["activities", "Activities"], ["accommodation", "Accommodation"],
    ["food-culture", "Food & culture"], ["surroundings", "Surroundings"], ["visitor-experiences", "Visitor experiences"]
  ];
  let csrfToken = "";
  let offset = 0;
  let query = "";
  let total = 0;
  let selectedId = "";
  let destinations = [];
  let gallery = null;
  let requestSequence = 0;
  let searchTimer;

  function make(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  async function api(url, options = {}) {
    const method = options.method || "GET";
    const headers = { ...(options.headers || {}) };
    if (method !== "GET") {
      if (!csrfToken) {
        const tokenResponse = await fetch("/api/csrf", { credentials: "same-origin", cache: "no-store" });
        if (!tokenResponse.ok) throw new Error("Could not start a secure request.");
        csrfToken = (await tokenResponse.json()).csrfToken;
      }
      headers["X-CSRF-Token"] = csrfToken;
      if (options.body && !(options.body instanceof FormData)) headers["Content-Type"] = "application/json";
    }
    const response = await fetch(url, { ...options, headers, credentials: "same-origin", cache: "no-store" });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) {
      if (response.status === 401) window.location.assign("/login.html?next=%2Fadmin%2Fgalleries");
      if (response.status === 403 && method !== "GET") csrfToken = "";
      throw new Error(payload.error || `Request failed (${response.status}).`);
    }
    return payload;
  }

  function setMessage(message, isError = false) {
    const node = document.getElementById("gallery-admin-message");
    if (!node) return;
    node.textContent = message;
    node.className = isError ? "platform-error gallery-admin-message" : "platform-success gallery-admin-message";
    node.hidden = false;
  }

  function createPage() {
    root.replaceChildren();
    const heading = make("section", "platform-heading");
    const title = make("div");
    title.append(make("p", "platform-eyebrow", "WSE ADVENTURES · ADMIN"));
    title.append(make("h1", "platform-title", "Destination galleries"));
    title.append(make("p", "platform-lead", "Review licensed destination photos, manage captions and ordering, and track the 20-photo target. Only verified, unique photos appear publicly."));
    heading.append(title);
    root.append(heading);

    const message = make("p", "platform-error gallery-admin-message");
    message.id = "gallery-admin-message";
    message.setAttribute("role", "status");
    message.hidden = true;
    root.append(message);

    const inventory = make("section", "platform-card gallery-inventory");
    inventory.append(make("h2", "", "Destination status"));
    inventory.append(make("p", "gallery-disclosure", "Inventory includes the 3,000 bundled GeoNames cities and active WSE-managed locations. OpenStreetMap attractions are discovered for individual map views and cannot be enumerated as a finite global directory."));
    const toolbar = make("div", "platform-toolbar gallery-toolbar");
    const search = document.createElement("input");
    search.type = "search";
    search.placeholder = "Search destinations";
    search.setAttribute("aria-label", "Search destinations");
    search.addEventListener("input", () => {
      clearTimeout(searchTimer);
      searchTimer = setTimeout(() => {
        query = search.value.trim();
        offset = 0;
        loadInventory();
      }, 250);
    });
    const count = make("span", "gallery-inventory-count", "");
    count.id = "gallery-inventory-count";
    toolbar.append(search, count);
    const table = make("div", "gallery-table-wrap");
    table.id = "gallery-destination-list";
    const pager = make("div", "gallery-pager");
    const previous = make("button", "platform-button secondary", "Previous");
    previous.type = "button";
    previous.id = "gallery-previous";
    previous.addEventListener("click", () => { offset = Math.max(0, offset - pageSize); loadInventory(); });
    const pageLabel = make("span", "", "");
    pageLabel.id = "gallery-page-label";
    const next = make("button", "platform-button secondary", "Next");
    next.type = "button";
    next.id = "gallery-next";
    next.addEventListener("click", () => { offset += pageSize; loadInventory(); });
    pager.append(previous, pageLabel, next);
    inventory.append(toolbar, table, pager);
    root.append(inventory);

    const editor = make("section", "platform-card gallery-editor");
    editor.id = "gallery-editor";
    editor.append(make("p", "gallery-editor-placeholder", "Choose a destination to review its photos and add licensed images."));
    root.append(editor);
  }

  function renderInventory() {
    const list = document.getElementById("gallery-destination-list");
    list.replaceChildren();
    const table = document.createElement("table");
    const head = document.createElement("thead");
    const header = document.createElement("tr");
    for (const label of ["Destination", "Verified", "Missing", "Broken", "Duplicates", "Status"]) {
      header.append(make("th", "", label));
    }
    head.append(header);
    const body = document.createElement("tbody");
    destinations.forEach(destination => {
      const row = document.createElement("tr");
      row.classList.toggle("is-selected", selectedId === destination.id);
      const nameCell = document.createElement("td");
      const select = make("button", "gallery-destination-select", `${destination.name}${destination.country ? ` · ${destination.country}` : ""}`);
      select.type = "button";
      select.addEventListener("click", () => selectDestination(destination.id));
      nameCell.append(select);
      row.append(nameCell);
      row.append(make("td", "", String(destination.verified)));
      row.append(make("td", "", String(destination.missing)));
      row.append(make("td", "", String(destination.broken)));
      row.append(make("td", "", String(destination.duplicates)));
      row.append(make("td", `gallery-state gallery-state-${destination.status.replaceAll(" ", "-")}`, destination.status));
      body.append(row);
    });
    table.append(head, body);
    list.append(table);
    document.getElementById("gallery-inventory-count").textContent = `${total.toLocaleString()} destinations`;
    document.getElementById("gallery-page-label").textContent = total
      ? `${offset + 1}–${Math.min(offset + destinations.length, total)} of ${total}` : "No results";
    document.getElementById("gallery-previous").disabled = offset === 0;
    document.getElementById("gallery-next").disabled = offset + pageSize >= total;
  }

  async function loadInventory() {
    try {
      const params = new URLSearchParams({ q: query, limit: String(pageSize), offset: String(offset) });
      const result = await api(`/api/admin/galleries?${params}`);
      destinations = result.destinations || [];
      total = Number(result.total || 0);
      renderInventory();
      const warning = document.getElementById("gallery-storage-warning");
      if (warning) warning.hidden = result.storageAvailable;
      if (selectedId && !destinations.some(place => place.id === selectedId) && offset === 0) {
        selectedId = "";
        document.getElementById("gallery-editor").replaceChildren(
          make("p", "gallery-editor-placeholder", "The selected destination is outside this filtered result. Clear the search to continue.")
        );
      }
    } catch (error) {
      setMessage(error.message || "Could not load gallery inventory.", true);
    }
  }

  function addCategoryOptions(select, selectedValue = "") {
    for (const [value, label] of categories) {
      const option = new Option(label, value);
      option.selected = value === selectedValue;
      select.add(option);
    }
  }

  function createMetadataForm(photo, index) {
    const details = document.createElement("details");
    details.className = "gallery-photo-edit";
    const summary = make("summary", "", "Edit caption, source, and license details");
    const form = document.createElement("form");
    form.className = "gallery-metadata-form";
    const fields = [
      ["Title", "title", photo.title, true],
      ["Description / caption", "description", photo.description, false],
      ["Photographer", "photographer", photo.photographer, false],
      ["Source name", "sourceName", photo.sourceName, true],
      ["HTTPS source URL", "sourceUrl", photo.sourceUrl, true],
      ["License", "license", photo.license, true],
      ["HTTPS license URL", "licenseUrl", photo.licenseUrl, true]
    ];
    for (const [label, name, value, required] of fields) {
      const wrapper = make("label", "gallery-admin-field");
      wrapper.append(make("span", "", label));
      const input = document.createElement(name === "description" ? "textarea" : "input");
      if (name !== "description") input.type = name.endsWith("Url") ? "url" : "text";
      input.name = name;
      input.value = value || "";
      input.required = required;
      wrapper.append(input);
      form.append(wrapper);
    }
    const category = document.createElement("select");
    category.name = "category";
    addCategoryOptions(category, photo.category);
    const categoryLabel = make("label", "gallery-admin-field");
    categoryLabel.append(make("span", "", "Photo category"), category);
    form.append(categoryLabel);
    const save = make("button", "platform-button secondary", "Save photo details");
    save.type = "submit";
    form.append(save);
    form.addEventListener("submit", async event => {
      event.preventDefault();
      save.disabled = true;
      try {
        const body = Object.fromEntries(new FormData(form).entries());
        body.featured = false;
        await api(`/api/admin/galleries/${encodeURIComponent(selectedId)}/photos/${encodeURIComponent(photo.id)}`, {
          method: "PUT", body: JSON.stringify(body)
        });
        setMessage("Photo details saved.");
        await loadGallery(selectedId);
      } catch (error) {
        setMessage(error.message || "Could not save photo details.", true);
        save.disabled = false;
      }
    });
    details.append(summary, form);
    return details;
  }

  function renderPhotos() {
    const editor = document.getElementById("gallery-editor");
    editor.replaceChildren();
    const heading = make("div", "gallery-editor-heading");
    heading.append(make("div", "", ""));
    const titleBlock = heading.firstChild;
    titleBlock.append(make("p", "platform-eyebrow", "PHOTO MANAGEMENT"));
    titleBlock.append(make("h2", "", gallery.destination.name));
    titleBlock.append(make("p", "gallery-editor-summary", `${gallery.photos.length} saved photos · target 20 verified photos`));
    editor.append(heading);

    const inventoryWarning = make("p", "gallery-storage-warning", "Uploads are unavailable until S3-compatible object storage is configured on the server. Commons photos can still be reviewed.");
    inventoryWarning.id = "gallery-storage-warning";
    inventoryWarning.hidden = gallery.storageAvailable;
    editor.append(inventoryWarning);

    const section = make("section", "gallery-upload-section");
    section.append(make("h3", "", "Upload an original photo"));
    const uploadForm = document.createElement("form");
    uploadForm.className = "gallery-upload-form";
    const uploadFields = [
      ["Image file (JPEG, PNG, WebP; up to 8 MB)", "image", "file", true],
      ["Title", "title", "text", true],
      ["Description / caption", "description", "text", false],
      ["Photographer", "photographer", "text", false],
      ["Source / rights holder", "sourceName", "text", true],
      ["HTTPS source URL", "sourceUrl", "url", true],
      ["License (e.g. CC BY 4.0)", "license", "text", true],
      ["HTTPS license URL", "licenseUrl", "url", true]
    ];
    for (const [label, name, type, required] of uploadFields) {
      const wrapper = make("label", "gallery-admin-field");
      wrapper.append(make("span", "", label));
      const input = document.createElement("input");
      input.type = type;
      input.name = name;
      input.required = required;
      if (name === "image") input.accept = "image/jpeg,image/png,image/webp";
      wrapper.append(input);
      uploadForm.append(wrapper);
    }
    const category = document.createElement("select");
    category.name = "category";
    addCategoryOptions(category);
    const categoryLabel = make("label", "gallery-admin-field");
    categoryLabel.append(make("span", "", "Photo category"), category);
    uploadForm.append(categoryLabel);
    const submit = make("button", "platform-button", "Upload for review");
    submit.type = "submit";
    submit.disabled = !gallery.storageAvailable;
    uploadForm.append(submit);
    uploadForm.addEventListener("submit", async event => {
      event.preventDefault();
      submit.disabled = true;
      try {
        await api(`/api/admin/galleries/${encodeURIComponent(selectedId)}/photos`, {
          method: "POST", body: new FormData(uploadForm)
        });
        setMessage("Upload stored and queued for destination and license review.");
        await loadGallery(selectedId);
      } catch (error) {
        setMessage(error.message || "Could not upload this photo.", true);
        submit.disabled = !gallery.storageAvailable;
      }
    });
    section.append(uploadForm);
    editor.append(section);

    const suggestionSection = make("section", "gallery-suggestions-section");
    const suggestionHeader = make("div", "gallery-section-heading");
    suggestionHeader.append(make("div", "", ""));
    const suggestionTitle = suggestionHeader.firstChild;
    suggestionTitle.append(make("h3", "", "Geotagged Wikimedia Commons photos"));
    suggestionTitle.append(make("p", "gallery-disclosure", "Candidates are within 10 km of the destination and include license/source metadata. Location tags do not prove the image depicts the destination; inspect every image before publishing."));
    const searchButton = make("button", "platform-button secondary", "Find Commons photos");
    searchButton.type = "button";
    searchButton.addEventListener("click", () => loadSuggestions(suggestionSection));
    suggestionHeader.append(searchButton);
    const candidates = make("div", "gallery-candidates");
    candidates.id = "gallery-candidates";
    suggestionSection.append(suggestionHeader, candidates);
    editor.append(suggestionSection);

    const photoSection = make("section", "gallery-saved-section");
    photoSection.append(make("h3", "", "Saved photos"));
    if (!gallery.photos.length) {
      photoSection.append(make("p", "gallery-disclosure", "No photos have been saved for this destination yet."));
    } else {
      const photos = make("div", "gallery-admin-photos");
      gallery.photos.forEach((photo, index) => photos.append(renderPhotoCard(photo, index)));
      photoSection.append(photos);
    }
    editor.append(photoSection);
  }

  function renderPhotoCard(photo, index) {
    const card = make("article", "gallery-admin-photo");
    const thumbnail = document.createElement("img");
    thumbnail.src = photo.thumbnailUrl;
    thumbnail.alt = photo.description || photo.title;
    thumbnail.loading = "lazy";
    thumbnail.addEventListener("error", () => { thumbnail.alt = "Photo unavailable"; }, { once: true });
    const body = make("div", "gallery-admin-photo-body");
    const heading = make("div", "gallery-photo-title-row");
    heading.append(make("h4", "", photo.title));
    heading.append(make("span", `gallery-state gallery-state-${photo.status}`, photo.status));
    if (photo.featured) heading.append(make("span", "gallery-featured", "Featured"));
    body.append(heading);
    body.append(make("p", "gallery-photo-attribution", `${photo.photographer ? `${photo.photographer} · ` : ""}${photo.sourceName} · ${photo.license}`));
    if (photo.uploadedAt) {
      const uploadedAt = new Date(photo.uploadedAt);
      if (!Number.isNaN(uploadedAt.getTime())) body.append(make("p", "gallery-photo-attribution", `Added ${uploadedAt.toLocaleString()}`));
    }
    const source = make("a", "gallery-photo-source", "Open photo source");
    source.href = photo.sourceUrl;
    source.target = "_blank";
    source.rel = "noreferrer";
    body.append(source, createMetadataForm(photo, index));
    const replaceForm = document.createElement("form");
    replaceForm.className = "gallery-replace-form";
    const replacement = document.createElement("input");
    replacement.type = "file";
    replacement.name = "image";
    replacement.accept = "image/jpeg,image/png,image/webp";
    replacement.required = true;
    replacement.setAttribute("aria-label", `Choose replacement image for ${photo.title}`);
    const replaceButton = make("button", "platform-button secondary", "Replace image");
    replaceButton.type = "submit";
    replaceButton.disabled = !gallery.storageAvailable;
    replaceForm.append(replacement, replaceButton);
    replaceForm.addEventListener("submit", async event => {
      event.preventDefault();
      replaceButton.disabled = true;
      try {
        await api(`/api/admin/galleries/${encodeURIComponent(selectedId)}/photos/${encodeURIComponent(photo.id)}/image`, {
          method: "PUT", body: new FormData(replaceForm)
        });
        setMessage("Replacement stored and queued for destination and license review.");
        await loadGallery(selectedId);
      } catch (error) {
        setMessage(error.message || "Could not replace the image.", true);
        replaceButton.disabled = !gallery.storageAvailable;
      }
    });
    body.append(replaceForm);

    const controls = make("div", "gallery-photo-controls");
    const up = make("button", "platform-button secondary", "Move up");
    up.type = "button";
    up.disabled = index === 0;
    up.addEventListener("click", () => movePhoto(index, -1));
    const down = make("button", "platform-button secondary", "Move down");
    down.type = "button";
    down.disabled = index === gallery.photos.length - 1;
    down.addEventListener("click", () => movePhoto(index, 1));
    controls.append(up, down);

    if (photo.status !== "verified") {
      const verify = make("button", "platform-button", "Verify & publish");
      verify.type = "button";
      verify.addEventListener("click", async () => {
        verify.disabled = true;
        try {
          await api(`/api/admin/galleries/${encodeURIComponent(selectedId)}/photos/${encodeURIComponent(photo.id)}/verify`, { method: "POST", body: "{}" });
          setMessage("Image URL checked. Photo is now publicly available.");
          await loadGallery(selectedId);
        } catch (error) {
          setMessage(error.message || "Could not verify this image.", true);
          verify.disabled = false;
        }
      });
      controls.append(verify);
    }
    if (photo.status === "verified" && !photo.featured) {
      const feature = make("button", "platform-button secondary", "Set as featured");
      feature.type = "button";
      feature.addEventListener("click", () => saveFeatured(photo));
      controls.append(feature);
    }
    const remove = make("button", "platform-button danger", "Delete");
    remove.type = "button";
    remove.addEventListener("click", async () => {
      if (!window.confirm(`Delete "${photo.title}" from ${gallery.destination.name}?`)) return;
      remove.disabled = true;
      try {
        await api(`/api/admin/galleries/${encodeURIComponent(selectedId)}/photos/${encodeURIComponent(photo.id)}`, { method: "DELETE" });
        setMessage("Photo deleted.");
        await loadGallery(selectedId);
      } catch (error) {
        setMessage(error.message || "Could not delete this photo.", true);
        remove.disabled = false;
      }
    });
    controls.append(remove);
    body.append(controls);
    card.append(thumbnail, body);
    return card;
  }

  function createMetadataBody(photo, featured) {
    return JSON.stringify({
      title: photo.title, description: photo.description, photographer: photo.photographer,
      sourceName: photo.sourceName, sourceUrl: photo.sourceUrl, license: photo.license,
      licenseUrl: photo.licenseUrl, category: photo.category, featured
    });
  }

  async function saveFeatured(photo) {
    try {
      await api(`/api/admin/galleries/${encodeURIComponent(selectedId)}/photos/${encodeURIComponent(photo.id)}`, {
        method: "PUT", body: createMetadataBody(photo, true)
      });
      setMessage("Featured photo updated.");
      await loadGallery(selectedId);
    } catch (error) {
      setMessage(error.message || "Could not update the featured photo.", true);
    }
  }

  async function movePhoto(index, delta) {
    const ids = gallery.photos.map(photo => photo.id);
    [ids[index], ids[index + delta]] = [ids[index + delta], ids[index]];
    try {
      await api(`/api/admin/galleries/${encodeURIComponent(selectedId)}/reorder`, {
        method: "PUT", body: JSON.stringify({ photoIds: ids })
      });
      await loadGallery(selectedId);
    } catch (error) {
      setMessage(error.message || "Could not reorder photos.", true);
    }
  }

  async function loadSuggestions(section) {
    const candidates = document.getElementById("gallery-candidates");
    candidates.replaceChildren(make("p", "gallery-disclosure", "Searching Wikimedia Commons…"));
    try {
      const result = await api(`/api/admin/galleries/${encodeURIComponent(selectedId)}/suggestions`);
      candidates.replaceChildren();
      if (!result.candidates?.length) {
        candidates.append(make("p", "gallery-disclosure", "No geotagged images with usable license details were found within 10 km."));
        return;
      }
      result.candidates.forEach(candidate => {
        const card = make("article", "gallery-candidate");
        const image = document.createElement("img");
        image.src = candidate.thumbnailUrl;
        image.alt = candidate.description || candidate.title;
        image.loading = "lazy";
        const details = make("div", "gallery-candidate-details");
        details.append(make("strong", "", candidate.title));
        details.append(make("p", "", `${candidate.photographer || "Photographer not listed"} · ${candidate.license} · ${candidate.distanceMeters} m from destination`));
        const link = make("a", "", "View Commons source");
        link.href = candidate.sourceUrl;
        link.target = "_blank";
        link.rel = "noreferrer";
        details.append(link);
        const add = make("button", "platform-button secondary", candidate.alreadyAdded ? "Already added" : "Add for review");
        add.type = "button";
        add.disabled = candidate.alreadyAdded;
        add.addEventListener("click", async () => {
          add.disabled = true;
          try {
            await api(`/api/admin/galleries/${encodeURIComponent(selectedId)}/suggestions/${candidate.pageId}`, { method: "POST", body: "{}" });
            setMessage("Commons photo saved as pending review.");
            await loadGallery(selectedId);
          } catch (error) {
            setMessage(error.message || "Could not add this photo.", true);
            add.disabled = candidate.alreadyAdded;
          }
        });
        details.append(add);
        card.append(image, details);
        candidates.append(card);
      });
    } catch (error) {
      candidates.replaceChildren(make("p", "platform-error", error.message || "Could not find Commons photos."));
    }
  }

  async function loadGallery(locationId) {
    const sequence = ++requestSequence;
    try {
      const result = await api(`/api/admin/galleries/${encodeURIComponent(locationId)}`);
      if (sequence !== requestSequence || locationId !== selectedId) return;
      gallery = result;
      renderPhotos();
      if (destinations.length) renderInventory();
    } catch (error) {
      if (sequence === requestSequence) setMessage(error.message || "Could not load this gallery.", true);
    }
  }

  async function selectDestination(locationId) {
    selectedId = locationId;
    await loadGallery(locationId);
  }

  async function initialize() {
    createPage();
    await loadInventory();
    const initialId = new URLSearchParams(window.location.search).get("destination");
    if (initialId && destinations.some(place => place.id === initialId)) await selectDestination(initialId);
  }

  initialize();
})();
