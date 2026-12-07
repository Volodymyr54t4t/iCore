import { api, formatPrice, addToCart, mountNav, showCartConfirmation, isFavorite, toggleFavorite, toast } from "./api.js?v=6";
import { addCompared, isCompared, removeCompared, getCompared, COMPARE_LIMIT } from "./compare.js";

await mountNav();

const revealObserver = new IntersectionObserver((entries) => {
  entries.forEach((entry) => {
    if (entry.isIntersecting) {
      entry.target.classList.add("visible");
      revealObserver.unobserve(entry.target);
    }
  });
}, { threshold: 0.12 });
document.querySelectorAll(".reveal-on-scroll").forEach((el) => revealObserver.observe(el));

const productsEl = document.getElementById("products");
const chipsEl = document.getElementById("category-chips");
const searchEl = document.getElementById("search");
const sortEl = document.getElementById("sort");
const facetsEl = document.getElementById("catalog-facets");
const moreEl = document.getElementById("catalog-more");
const countEl = document.getElementById("catalog-result-count");
let category = new URLSearchParams(location.search).get("category") || "";
let offset = 0;
let total = 0;
let requestId = 0;
let activeProductsController;
const pageSize = 12;
const selectedFilters = {};
const facetCache = new Map();
const initialSearch = new URLSearchParams(location.search).get("q");
if (initialSearch) searchEl.value = initialSearch;

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]);
}

function renderFacets(data) {
  const facets = data.facets || {};
  facetsEl.innerHTML = `<label class="availability-filter"><input type="checkbox" data-filter="available" ${selectedFilters.available ? "checked" : ""}/> Є в наявності <small>${data.availability || 0}</small></label>` +
    Object.entries(facets).map(([key, values]) => {
      const filterKey = /колір/i.test(key) ? "color" : key === "Об'єм пам'яті" ? "capacity" : key === "Формат SIM-карти" ? "sim" : `spec:${key}`;
      return `<label class="facet-select"><span>${escapeHtml(key)}</span><select data-filter="${escapeHtml(filterKey)}"><option value="">Усі</option>${values.map(({ value, count }) => `<option value="${escapeHtml(value)}" ${selectedFilters[filterKey] === value ? "selected" : ""}>${escapeHtml(value)} <small>(${count})</small></option>`).join("")}</select></label>`;
    }).join("");
  facetsEl.hidden = !category;
}

function card(p, index = 0) {
  const discount = p.oldPrice && p.oldPrice > p.price
    ? Math.round((1 - p.price / p.oldPrice) * 100)
    : 0;
  return `
    <article class="card product-card">
      <div class="product-card-media">
        <a href="/product.html?slug=${encodeURIComponent(p.slug)}" aria-label="Переглянути ${escapeHtml(p.name)}"><img src="${escapeHtml(p.imageUrl || "")}" alt="${escapeHtml(p.name)}" loading="${index < 4 ? "eager" : "lazy"}" decoding="async" /></a>
        <div class="product-card-badges">
          <span class="product-category">${escapeHtml(p.category.name)}</span>
          ${discount ? `<span class="product-discount">−${discount}%</span>` : ""}
        </div>
        <button class="product-card-favorite ${isFavorite(p.id) ? "is-active" : ""}" type="button" data-favorite="${p.id}" aria-label="${isFavorite(p.id) ? "Прибрати з обраного" : "Додати в обране"}" aria-pressed="${isFavorite(p.id)}">♥</button>
        <button class="product-card-compare ${isCompared(p.id) ? "is-selected" : ""}" type="button" data-compare="${p.id}" aria-label="${isCompared(p.id) ? "Прибрати з порівняння" : "Додати до порівняння"}" aria-pressed="${isCompared(p.id)}">${isCompared(p.id) ? "✓" : "⇄"}</button>
      </div>
      <div class="card-body">
        <div class="product-card-meta"><span>${p.isAvailable ? "В наявності" : "Під замовлення"}</span><i></i><span>Офіційна гарантія</span></div>
        <h3><a href="/product.html?slug=${encodeURIComponent(p.slug)}">${escapeHtml(p.name)}</a></h3>
        <div class="product-card-purchase">
          <button class="btn" data-add="${p.id}" ${p.isAvailable ? "" : "disabled"}>${p.isAvailable ? "Купити" : "Немає в наявності"}</button>
          <div class="product-card-prices"><b>${formatPrice(p.price)}</b>${p.oldPrice > p.price ? `<del>${formatPrice(p.oldPrice)}</del>` : ""}</div>
        </div>
      </div>
    </article>
  `;
}

