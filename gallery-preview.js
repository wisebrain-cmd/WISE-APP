(() => {
  "use strict";

  const cache = new Map();

  async function load(destinationId) {
    if (!cache.has(destinationId)) {
      const request = fetch(`/api/locations/${encodeURIComponent(destinationId)}/gallery`)
        .then(async response => {
          if (!response.ok) throw new Error("Gallery preview unavailable.");
          return response.json();
        })
        .catch(error => {
          cache.delete(destinationId);
          throw error;
        });
      cache.set(destinationId, request);
    }
    return cache.get(destinationId);
  }

  async function apply(destination, image, badge, fallbackElement) {
    const fallback = fallbackElement || image.parentElement?.querySelector(".destination-image-fallback");
    try {
      const gallery = await load(destination.id);
      const verified = Number(gallery.summary?.verified || 0);
      badge.textContent = `${verified} verified photo${verified === 1 ? "" : "s"}`;
      badge.setAttribute("aria-label", `${verified} verified destination photos`);
      const featured = gallery.photos?.find(photo => photo.featured) || gallery.photos?.[0];
      if (featured) {
        image.src = featured.thumbnailUrl;
        image.alt = featured.description || featured.title;
        image.hidden = false;
        if (fallback) fallback.hidden = true;
      } else {
        image.hidden = true;
        if (fallback) {
          fallback.textContent = "No verified destination photo yet";
          fallback.hidden = false;
        }
      }
    } catch {
      badge.textContent = "Photo status unavailable";
      badge.setAttribute("aria-label", "Open destination photo gallery");
      image.hidden = true;
      if (fallback) {
        fallback.textContent = "Verified photo status unavailable";
        fallback.hidden = false;
      }
    }
  }

  window.WseGalleryPreview = { apply, load };
})();
