// Halftone storefront: catalog, cart drawer, Nano checkout and order status.
(() => {
  'use strict';

  const CART_KEY = 'halftone.cart.v1';
  const POLL_MS = 15000;
  const POLL_STATES = new Set(['pending', 'creating', 'confirming', 'waiting']);

  const state = { store: null, products: new Map(), cart: loadCart(), pollTimer: null };
  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));
  const view = $('[data-view]');

  // ---------- helpers ----------

  function loadCart() {
    try {
      const raw = JSON.parse(localStorage.getItem(CART_KEY) || '[]');
      return Array.isArray(raw) ? raw.filter((s) => typeof s === 'string').slice(0, 20) : [];
    } catch {
      return [];
    }
  }

  function saveCart() {
    try {
      localStorage.setItem(CART_KEY, JSON.stringify(state.cart));
    } catch {
      /* storage may be unavailable (private mode); cart still works for this visit */
    }
  }

  function money(amount) {
    const value = Number(amount);
    const code = (state.store && state.store.currency) || 'USD';
    try {
      return new Intl.NumberFormat(undefined, { style: 'currency', currency: code }).format(value);
    } catch {
      return `${value.toFixed(2)} ${code}`;
    }
  }

  function bytes(n) {
    if (!Number.isFinite(n)) return '';
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  }

  function el(tag, props = {}, children = []) {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(props)) {
      if (value === undefined || value === null || value === false) continue;
      if (key === 'class') node.className = value;
      else if (key === 'text') node.textContent = value;
      else if (key.startsWith('on')) node.addEventListener(key.slice(2), value);
      else node.setAttribute(key, value === true ? '' : String(value));
    }
    for (const child of [].concat(children)) {
      if (child === null || child === undefined || child === false) continue;
      node.append(child instanceof Node ? child : document.createTextNode(String(child)));
    }
    return node;
  }

  async function api(path, options = {}) {
    const res = await fetch(path, {
      headers: { Accept: 'application/json', ...(options.body ? { 'Content-Type': 'application/json' } : {}) },
      ...options,
      body: options.body ? JSON.stringify(options.body) : undefined,
    });
    let data = null;
    try {
      data = await res.json();
    } catch {
      /* non-JSON response */
    }
    if (!res.ok) {
      const err = new Error((data && data.error) || `Request failed (${res.status}).`);
      err.status = res.status;
      err.code = data && data.code;
      throw err;
    }
    return data;
  }

  function setStatus(node, type, label) {
    node.className = `status ${type || ''}`.trim();
    node.textContent = label;
  }

  function statusLabel(status) {
    switch (status) {
      case 'completed': return { type: 'ok', label: 'Paid' };
      case 'pending': return { type: 'wait', label: 'Awaiting payment' };
      case 'creating': return { type: 'wait', label: 'Preparing payment' };
      case 'confirming': return { type: 'wait', label: 'Confirming' };
      case 'underpaid': return { type: 'bad', label: 'Underpaid' };
      case 'expired': return { type: 'bad', label: 'Expired' };
      case 'failed': return { type: 'bad', label: 'Failed' };
      case 'refunded': return { type: 'bad', label: 'Refunded' };
      default: return { type: '', label: status || 'Unknown' };
    }
  }

  // ---------- store data ----------

  async function loadStore() {
    if (state.store) return state.store;
    const data = await api('/api/store');
    state.store = { ...data.store, currency: data.currency, paymentsEnabled: data.paymentsEnabled };
    state.products = new Map(data.products.map((p) => [p.slug, p]));
    document.title = `${state.store.name}`;
    $$('[data-store-name]').forEach((n) => (n.textContent = state.store.name));
    const support = $('[data-support]');
    if (support) support.textContent = state.store.supportEmail ? `Support: ${state.store.supportEmail}` : '';
    const ann = $('[data-announcement]');
    if (ann && state.store.announcement) {
      ann.textContent = state.store.announcement;
      ann.hidden = false;
    }
    return state.store;
  }

  // ---------- views ----------

  function renderTemplate(id) {
    view.replaceChildren(document.getElementById(id).content.cloneNode(true));
  }

  function productCard(product) {
    const inCart = state.cart.includes(product.slug);
    const details = (product.details || []).slice(0, 4).map((d) => el('li', { text: d }));
    const button = el('button', {
      class: `button primary small ${inCart ? 'in-cart' : ''}`,
      type: 'button',
      'data-add': product.slug,
      'aria-label': `${inCart ? 'In cart' : 'Add'} ${product.title}`,
      text: inCart ? 'In cart' : 'Add to cart',
    });
    return el('article', { class: 'card' }, [
      el('div', { class: 'card-cover' }, [
        el('img', { src: product.cover, alt: '', loading: 'lazy', width: 640, height: 480 }),
      ]),
      el('div', { class: 'card-body' }, [
        el('div', { class: 'card-meta' }, [el('span', { text: product.category || 'Digital' }), el('span', { text: product.format || '' })]),
        el('h3', { class: 'card-title', text: product.title }),
        el('p', { class: 'card-tagline', text: product.tagline || '' }),
        details.length ? el('ul', { class: 'product-details' }, details) : null,
        el('div', { class: 'card-foot' }, [
          el('span', { class: 'price', text: money(product.price) }),
          button,
        ]),
      ]),
    ]);
  }

  async function renderCatalog() {
    const store = await loadStore();
    renderTemplate('tpl-catalog');
    document.title = store.name;
    $('[data-hero-title]').textContent = store.tagline || store.name;
    $('[data-hero-tagline]').textContent = store.announcement || '';
    const products = Array.from(state.products.values());
    $('[data-product-count]').textContent = `${products.length} ${products.length === 1 ? 'item' : 'items'}`;
    const grid = $('[data-grid]');
    if (products.length === 0) {
      grid.replaceWith(el('div', { class: 'empty', text: 'The catalog is being restocked. Check back soon.' }));
    } else {
      grid.replaceChildren(...products.map(productCard));
    }
    renderCart();
  }

  function renderOrderItems(order) {
    const list = $('[data-order-items]');
    list.replaceChildren(
      ...order.items.map((item) => {
        const right = [el('span', { class: 'mono', text: money(item.price) })];
        if (item.downloadUrl) {
          right.unshift(
            el('a', { class: 'button primary small', href: item.downloadUrl, download: '', text: 'Download' })
          );
        }
        return el('li', {}, [
          el('div', {}, [
            el('div', { class: 'item-name', text: item.title }),
            item.fileName
              ? el('div', { class: 'item-file', text: `${item.fileName}${item.fileSize ? ` · ${bytes(item.fileSize)}` : ''}` })
              : el('div', { class: 'item-file', text: 'Download unlocks after payment' }),
          ]),
          el('div', { class: 'row-inline' }, right),
        ]);
      })
    );
  }

  async function renderOrder(token) {
    renderTemplate('tpl-order');
    const heading = $('[data-order-heading]');
    const message = $('[data-order-message]');
    let order;
    try {
      order = (await api(`/api/orders/${encodeURIComponent(token)}`)).order;
    } catch (err) {
      heading.textContent = err.status === 404 ? 'Order not found' : 'We could not load this order';
      message.textContent = err.message;
      return;
    }

    document.title = `Order ${order.orderNumber} · ${state.store ? state.store.name : 'Halftone'}`;
    $('[data-order-number]').textContent = order.orderNumber;
    const { type, label } = statusLabel(order.status);

    if (order.status === 'completed') {
      heading.textContent = 'Payment received';
      message.textContent = 'Thank you. Your downloads are ready below. Keep this page to download again later.';
    } else if (order.status === 'pending' || order.status === 'creating') {
      heading.textContent = 'Waiting for your Nano payment';
      message.textContent = 'Send the exact amount below. This page updates on its own as soon as the payment is confirmed.';
    } else if (order.status === 'confirming') {
      heading.textContent = 'Payment detected';
      message.textContent = 'Your payment is being confirmed on the network. This usually takes a moment.';
    } else if (order.status === 'underpaid') {
      heading.textContent = 'Payment was short';
      message.textContent = 'The amount received was less than the order total. Contact support with your order number.';
    } else if (order.status === 'expired') {
      heading.textContent = 'This payment window has closed';
      message.textContent = 'No payment arrived in time. Return to the store and place a new order.';
    } else {
      heading.textContent = 'Order ' + label.toLowerCase();
      message.textContent = 'If you believe this is wrong, contact support with your order number.';
    }

    if (order.payment && order.payment.payinAddress) {
      const box = $('[data-payment]');
      box.hidden = false;
      $('[data-pay-amount]').textContent = order.payment.expectedAmountFrom
        ? `${order.payment.expectedAmountFrom} ${order.payment.payinCurrency || 'XNO'}`
        : `Shown on payment page`;
      $('[data-pay-address]').textContent = order.payment.payinAddress;
      if (order.paymentLink) {
        const link = $('[data-pay-link]');
        link.href = order.paymentLink;
        link.hidden = false;
      }
      $('[data-copy-address]').addEventListener('click', async (event) => {
        try {
          await navigator.clipboard.writeText(order.payment.payinAddress);
          event.currentTarget.textContent = 'Copied';
        } catch {
          event.currentTarget.textContent = 'Copy failed';
        }
      });
    }

    $('[data-order-items]').closest('section').querySelector('.items-title').textContent =
      `Items · ${order.items.length} · ${money(order.subtotal)} total`;
    renderOrderItems(order);
    $('[data-order-support]').textContent = order.supportEmail ? `Questions? Email ${order.supportEmail} with order ${order.orderNumber}.` : '';

    const badge = el('span', { class: `status ${type}`, text: label });
    heading.before(badge);

    if (POLL_STATES.has(order.status)) schedulePoll(token);
  }

  function schedulePoll(token) {
    clearTimeout(state.pollTimer);
    state.pollTimer = setTimeout(() => {
      if (location.pathname === `/orders/${token}`) renderOrder(token);
    }, POLL_MS);
  }

  function renderNotFound() {
    renderTemplate('tpl-not-found');
    document.title = 'Not found · Halftone';
  }

  // ---------- cart ----------

  function cartProducts() {
    return state.cart.map((slug) => state.products.get(slug)).filter(Boolean);
  }

  function renderCart() {
    const list = $('[data-cart-items]');
    const items = cartProducts();
    const total = items.reduce((sum, p) => sum + Number(p.price), 0);
    $('[data-cart-count]').textContent = String(state.cart.length);
    $('[data-cart-empty]').hidden = items.length > 0;
    $('[data-checkout-button]').disabled = items.length === 0 || (state.store && !state.store.paymentsEnabled);
    $('[data-cart-total]').textContent = money(total);
    list.replaceChildren(
      ...items.map((p) =>
        el('li', {}, [
          el('img', { src: p.cover, alt: '', width: 54, height: 54 }),
          el('div', { class: 'cart-item-info' }, [
            el('strong', { text: p.title }),
            el('span', { class: 'muted mono', text: money(p.price) }),
          ]),
          el('button', { class: 'cart-remove', type: 'button', 'data-remove': p.slug, text: 'Remove' }),
        ])
      )
    );
    $$('[data-add]').forEach((btn) => {
      const inCart = state.cart.includes(btn.dataset.add);
      btn.textContent = inCart ? 'In cart' : 'Add to cart';
      btn.classList.toggle('in-cart', inCart);
    });
    if (state.store && !state.store.paymentsEnabled) {
      showCheckoutError('Nano payments are not configured on this store yet.');
    }
  }

  function addToCart(slug) {
    if (!state.products.has(slug) || state.cart.includes(slug)) return;
    state.cart = [...state.cart, slug].slice(0, 20);
    saveCart();
    renderCart();
    openCart();
  }

  function removeFromCart(slug) {
    state.cart = state.cart.filter((s) => s !== slug);
    saveCart();
    renderCart();
  }

  function openCart() {
    $('#cart').hidden = false;
    $('[data-scrim]').hidden = false;
    $('[data-open-cart]').setAttribute('aria-expanded', 'true');
    const email = $('[data-checkout] input[name=email]');
    if (email) setTimeout(() => email.focus(), 0);
  }

  function closeCart() {
    $('#cart').hidden = true;
    $('[data-scrim]').hidden = true;
    $('[data-open-cart]').setAttribute('aria-expanded', 'false');
  }

  function showCheckoutError(message) {
    const box = $('[data-checkout-error]');
    box.textContent = message || '';
    box.hidden = !message;
  }

  async function checkout(event) {
    event.preventDefault();
    const form = event.currentTarget;
    const button = $('[data-checkout-button]');
    const email = form.email.value.trim();
    showCheckoutError('');
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      showCheckoutError('Please enter a valid email address.');
      form.email.focus();
      return;
    }
    if (state.cart.length === 0) {
      showCheckoutError('Your cart is empty.');
      return;
    }
    button.disabled = true;
    button.textContent = 'Creating payment…';
    try {
      const result = await api('/api/orders', { method: 'POST', body: { email, items: state.cart } });
      state.cart = [];
      saveCart();
      renderCart();
      closeCart();
      navigate(`/orders/${result.token}`);
    } catch (err) {
      showCheckoutError(err.message);
    } finally {
      button.disabled = false;
      button.textContent = 'Pay with Nano';
      renderCart();
    }
  }

  // ---------- routing ----------

  function navigate(path, { replace = false } = {}) {
    if (location.pathname !== path) {
      history[replace ? 'replaceState' : 'pushState']({}, '', path);
    }
    route();
  }

  async function route() {
    clearTimeout(state.pollTimer);
    window.scrollTo({ top: 0 });
    try {
      await loadStore();
    } catch (err) {
      view.replaceChildren(el('div', { class: 'empty', text: 'The store could not be loaded. Refresh to try again.' }));
      return;
    }
    const path = location.pathname.replace(/\/+$/, '') || '/';
    // Accept the singular /order/<token> too: older payment return links used it.
    const orderMatch = path.match(/^\/orders?\/([A-Za-z0-9_-]{16,128})$/);
    if (path === '/') {
      await renderCatalog();
    } else if (orderMatch) {
      if (path.startsWith('/order/')) {
        history.replaceState({}, '', `/orders/${orderMatch[1]}${location.search}`);
      }
      await renderOrder(orderMatch[1]);
    } else {
      renderNotFound();
    }
  }

  // ---------- events ----------

  document.addEventListener('click', (event) => {
    const link = event.target.closest('a[data-link]');
    if (link && link.origin === location.origin && !event.metaKey && !event.ctrlKey && !event.shiftKey) {
      event.preventDefault();
      navigate(link.pathname);
      return;
    }
    const add = event.target.closest('[data-add]');
    if (add) return addToCart(add.dataset.add);
    const remove = event.target.closest('[data-remove]');
    if (remove) return removeFromCart(remove.dataset.remove);
    if (event.target.closest('[data-open-cart]')) return openCart();
    if (event.target.closest('[data-close-cart], [data-scrim]')) return closeCart();
  });

  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && !$('#cart').hidden) closeCart();
  });

  $('[data-checkout]').addEventListener('submit', checkout);
  window.addEventListener('popstate', route);

  route();
})();
