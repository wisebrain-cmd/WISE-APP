(() => {
  "use strict";

  const grid = document.getElementById("destination-gallery-grid");
  if (!grid) return;
  const summary = document.getElementById("gallery-summary");
  const empty = document.getElementById("gallery-empty");
  const viewAll = document.getElementById("gallery-view-all");
  const lightbox = document.getElementById("destination-lightbox");
  const panel = lightbox.querySelector(".lightbox-panel");
  const stage = document.getElementById("destination-lightbox-stage");
  const image = document.getElementById("destination-lightbox-image");
  const title = document.getElementById("destination-lightbox-title");
  const counter = document.getElementById("destination-lightbox-counter");
  const credit = document.getElementById("destination-lightbox-credit");
  const source = document.getElementById("destination-lightbox-source");
  const zoom = document.getElementById("destination-lightbox-zoom");
  let photos = [];
  let failedPhotoIndexes = new Set();
  let activeIndex = 0;
  let lastFocus = null;
  let touchStartX = 0;

  function make(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function createLink(href, text) {
    const link = document.createElement("a");
    link.href = href;
    link.target = "_blank";
    link.rel = "noreferrer";
    link.textContent = text;
    return link;
  }

  function render(photosData, counts) {
    photos = photosData;
    failedPhotoIndexes = new Set();
    grid.replaceChildren();
    const displayedPhotoIndexes = photos.map((photo, index) => index);
    photos.forEach((photo, index) => {
      const button = make("button", "destination-gallery-photo");
      button.type = "button";
      button.setAttribute("aria-label", `View photo ${index + 1} of ${photos.length}: ${photo.title}`);
      const thumbnail = document.createElement("img");
      thumbnail.src = photo.thumbnailUrl || photo.imageUrl;
      thumbnail.alt = photo.description || photo.title;
      if (Number.isFinite(photo.width) && photo.width > 0) thumbnail.width = Math.min(1200, photo.width);
      if (Number.isFinite(photo.height) && photo.height > 0) thumbnail.height = Math.min(900, photo.height);
      thumbnail.loading = index < 2 ? "eager" : "lazy";
      thumbnail.decoding = "async";
      const attemptedSources = new Set([thumbnail.src]);
      thumbnail.addEventListener("error", () => {
        for (let offset = 1; offset < photos.length; offset += 1) {
          const replacementIndex = (displayedPhotoIndexes[index] + offset) % photos.length;
          const replacement = photos[replacementIndex];
          const replacementSource = replacement.thumbnailUrl || replacement.imageUrl;
          if (!replacementSource || attemptedSources.has(replacementSource)) continue;
          attemptedSources.add(replacementSource);
          displayedPhotoIndexes[index] = replacementIndex;
          thumbnail.src = replacementSource;
          thumbnail.alt = replacement.description || replacement.title;
          button.setAttribute("aria-label", `View photo ${replacementIndex + 1} of ${photos.length}: ${replacement.title}`);
          return;
        }
        thumbnail.remove();
        button.disabled = true;
        button.append(make("span", "", "Photo temporarily unavailable"));
        summary.textContent = "Some verified images are temporarily unavailable. The gallery status may need an administrator recheck.";
      });
      button.append(thumbnail);
      if (index === 0) button.append(make("span", "", photo.featured ? "Featured photo" : "Open photo"));
      button.addEventListener("click", () => open(displayedPhotoIndexes[index], button));
      grid.append(button);
    });
    const verified = Number(counts.verified || 0);
    const status = counts.status === "complete" ? "Gallery complete"
      : counts.status === "over target" ? "More photos than the 20-photo target"
        : "Gallery in progress";
    summary.textContent = `${verified} of ${counts.target} verified photos · ${counts.missing} remaining · ${status}`;
    empty.hidden = photos.length > 0;
    viewAll.hidden = photos.length === 0;
    viewAll.textContent = `View all ${verified} photos`;
    viewAll.disabled = !verified;
  }

  function showPhoto(index) {
    if (!photos.length) return;
    activeIndex = (index + photos.length) % photos.length;
    const photo = photos[activeIndex];
    stage.classList.remove("is-zoomed");
    zoom.setAttribute("aria-pressed", "false");
    zoom.textContent = "Zoom";
    image.classList.add("is-loading");
    image.src = photo.imageUrl;
    image.alt = photo.description || photo.title;
    title.textContent = photo.title;
    counter.textContent = `${activeIndex + 1} of ${photos.length}${photo.category ? ` · ${photo.category}` : ""}`;
    credit.replaceChildren();
    if (photo.photographer) credit.append(document.createTextNode(`Photo by ${photo.photographer}. `));
    credit.append(document.createTextNode(`Source: ${photo.sourceName}. License: ${photo.license}. `));
    if (photo.licenseUrl) credit.append(createLink(photo.licenseUrl, "License details"));
    source.href = photo.sourceUrl;
    document.getElementById("destination-lightbox-prev").disabled = photos.length < 2;
    document.getElementById("destination-lightbox-next").disabled = photos.length < 2;
  }

  image.addEventListener("load", () => image.classList.remove("is-loading"));
  image.addEventListener("error", () => {
    image.classList.remove("is-loading");
    failedPhotoIndexes.add(activeIndex);
    const nextIndex = photos.findIndex((photo, index) => {
      const distance = (index - activeIndex + photos.length) % photos.length;
      return distance > 0 && !failedPhotoIndexes.has(index);
    });
    if (nextIndex >= 0) {
      showPhoto(nextIndex);
      return;
    }
    image.alt = "This photograph is temporarily unavailable.";
    counter.textContent = `${activeIndex + 1} of ${photos.length} · This image could not be loaded.`;
  });

  function open(index, trigger) {
    lastFocus = trigger;
    showPhoto(index);
    lightbox.hidden = false;
    document.body.classList.add("dialog-open");
    document.getElementById("destination-lightbox-close").focus();
  }

  function close() {
    lightbox.hidden = true;
    document.body.classList.remove("dialog-open");
    image.removeAttribute("src");
    lastFocus?.focus();
  }

  function trapFocus(event) {
    const focusable = [...panel.querySelectorAll("button:not([disabled]), a[href]")];
    if (!focusable.length) return;
    if (event.shiftKey && document.activeElement === focusable[0]) {
      event.preventDefault();
      focusable.at(-1).focus();
    } else if (!event.shiftKey && document.activeElement === focusable.at(-1)) {
      event.preventDefault();
      focusable[0].focus();
    }
  }

  async function load(locationId) {
    summary.textContent = "Loading verified photographs…";
    try {
      const result = await window.WseGalleryPreview.load(locationId, { limit: 20 });
      const uniquePhotos = new Map();
      for (const photo of [...(result.photos || []), ...(result.displayPhotos || [])]) {
        const source = photo.imageUrl || photo.thumbnailUrl;
        if (source && !uniquePhotos.has(source)) uniquePhotos.set(source, photo);
      }
      const photos = [...uniquePhotos.values()];
      const verified = photos.length;
      render(photos, {
        target: 20,
        verified,
        missing: Math.max(0, 20 - verified),
        status: verified >= 20 ? verified > 20 ? "over target" : "complete" : "incomplete"
      });
    } catch (error) {
      summary.textContent = error.message || "Destination photos are temporarily unavailable.";
      empty.hidden = true;
    }
  }

  document.getElementById("destination-lightbox-prev").addEventListener("click", () => showPhoto(activeIndex - 1));
  document.getElementById("destination-lightbox-next").addEventListener("click", () => showPhoto(activeIndex + 1));
  document.getElementById("destination-lightbox-close").addEventListener("click", close);
  lightbox.querySelector("[data-close-destination-lightbox]").addEventListener("click", close);
  zoom.addEventListener("click", () => {
    const zoomed = stage.classList.toggle("is-zoomed");
    zoom.setAttribute("aria-pressed", String(zoomed));
    zoom.textContent = zoomed ? "Fit to screen" : "Zoom";
  });
  image.addEventListener("click", () => {
    const zoomed = stage.classList.toggle("is-zoomed");
    zoom.setAttribute("aria-pressed", String(zoomed));
    zoom.textContent = zoomed ? "Fit to screen" : "Zoom";
  });
  stage.addEventListener("touchstart", event => {
    touchStartX = event.changedTouches[0]?.screenX || 0;
  }, { passive: true });
  stage.addEventListener("touchend", event => {
    const delta = (event.changedTouches[0]?.screenX || 0) - touchStartX;
    if (Math.abs(delta) > 55) showPhoto(activeIndex + (delta < 0 ? 1 : -1));
  }, { passive: true });
  lightbox.addEventListener("keydown", event => {
    if (event.key === "Escape") { event.preventDefault(); close(); }
    else if (event.key === "ArrowLeft") { event.preventDefault(); showPhoto(activeIndex - 1); }
    else if (event.key === "ArrowRight") { event.preventDefault(); showPhoto(activeIndex + 1); }
    else if (event.key === "Tab") trapFocus(event);
  });
  viewAll.addEventListener("click", () => {
    const featuredIndex = Math.max(0, photos.findIndex(photo => photo.featured));
    open(featuredIndex, viewAll);
  });
  window.WseDestinationGallery = { load };
})();
