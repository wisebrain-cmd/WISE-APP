(() => {
  "use strict";

  const cache = new Map();

  async function load(destinationId, options = {}) {
    const photoLimit = options.limit === 20 ? 20 : 5;
    const cacheKey = `${destinationId}:${photoLimit}`;
    if (!cache.has(cacheKey)) {
      const request = (async () => {
        let gallery;
        let galleryError;
        try {
          const response = await fetch(`/api/locations/${encodeURIComponent(destinationId)}/gallery`);
          if (!response.ok) throw new Error("Gallery preview unavailable.");
          gallery = await response.json();
        } catch (error) {
          galleryError = error;
          gallery = { photos: [], summary: { verified: 0 } };
        }
        try {
          const response = await fetch(`/api/locations/${encodeURIComponent(destinationId)}/display-photos?limit=${photoLimit}`);
          if (!response.ok) {
            const result = await response.json().catch(() => ({}));
            throw new Error(result.error || "Destination photo lookup failed.");
          }
          const display = await response.json();
          return {
            ...gallery,
            galleryError: galleryError?.message || "",
            displayPhotos: Array.isArray(display.photos) ? display.photos : [],
            displaySource: display.source || ""
          };
        } catch (error) {
          if (gallery.photos?.length) {
            return {
              ...gallery,
              galleryError: galleryError?.message || "",
              displayError: error.message,
              displayPhotos: []
            };
          }
          throw new Error(error.message || galleryError?.message || "Destination photo lookup failed.");
        }
      })().catch(error => {
        cache.delete(cacheKey);
        throw error;
      });
      cache.set(cacheKey, request);
    }
    return cache.get(cacheKey);
  }

  function showPhoto(image, fallback, photo, placeName, onShow) {
    const source = photo.thumbnailUrl || photo.imageUrl || photo.url;
    if (!source) return false;
    image.alt = photo.description || photo.title || `Photograph of ${placeName}`;
    image.hidden = false;
    if (fallback) fallback.hidden = true;
    image.src = source;
    onShow?.(photo);
    return true;
  }

  function applyPhotoFallback(image, fallback, photos, placeName, onShow, onExhausted) {
    const currentSources = new Set([image.src, image.currentSrc, image.getAttribute("src")].filter(Boolean));
    const seenSources = new Set(currentSources);
    const usablePhotos = photos.filter(photo => {
      const source = photo.thumbnailUrl || photo.imageUrl || photo.url;
      if (!source || seenSources.has(source)) return false;
      seenSources.add(source);
      return true;
    });
    let activeIndex = image.hidden ? 0 : -1;
    image.onerror = () => {
      activeIndex += 1;
      if (activeIndex < usablePhotos.length
        && showPhoto(image, fallback, usablePhotos[activeIndex], placeName, onShow)) return;
      image.hidden = true;
      if (fallback) {
        fallback.hidden = false;
        fallback.textContent = "Photograph temporarily unavailable";
      }
      onExhausted?.();
    };
    if (image.hidden && usablePhotos.length) showPhoto(image, fallback, usablePhotos[0], placeName, onShow);
  }

  async function apply(destination, image, badge, fallbackElement) {
    const fallback = fallbackElement || image.parentElement?.querySelector(".destination-image-fallback");
    try {
      const gallery = await load(destination.id);
      const verified = Number(gallery.summary?.verified || 0);
      const galleryPhotos = gallery.photos || [];
      const photos = [...galleryPhotos, ...(gallery.displayPhotos || [])];
      const photoLabel = galleryPhotos.length
        ? `${verified} verified gallery photo${verified === 1 ? "" : "s"}`
        : photos.length ? `Location photo · ${gallery.displaySource}` : "Photo not found";
      badge.textContent = gallery.galleryError && !galleryPhotos.length ? "Gallery unavailable" : photoLabel;
      badge.hidden = false;
      badge.setAttribute("aria-label", photos.length ? `${photoLabel} for ${destination.name}` : `No photo found for ${destination.name}`);
      if (fallback) applyPhotoFallback(image, fallback, photos, destination.name);
    } catch {
      badge.textContent = "Photo lookup unavailable";
      badge.setAttribute("aria-label", `Photo lookup unavailable for ${destination.name}`);
      if (fallback && image.hidden) {
        fallback.textContent = "Photo lookup unavailable";
        fallback.hidden = false;
      }
    }
  }

  window.WseGalleryPreview = { apply, load, applyPhotoFallback };
})();