async function renderDeals() {
  const section = document.getElementById("deals-section");
  const grid = document.getElementById("deals-grid");
  if (!section || !grid) return;
  try {
    let deals;
    try {
      deals = await api("/api/products/deals");
    } catch {
      // Backward-compatible fallback for a server that has not been restarted yet.
      const result = await api("/api/products?limit=60&sort=price_desc");
      const products = result.products || result;
      deals = products.filter((p) => p.oldPrice > p.price && p.isAvailable)
        .sort((a, b) => (1 - b.price / b.oldPrice) - (1 - a.price / a.oldPrice)).slice(0, 4);
    }
    if (!deals.length) return;
    grid.innerHTML = deals.map((p, index) => {
      const percent = Math.round((1 - Number(p.price) / Number(p.oldPrice)) * 100);
      return `<a class="deal-card reveal-on-scroll" style="--deal-index:${index}" href="/product.html?slug=${encodeURIComponent(p.slug)}">
        <span class="deal-badge">−${percent}%</span><div class="deal-image">${p.imageUrl ? `<img src="${escapeHtml(p.imageUrl)}" alt="${escapeHtml(p.name)}" loading="lazy" />` : `<img class="brand-product-mark" src="/images/londe-logo.png" alt="" />`}<i aria-hidden="true">↗</i></div>
        <div class="deal-copy"><small>${escapeHtml(p.category?.name || "Спеціальна ціна")}</small><h3>${escapeHtml(p.name)}</h3><p>${escapeHtml(p.tagline || "Актуальна пропозиція з каталогу")}</p><div><b>${formatPrice(p.price)}</b><del>${formatPrice(p.oldPrice)}</del><span>−${formatPrice(Number(p.oldPrice) - Number(p.price))}</span></div></div>
      </a>`;
    }).join("");
    section.hidden = false;
    section.querySelectorAll(".deal-card").forEach((el) => revealObserver.observe(el));
    revealObserver.observe(section);
  } catch { /* Keep the homepage clean when there are no active offers. */ }
}

const scheduleDeals = () => renderDeals();
if ("requestIdleCallback" in window) requestIdleCallback(scheduleDeals, { timeout: 2500 });
else setTimeout(scheduleDeals, 900);

function getFacets(slug) {
  const cached = facetCache.get(slug);
  if (cached?.data && Date.now() - cached.time < 120_000) return Promise.resolve(cached.data);
  if (cached?.pending) return cached.pending;
  const pending = api("/api/products/facets?category=" + encodeURIComponent(slug))
    .then((data) => { facetCache.set(slug, { data, time: Date.now() }); return data; })
    .catch((error) => { facetCache.delete(slug); throw error; });
  facetCache.set(slug, { pending, time: Date.now() });
  return pending;
}

async function load({ append = false } = {}) {
  const currentRequest = ++requestId;
  activeProductsController?.abort();
  const controller = new AbortController();
  activeProductsController = controller;
  if (!append) {
    offset = 0;
    productsEl.innerHTML = "";
    productsEl.setAttribute("aria-busy", "true");
    productsEl.classList.add("is-loading");
  }
  const params = new URLSearchParams();
  if (category) params.set("category", category);
  if (searchEl.value.trim()) params.set("q", searchEl.value.trim());
  if (sortEl.value) params.set("sort", sortEl.value);
  params.set("limit", String(pageSize));
  params.set("offset", String(offset));
  for (const [key, value] of Object.entries(selectedFilters)) if (value) params.set(key, value === true ? "1" : value);
  try {
    const facetSlug = category;
    const facetPromise = facetSlug ? getFacets(facetSlug).catch(() => null) : Promise.resolve(null);
    const result = await api("/api/products?" + params.toString(), { signal: controller.signal });
    if (currentRequest !== requestId) return;
    const products = result.products || result;
    total = result.total ?? products.length;
    window.__products = append ? [...(window.__products || []), ...products] : products;
    productsEl.insertAdjacentHTML("beforeend", products.length ? products.map(card).join("") : `<div class="empty">Нічого не знайдено</div>`);
    countEl.textContent = `Показано ${Math.min(offset + products.length, total)} з ${total} товарів`;
    moreEl.hidden = offset + products.length >= total;
    productsEl.removeAttribute("aria-busy");
    productsEl.classList.remove("is-loading");
    const facetData = await facetPromise;
    if (facetData && currentRequest === requestId && facetSlug === category) renderFacets(facetData);
  } catch (error) {
    if (currentRequest === requestId && error.name !== "AbortError") productsEl.innerHTML = `<div class="empty">${escapeHtml(error.message)}</div>`;
  } finally {
    if (currentRequest === requestId) {
      productsEl.removeAttribute("aria-busy");
      productsEl.classList.remove("is-loading");
    }
  }
}

const categoriesPromise = api("/api/categories").then((categories) => {
  const labels = { iphone: "iPhone", mac: "Mac", airpods: "AirPods", ipad: "iPad", watch: "Apple Watch", computers: "ПК та ноутбуки", accessories: "Аксесуари" };
  chipsEl.innerHTML = categories
    .map((c) => `<button class="chip ${c.slug === category ? "active" : ""}" data-category="${escapeHtml(c.slug)}" id="${escapeHtml(c.slug)}">${escapeHtml(labels[c.slug] || String(c.name || "").replace(/[\p{Extended_Pictographic}\uFE0F]/gu, "").replace(/^[\p{P}\p{S}\s]+|[\p{P}\p{S}\s]+$/gu, "").trim())}</button>`)
    .join("");
}).catch((error) => { chipsEl.innerHTML = `<div class="empty">${escapeHtml(error.message)}</div>`; });

