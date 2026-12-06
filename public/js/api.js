import { initCompareBar } from "./compare.js";

export function formatPrice(n) {
  return new Intl.NumberFormat("uk-UA").format(n) + " ₴";
}

export async function api(path, options = {}) {
  const res = await fetch(path, {
    credentials: "include",
    headers: { "Content-Type": "application/json", ...(options.headers || {}) },
    ...options,
    body: options.body ? JSON.stringify(options.body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || "Помилка запиту");
  return data;
}

const CART_KEY = "icore-cart";
const WISHLIST_KEY = "icore-wishlist";
const RECENT_KEY = "icore-recent-products";

export function getCart() {
  try {
    return JSON.parse(localStorage.getItem(CART_KEY)) || [];
  } catch {
    return [];
  }
}

export function saveCart(items) {
  localStorage.setItem(CART_KEY, JSON.stringify(items));
  updateCartBadge();
}

export function addToCart(product, quantity = 1) {
  const cart = getCart();
  const existing = cart.find((i) => i.id === product.id);
  if (existing) existing.quantity += quantity;
  else {
    cart.push({
      id: product.id,
      slug: product.slug,
      name: product.name,
      price: product.price,
      imageUrl: product.imageUrl,
      quantity,
    });
  }
  saveCart(cart);
}

export function showCartConfirmation(product, quantity = 1) {
  document.querySelector(".cart-feedback")?.remove();
  const feedback = document.createElement("aside");
  feedback.className = "cart-feedback";
  feedback.setAttribute("role", "status");
  feedback.innerHTML = `
    <div class="cart-feedback-mark">✓</div>
    ${product.imageUrl ? `<img src="${product.imageUrl}" alt="" />` : ""}
    <div class="cart-feedback-copy"><b>Додано до кошика</b><span>${product.name} · ${quantity} шт.</span></div>
    <a href="/cart.html">Переглянути <span>→</span></a>
    <button type="button" aria-label="Закрити повідомлення">×</button>
  `;
  document.body.appendChild(feedback);
  requestAnimationFrame(() => feedback.classList.add("is-visible"));
  const close = () => {
    feedback.classList.remove("is-visible");
    setTimeout(() => feedback.remove(), 260);
  };
  feedback.querySelector("button").addEventListener("click", close);
  setTimeout(close, 4800);
}

export function cartCount() {
  return getCart().reduce((sum, i) => sum + i.quantity, 0);
}

export function updateCartBadge() {
  document.querySelectorAll("[data-cart-count]").forEach((el) => {
    const n = cartCount();
    el.textContent = n;
    el.hidden = n === 0;
  });
}

export function getWishlist() {
  try { return JSON.parse(localStorage.getItem(WISHLIST_KEY)) || []; } catch { return []; }
}

export function isFavorite(id) {
  return getWishlist().some((product) => String(product.id) === String(id));
}

export function toggleFavorite(product) {
  const items = getWishlist();
  const index = items.findIndex((item) => String(item.id) === String(product.id));
  if (index >= 0) items.splice(index, 1);
  else items.unshift({ id: product.id, slug: product.slug, name: product.name, price: product.price, oldPrice: product.oldPrice, imageUrl: product.imageUrl, tagline: product.tagline, category: product.category });
  localStorage.setItem(WISHLIST_KEY, JSON.stringify(items));
  updateWishlistBadge();
  return index < 0;
}

export function updateWishlistBadge() {
  document.querySelectorAll("[data-wishlist-count]").forEach((el) => {
    const count = getWishlist().length;
    el.textContent = count;
    el.hidden = count === 0;
  });
}

export function rememberProduct(product) {
  const items = getRecentProducts().filter((item) => String(item.id) !== String(product.id));
  items.unshift({ id: product.id, slug: product.slug, name: product.name, price: product.price, oldPrice: product.oldPrice, imageUrl: product.imageUrl, tagline: product.tagline, category: product.category });
  localStorage.setItem(RECENT_KEY, JSON.stringify(items.slice(0, 6)));
}

export function getRecentProducts() {
  try { return JSON.parse(localStorage.getItem(RECENT_KEY)) || []; } catch { return []; }
}

export function toast(message) {
  let el = document.querySelector(".toast");
  if (!el) {
    el = document.createElement("div");
    el.className = "toast";
    document.body.appendChild(el);
  }
  el.textContent = message;
  el.style.display = "block";
  setTimeout(() => {
    el.style.display = "none";
  }, 2200);
}

export async function getCustomer() {
  try {
    const res = await fetch("/api/account/me", { credentials: "include" });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

export function nav(me = null) {
  const account = me
    ? `<a class="account-link" href="/account.html">Кабінет</a>`
    : `<a class="account-link" href="/login.html">Увійти</a>`;
  return `
    <header class="nav">
      <div class="nav-inner">
        <a class="logo" href="/" aria-label="LONDÉ by CVV — на головну"><img src="/images/londe-mark.png" alt="" /><span>LONDÉ <small>BY CVV</small></span></a>
        <a class="nav-catalog" href="/#catalog"><span aria-hidden="true">☰</span> Каталог</a>
        <form class="nav-search" action="/" role="search"><label class="sr-only" for="site-search">Пошук товарів</label><span aria-hidden="true">⌕</span><input id="site-search" name="q" type="search" placeholder="Пошук товарів Apple" /></form>
        <nav class="nav-links">
          <a href="/#iphone">iPhone</a>
          <a href="/#mac">Mac</a>
          <a href="/#airpods">AirPods</a>
          <a href="/#watch">Watch</a>
        </nav>
        <div class="nav-spacer"></div>
        ${account}
        <a class="tracking-link" href="/track-order.html" aria-label="Мої замовлення" title="Мої замовлення"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" aria-hidden="true"><path d="M4 5.5A2.5 2.5 0 0 1 6.5 3H20v15H6.5A2.5 2.5 0 0 0 4 20.5z"/><path d="M4 5.5v15M8 7h8M8 10h6"/><circle cx="18" cy="18" r="4" fill="#101218"/><path d="m16.5 18 1 1 2-2"/></svg><span>Мої замовлення</span></a>
        <a class="tracking-link" href="/my-reservations.html" aria-label="Мої бронювання" title="Мої бронювання"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" aria-hidden="true"><path d="M6 3h9l4 4v14H6z"/><path d="M14 3v5h5M9 12h7M9 16h7"/></svg><span>Мої бронювання</span></a>
        <a class="wishlist-link" href="/favorites.html" aria-label="Обране">Обране <b class="badge" data-wishlist-count hidden>0</b></a>
        <a class="cart-link" href="/cart.html">Кошик <b class="badge" data-cart-count hidden>0</b></a>
      </div>
    </header>
  `;
}

export async function mountNav() {
  const host = document.getElementById("nav");
  if (!host) return null;
  const me = await getCustomer();
  host.innerHTML = nav(me);
  updateCartBadge();
  updateWishlistBadge();
  await applySiteContent();
  mountSiteFooter();
  initCompareBar();
  return me;
}

function mountSiteFooter() {
  if (document.querySelector("footer")) return;
  const footer = document.createElement("footer");
  footer.className = "footer site-footer";
  footer.innerHTML = `
    <a class="footer-logo" href="/" aria-label="LONDÉ by CVV — на головну"><img src="/images/londe-lockup.png" alt="LONDÉ by CVV" /></a>
    <p>Техніка, сервіс і увага до деталей.</p>
    <nav aria-label="Інформація про магазин"><a href="/about.html">Про нас</a><a href="/delivery.html">Доставка й оплата</a><a href="/warranty.html">Гарантія</a><a href="/faq.html">FAQ</a><a href="/contacts.html">Контакти</a></nav>
  `;
  document.body.append(footer);
}

async function applySiteContent() {
  try {
    const response = await fetch(`/api/content?path=${encodeURIComponent(location.pathname)}`);
    if (!response.ok) return;
    const blocks = await response.json();
    for (const block of blocks) {
      let elements;
      try { elements = document.querySelectorAll(block.selector); } catch { continue; }
      elements.forEach((element) => {
        if (block.property === "text") {
          const fragment = document.createDocumentFragment();
          String(block.value).split(/\r?\n/).forEach((line, index) => {
            if (index) fragment.append(document.createElement("br"));
            fragment.append(document.createTextNode(line));
          });
          element.replaceChildren(fragment);
        }
        if (block.property === "image") element.src = block.value;
        if (block.property === "link") element.href = block.value;
        if (block.property === "background") element.style.backgroundImage = `url("${block.value.replaceAll('"', "%22")}")`;
      });
    }
  } catch {
    // Keep the embedded storefront content when the CMS cannot be reached.
  }
}
