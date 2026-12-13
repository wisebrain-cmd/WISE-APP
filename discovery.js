(() => {
  "use strict";

  const PLACE_ID = /^(?:geonames-\d+|osm-(?:node|way|relation)-\d+|wse-[0-9a-f-]{36})$/;
  const SAVED_KEY = "wise.savedLocations.v1";
  const RECENT_KEY = "wise.recentSearches.v1";
  const destinations = window.WSE_DESTINATIONS || [];
  const state = { user: null, settings: null, saved: [], recent: [], catalog: null, csrf: "" };
  let readyResolve;
  const ready = new Promise(resolve => { readyResolve = resolve; });

  function safeRead(key, fallback) {
    try { return JSON.parse(localStorage.getItem(key) || "null") ?? fallback; }
    catch { return fallback; }
  }

  function safeWrite(key, value) {
    try { localStorage.setItem(key, JSON.stringify(value)); return true; }
    catch { return false; }
  }

  function parseSaved(value) {
    return String(value || "").split(/\r?\n/).map(line => line.trim()).filter(Boolean).map(line => {
      const tab = line.indexOf("\t");
      const id = tab < 0 ? "" : line.slice(0, tab).trim();
      const name = (tab < 0 ? line : line.slice(tab + 1)).trim();
      return { id: PLACE_ID.test(id) ? id : "", name: name || id };
    });
  }

  function serializeSaved(entries) {
    return entries.map(entry => {
      const name = String(entry.name || "").replace(/[\r\n\t]/g, " ").trim();
      return PLACE_ID.test(entry.id) ? `${entry.id}\t${name}` : name;
    }).filter(Boolean).join("\n");
  }

  function mergeSaved(...groups) {
    const output = [];
    const seen = new Set();
    for (const entry of groups.flat()) {
      const key = entry.id || `name:${entry.name.toLocaleLowerCase()}`;
      if (!key || seen.has(key)) continue;
      seen.add(key);
      output.push(entry);
    }
    return output;
  }

  function destinationById(id) {
    return destinations.find(place => place.id === id) || null;
  }

  function countryName(code) {
    if (!code) return "";
    try { return new Intl.DisplayNames(["en"], { type: "region" }).of(code) || code; }
    catch { return code; }
  }

  function make(tag, className, value) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (value !== undefined) node.textContent = value;
    return node;
  }

  function toast(message) {
    let node = document.querySelector(".discovery-toast");
    if (!node) {
      node = make("div", "discovery-toast");
      node.setAttribute("role", "status");
      node.setAttribute("aria-live", "polite");
      document.body.append(node);
    }
    node.textContent = message;
    node.hidden = false;
    window.clearTimeout(toast.timer);
    toast.timer = window.setTimeout(() => { node.hidden = true; }, 3200);
  }

  async function getCsrf() {
    if (state.csrf) return state.csrf;
    const response = await fetch("/api/csrf", { credentials: "same-origin", cache: "no-store" });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok || !payload.csrfToken) throw new Error(payload.error || "Could not start a secure request.");
    state.csrf = payload.csrfToken;
    return state.csrf;
  }

  function renderAccount() {
    const host = document.getElementById("account-actions");
    if (!host) return;
    host.replaceChildren();
    if (!state.user) {
      const signIn = make("a", "login-action", "Sign in");
      signIn.href = "/login.html";
      const create = make("a", "nav-cta", "Join");
      create.href = "/login.html?mode=register";
      host.append(signIn, create);
    } else {
      host.append(make("span", "account-welcome", `Hi, ${state.user.name}`));
      const profile = make("a", "profile-action");
      profile.href = "/dashboard";
      profile.setAttribute("aria-label", `Profile: ${state.user.name}`);
      const avatar = make("span", "profile-avatar-mini", String(state.user.name || "W").trim().slice(0, 1).toUpperCase());
      if (state.user.profileImage) {
        const image = document.createElement("img"); image.src = state.user.profileImage; image.alt = ""; avatar.replaceChildren(image);
      }
      const label = make("span", "profile-label", "Profile");
      profile.append(avatar, label);
      host.append(profile);
      if (state.user.role === "admin") {
        const admin = make("a", "profile-action", "Admin"); admin.href = "/admin"; host.append(admin);
      }
      const notification = make("span"); notification.id = "notification-control"; host.append(notification);
      const logout = make("button", "logout-button", "Log out");
      logout.type = "button";
      logout.addEventListener("click", async () => {
        logout.disabled = true;
        try {
          const token = await getCsrf();
          const response = await fetch("/api/logout", {
            method: "POST", credentials: "same-origin", cache: "no-store",
            headers: { "Content-Type": "application/json", "X-CSRF-Token": token }, body: "{}"
          });
          const payload = await response.json().catch(() => ({}));
          if (!response.ok) throw new Error(payload.error || "Could not sign out.");
          window.WsePreferences?.clearAppSettings();
          window.location.reload();
        } catch (error) {
          toast(error.message || "Could not sign out.");
          logout.disabled = false;
        }
      });
      host.append(logout);
    }
    document.dispatchEvent(new Event("wse:account-ready"));
  }

  async function saveAccountFavorites(entries) {
    const token = await getCsrf();
    const response = await fetch("/api/me/settings", {
      method: "PATCH", credentials: "same-origin", cache: "no-store",
      headers: { "Content-Type": "application/json", "X-CSRF-Token": token },
      body: JSON.stringify({ settings: { savedPlaces: { favorites: serializeSaved(entries) } } })
    });
    const payload = await response.json().catch(() => ({}));
    if (response.status === 403) state.csrf = "";
    if (!response.ok) throw new Error(payload.error || "Could not save this place.");
    state.settings = payload.settings || state.settings;
  }

  function updateSaveButtons() {
    for (const button of document.querySelectorAll("[data-save-place]")) {
      const id = button.dataset.savePlace || button.dataset.placeId || "";
      const saved = Boolean(id && state.saved.some(entry => entry.id === id));
      button.classList.toggle("is-saved", saved);
      button.setAttribute("aria-pressed", String(saved));
      button.textContent = saved ? "Saved" : (button.dataset.saveLabel || "Save place");
      button.setAttribute("aria-label", saved ? `Remove ${button.dataset.placeName || "place"} from saved places` : `Save ${button.dataset.placeName || "place"}`);
    }
  }

  async function toggleSaved(id, name, button) {
    if (!PLACE_ID.test(id)) return;
    const existing = state.saved.find(entry => entry.id === id);
    const next = existing ? state.saved.filter(entry => entry.id !== id) : [...state.saved, { id, name }];
    if (button) button.disabled = true;
    try {
      if (state.user) await saveAccountFavorites(next);
      else if (!safeWrite(SAVED_KEY, next)) throw new Error("Browser storage is unavailable. Sign in to save this place.");
      state.saved = next;
      updateSaveButtons();
      window.dispatchEvent(new CustomEvent("wse:saved-updated", { detail: { saved: next } }));
      toast(existing ? "Removed from saved places." : "Added to saved places.");
    } catch (error) {
      toast(error.message || "Could not update saved places.");
    } finally {
      if (button) button.disabled = false;
    }
  }

  async function removeLegacySaved(name, button) {
    const next = state.saved.filter(entry => entry.id || entry.name !== name);
    if (next.length === state.saved.length) return;
    if (button) button.disabled = true;
    try {
      if (state.user) await saveAccountFavorites(next);
      else if (!safeWrite(SAVED_KEY, next)) throw new Error("Browser storage is unavailable.");
      state.saved = next;
      updateSaveButtons();
      window.dispatchEvent(new CustomEvent("wse:saved-updated", { detail: { saved: next } }));
      toast("Removed from saved places.");
    } catch (error) {
      toast(error.message || "Could not update saved places.");
    } finally {
      if (button) button.disabled = false;
    }
  }

  function sharePlace(id, name) {
    const url = new URL(`/places/${encodeURIComponent(id)}`, window.location.origin).href;
    const payload = { title: `${name} | WSE Adventures`, text: `Explore ${name} with WSE Adventures.`, url };
    if (navigator.share) {
      navigator.share(payload).catch(error => { if (error.name !== "AbortError") copyLink(url); });
      return;
    }
    copyLink(url);
  }

  async function copyLink(url) {
    try {
      await navigator.clipboard.writeText(url);
      toast("Destination link copied.");
      return;
    } catch { /* Use the selection fallback when clipboard permission is unavailable. */ }
    const input = document.createElement("textarea");
    input.value = url; input.setAttribute("readonly", "");
    input.style.position = "fixed"; input.style.opacity = "0";
    document.body.append(input); input.select();
    const copied = document.execCommand("copy"); input.remove();
    toast(copied ? "Destination link copied." : "Copy this link: " + url);
  }

  function bindSharedActions() {
    document.addEventListener("click", event => {
      const saveButton = event.target.closest("[data-save-place]");
      if (saveButton) {
        event.preventDefault();
        toggleSaved(saveButton.dataset.savePlace || saveButton.dataset.placeId, saveButton.dataset.placeName || "this place", saveButton);
        return;
      }
      const shareButton = event.target.closest("[data-share-place]");
      if (shareButton) {
        event.preventDefault();
        sharePlace(shareButton.dataset.sharePlace || shareButton.dataset.placeId, shareButton.dataset.placeName || "A destination");
        return;
      }
      const mapLink = event.target.closest("[data-map-link]");
      if (mapLink) {
        const target = new URL(mapLink.href, window.location.href);
        const dialogButton = document.getElementById("open-map-dialog");
        if (window.location.pathname === "/" && target.pathname === "/" && target.searchParams.get("map") === "1" && dialogButton) {
          event.preventDefault();
          dialogButton.click();
          return;
        }
        const destination = target.searchParams.get("destination") || target.searchParams.get("place");
        event.preventDefault();
        window.location.assign(destination ? `/map?destination=${encodeURIComponent(destination)}` : "/map");
      }
    });

    const nav = document.getElementById("site-nav");
    const menuButton = document.getElementById("mobile-menu-toggle");
    menuButton?.addEventListener("click", () => {
      const open = nav.dataset.menuOpen !== "true";
      nav.dataset.menuOpen = String(open);
      menuButton.setAttribute("aria-expanded", String(open));
      menuButton.textContent = open ? "Close" : "Explore";
    });
    document.addEventListener("click", event => {
      if (nav?.dataset.menuOpen === "true" && !nav.contains(event.target)) {
        nav.dataset.menuOpen = "false";
        menuButton?.setAttribute("aria-expanded", "false");
        if (menuButton) menuButton.textContent = "Explore";
      }
    });

    const currentPath = window.location.pathname;
    for (const link of document.querySelectorAll(".primary-nav a, .mobile-bottom-nav a")) {
      const targetPath = new URL(link.href, window.location.origin).pathname;
      if (targetPath === currentPath || (currentPath.startsWith("/places/") && targetPath === "/places")) link.setAttribute("aria-current", "page");
    }
  }

  async function loadCatalog() {
    if (state.catalog) return state.catalog;
    if (!state.catalogPromise) {
      state.catalogPromise = fetch("/locations.json", { credentials: "same-origin" }).then(async response => {
        if (!response.ok) throw new Error("The location catalog is temporarily unavailable.");
        const catalog = await response.json();
        if (!Array.isArray(catalog)) throw new Error("The location catalog could not be read.");
        state.catalog = catalog;
        return catalog;
      }).catch(error => { state.catalogPromise = null; throw error; });
    }
    return state.catalogPromise;
  }

  function renderSearchRows(container, entries, label) {
    if (!entries.length) return false;
    container.append(make("div", "suggestion-heading", label));
    const list = make("div", "suggestion-list");
    for (const place of entries) {
      const link = make("a");
      link.href = place.id ? `/places/${encodeURIComponent(place.id)}` : `/places?q=${encodeURIComponent(place.name)}`;
      link.setAttribute("role", "option");
      const icon = make("span", "suggestion-icon", place.id ? "⌖" : "↺");
      const copy = make("span", "suggestion-copy");
      copy.append(make("strong", "", place.name), make("small", "", place.country || (place.category ? `${place.category} · ${place.region || ""}` : "Recent search")));
      link.append(icon, copy); list.append(link);
    }
    container.append(list);
    return true;
  }

  function localRecent() {
    const values = safeRead(RECENT_KEY, []);
    return Array.isArray(values) ? values.filter(item => typeof item === "string").slice(0, 6).map(name => ({ name })) : [];
  }

  async function getRecentSearches() {
    if (!state.user) return localRecent();
    if (state.settings?.privacy?.searchHistory === false || state.settings?.discovery?.searchHistory === false) return [];
    try {
      const response = await fetch("/api/me/search-history", { credentials: "same-origin", cache: "no-store" });
      if (!response.ok) return localRecent();
      const result = await response.json();
      return (result.history || []).map(item => ({ name: item.query })).slice(0, 5);
    } catch { return localRecent(); }
  }

  async function renderSuggestions() {
    const input = document.getElementById("site-search");
    const panel = document.getElementById("search-suggestions");
    if (!input || !panel) return;
    const query = input.value.trim().toLocaleLowerCase();
    panel.replaceChildren();
    const matches = [];
    if (query.length >= 2) {
      try {
        const catalog = await loadCatalog();
        for (const place of catalog) {
          const label = `${place.name} ${countryName(place.countryCode)} ${place.countryCode || ""}`.toLocaleLowerCase();
          if (label.includes(query)) {
            matches.push({ id: place.id, name: place.name, country: countryName(place.countryCode), category: place.category });
            if (matches.length >= 5) break;
          }
        }
      } catch (error) {
        panel.append(make("p", "suggestion-note", error.message || "Place suggestions are unavailable. You can still search the directory."));
      }
      renderSearchRows(panel, matches, matches.length ? "Matching places" : "No matching cities yet");
      if (query) {
        const all = make("a"); all.href = `/places?q=${encodeURIComponent(input.value.trim())}`; all.setAttribute("role", "option");
        const icon = make("span", "suggestion-icon", "⌕");
        const copy = make("span", "suggestion-copy"); copy.append(make("strong", "", `Search all places for “${input.value.trim()}”`), make("small", "", "Open full destination results"));
        all.append(icon, copy);
        const list = panel.querySelector(".suggestion-list");
        if (list) list.append(all);
        else { const wrapper = make("div", "suggestion-list"); wrapper.append(all); panel.append(wrapper); }
      }
    } else {
      const recents = await getRecentSearches();
      const popular = destinations.slice(0, 4).map(place => ({ id: place.id, name: place.name, country: place.country, category: place.category }));
      renderSearchRows(panel, recents, "Recent searches");
      renderSearchRows(panel, popular, "Popular places");
    }
    panel.hidden = panel.childElementCount === 0;
    input.setAttribute("aria-expanded", String(!panel.hidden));
  }

  async function rememberSearch(query) {
    if (!state.user) {
      const recent = [query, ...localRecent().map(item => item.name).filter(item => item.toLocaleLowerCase() !== query.toLocaleLowerCase())].slice(0, 6);
      safeWrite(RECENT_KEY, recent);
      return;
    }
    if (state.settings?.privacy?.searchHistory === false || state.settings?.discovery?.searchHistory === false) return;
    try {
      const token = await getCsrf();
      await fetch("/api/me/search-history", {
        method: "POST", credentials: "same-origin", cache: "no-store",
        headers: { "Content-Type": "application/json", "X-CSRF-Token": token },
        body: JSON.stringify({ query })
      });
    } catch { /* Search results remain available if history cannot be saved. */ }
  }

  function bindSearch() {
    const form = document.getElementById("site-search-form");
    const input = document.getElementById("site-search");
    const panel = document.getElementById("search-suggestions");
    const clear = document.getElementById("clear-search");
    if (!form || !input || !panel) return;
    input.addEventListener("focus", () => { renderSuggestions(); });
    input.addEventListener("input", () => { clear.hidden = !input.value; renderSuggestions(); });
    clear?.addEventListener("click", () => { input.value = ""; clear.hidden = true; renderSuggestions(); input.focus(); });
    form.addEventListener("submit", event => {
      event.preventDefault();
      const query = input.value.trim();
      if (!query) { input.focus(); return; }
      const submit = form.querySelector("[type=submit]");
      if (submit) submit.disabled = true;
      rememberSearch(query).finally(() => window.location.assign(`/places?q=${encodeURIComponent(query)}`));
    });
    document.addEventListener("click", event => {
      if (!form.parentElement.contains(event.target)) { panel.hidden = true; input.setAttribute("aria-expanded", "false"); }
    });
    input.addEventListener("keydown", event => {
      if (event.key === "Escape") { panel.hidden = true; input.setAttribute("aria-expanded", "false"); }
    });
  }

  async function loadAccount() {
    try {
      const response = await fetch("/api/session", { credentials: "same-origin", cache: "no-store" });
      if (!response.ok) throw new Error("Could not check your sign-in status.");
      const result = await response.json();
      state.user = result.user || null;
      renderAccount();
      if (state.user) {
        try {
          const settingsResponse = await fetch("/api/me/settings", { credentials: "same-origin", cache: "no-store" });
          if (!settingsResponse.ok) throw new Error("Could not load account preferences.");
          const account = await settingsResponse.json();
          state.settings = account.settings || null;
          if (account.preferences) await window.WsePreferences?.sync(account.preferences);
          if (account.settings) window.WsePreferences?.applyAppSettings(account.settings);
          state.saved = parseSaved(account.settings?.savedPlaces?.favorites);
          state.recent = await getRecentSearches();
          const local = safeRead(SAVED_KEY, []);
          if (Array.isArray(local) && local.length) {
            const merged = mergeSaved(state.saved, local.filter(entry => entry && PLACE_ID.test(entry.id)));
            if (serializeSaved(merged) !== serializeSaved(state.saved)) {
              await saveAccountFavorites(merged);
              state.saved = merged;
              localStorage.removeItem(SAVED_KEY);
            }
          }
        } catch (error) {
          state.saved = parseSaved(state.settings?.savedPlaces?.favorites);
          toast(error.message || "Some account preferences could not be loaded.");
        }
      } else {
        state.saved = safeRead(SAVED_KEY, []);
        if (!Array.isArray(state.saved)) state.saved = [];
        state.saved = state.saved.filter(entry => entry && PLACE_ID.test(entry.id) && typeof entry.name === "string");
        state.recent = localRecent();
      }
    } catch {
      state.user = null;
      renderAccount();
      state.saved = safeRead(SAVED_KEY, []);
      if (!Array.isArray(state.saved)) state.saved = [];
    } finally {
      updateSaveButtons();
      readyResolve(state);
      window.dispatchEvent(new CustomEvent("wse:discovery-ready", { detail: state }));
    }
  }

  function initialize() {
    bindSharedActions();
    bindSearch();
    const nav = document.getElementById("site-nav");
    if (nav) nav.dataset.menuOpen = "false";
    loadAccount();
  }

  window.WseDiscovery = {
    ready,
    getState: () => state,
    loadCatalog,
    destinationById,
    countryName,
    parseSaved,
    mergeSaved,
    updateSaveButtons,
    refreshSaved: async () => { await ready; return state.saved; },
    removeLegacySaved,
    sharePlace,
    toast,
    rememberSearch
  };

  initialize();
})();