function selectCategory(chip) {
  category = chip.dataset.category;
  for (const key of Object.keys(selectedFilters)) delete selectedFilters[key];
  document.querySelectorAll(".filters .chip").forEach((el) => el.classList.toggle("active", el.dataset.category === category));
  facetsEl.innerHTML = "";
  load();
}

document.querySelector(".filters").addEventListener("click", (e) => {
  const chip = e.target.closest("[data-category]");
  if (!chip) return;
  selectCategory(chip);
});

document.querySelectorAll(".category-card[data-category]").forEach((card) => {
  card.addEventListener("click", () => {
    selectCategory(card);
    document.querySelector("#catalog")?.scrollIntoView({ behavior: "smooth", block: "start" });
  });
});

let searchTimer;
searchEl.addEventListener("input", () => { clearTimeout(searchTimer); searchTimer = setTimeout(() => load(), 300); });
sortEl.addEventListener("change", () => load());
facetsEl.addEventListener("change", (event) => {
  const input = event.target.closest("[data-filter]");
  if (!input) return;
  selectedFilters[input.dataset.filter] = input.type === "checkbox" ? input.checked : input.value;
  load();
});
moreEl.addEventListener("click", () => { offset += pageSize; load({ append: true }); });

productsEl.addEventListener("click", (e) => {
  const compare = e.target.closest("[data-compare]");
  if (compare) {
    const product = window.__products.find((p) => String(p.id) === compare.dataset.compare);
    if (!product) return;
    if (isCompared(product.id)) {
      removeCompared(product.id);
      toast("Прибрано з порівняння");
      return;
    }
    if (getCompared().length >= COMPARE_LIMIT) { toast("Можна порівняти до 4 товарів"); return; }
    compare.disabled = true;
    api(`/api/products/${encodeURIComponent(product.slug)}`).then((details) => {
      const result = addCompared({ ...product, ...details });
      toast(result.added ? "Додано до порівняння" : result.limit ? "Можна порівняти до 4 товарів" : "Товар уже в порівнянні");
    }).catch((error) => toast(error.message || "Не вдалося завантажити характеристики")).finally(() => { compare.disabled = false; });
    return;
  }
  const favorite = e.target.closest("[data-favorite]");
  if (favorite) {
    const product = window.__products.find((p) => String(p.id) === favorite.dataset.favorite);
    if (!product) return;
    const added = toggleFavorite(product);
    favorite.classList.toggle("is-active", added);
    favorite.setAttribute("aria-pressed", String(added));
    favorite.setAttribute("aria-label", added ? "Прибрати з обраного" : "Додати в обране");
    toast(added ? "Додано в обране" : "Прибрано з обраного");
    return;
  }
  const quickView = e.target.closest("[data-quick-view]");
  if (quickView) {
    const product = window.__products.find((p) => String(p.id) === quickView.dataset.quickView);
    if (product) showQuickView(product);
    return;
  }
  const btn = e.target.closest("[data-add]");
  if (!btn) return;
  const product = window.__products.find((p) => String(p.id) === btn.dataset.add);
  if (!product) return;
  addToCart(product, 1);
  showCartConfirmation(product);
});

function showQuickView(product) {
  document.querySelector(".quick-view")?.remove();
  const modal = document.createElement("div");
  modal.className = "quick-view";
  modal.setAttribute("role", "dialog");
  modal.setAttribute("aria-modal", "true");
  modal.setAttribute("aria-label", `Швидкий перегляд: ${product.name}`);
  modal.innerHTML = `
    <div class="quick-view-backdrop" data-close-quick-view></div>
    <section class="quick-view-panel">
      <button class="quick-view-close" type="button" data-close-quick-view aria-label="Закрити">×</button>
      <img src="${product.imageUrl}" alt="${product.name}" />
      <div class="quick-view-copy">
        <p>${product.category.name}</p><h2>${product.name}</h2><span>${product.tagline}</span>
        <div class="quick-view-price">${formatPrice(product.price)}${product.oldPrice ? `<del>${formatPrice(product.oldPrice)}</del>` : ""}</div>
        <small>${product.isAvailable ? "● В наявності" : "Під замовлення"}</small>
        <div><button class="btn" type="button" data-quick-add>У кошик <span>+</span></button><a class="btn ghost" href="/product.html?slug=${product.slug}">Усі деталі →</a></div>
      </div>
    </section>`;
  document.body.appendChild(modal);
  const close = () => modal.remove();
  modal.querySelectorAll("[data-close-quick-view]").forEach((button) => button.addEventListener("click", close));
  modal.querySelector("[data-quick-add]")?.addEventListener("click", () => { addToCart(product); showCartConfirmation(product); close(); });
  modal.querySelector(".quick-view-close").focus();
}

document.addEventListener("keydown", (event) => {
  if (event.key === "Escape") document.querySelector(".quick-view")?.remove();
});

await Promise.all([categoriesPromise, load()]);

if (location.hash) {
  document.querySelector(location.hash)?.scrollIntoView();
}
