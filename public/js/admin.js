// Halftone admin console: sign in/first-run signup, orders, products, settings.
(() => {
  'use strict';

  const main = document.querySelector('[data-admin-main]');
  const top = document.querySelector('[data-admin-top]');
  const state = { admin: null, tab: 'overview', config: null, currency: 'USD', products: [], covers: [] };

  // ---------- helpers ----------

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

  function money(amount) {
    const value = Number(amount);
    if (!Number.isFinite(value)) return '—';
    try {
      return new Intl.NumberFormat(undefined, { style: 'currency', currency: state.currency }).format(value);
    } catch {
      return `${value.toFixed(2)} ${state.currency}`;
    }
  }

  function when(iso) {
    if (!iso) return '—';
    const date = new Date(iso);
    return Number.isNaN(date.getTime()) ? iso : date.toLocaleString();
  }

  function bytes(n) {
    if (!Number.isFinite(n)) return '';
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  }

  function statusBadge(status) {
    const map = {
      completed: 'ok',
      pending: 'wait',
      creating: 'wait',
      confirming: 'wait',
    };
    return el('span', { class: `status ${map[status] || (['underpaid', 'expired', 'failed', 'refunded'].includes(status) ? 'bad' : '')}`, text: status || 'unknown' });
  }

  async function api(path, options = {}) {
    const headers = { Accept: 'application/json' };
    let body;
    if (options.form) {
      body = options.form;
    } else if (options.body !== undefined) {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(options.body);
    }
    const res = await fetch(`/api/admin${path}`, { method: options.method || 'GET', headers, body, credentials: 'same-origin' });
    let data = null;
    try {
      data = await res.json();
    } catch {
      /* non-JSON */
    }
    if (res.status === 401 && path !== '/login' && path !== '/signup') {
      state.admin = null;
      showAuth();
    }
    if (!res.ok) {
      const err = new Error((data && data.error) || `Request failed (${res.status}).`);
      err.status = res.status;
      err.code = data && data.code;
      throw err;
    }
    return data;
  }

  function setMessage(container, type, text) {
    let box = container.querySelector('[data-msg]');
    if (!box) {
      box = el('p', { class: '', 'data-msg': '', role: 'status' });
      container.prepend(box);
    }
    box.className = type === 'ok' ? 'form-ok' : 'form-error';
    box.textContent = text;
    box.hidden = !text;
  }

  function setBusy(button, busy, label) {
    if (!button) return;
    if (busy) {
      button.dataset.label = button.textContent;
      button.textContent = label || 'Working…';
      button.disabled = true;
    } else {
      button.textContent = button.dataset.label || button.textContent;
      button.disabled = false;
    }
  }

  function focusMain() {
    main.focus({ preventScroll: false });
  }

  // ---------- auth screens ----------

  function authCard(title, intro, form) {
    return el('section', { class: 'auth-card' }, [
      el('p', { class: 'eyebrow', text: 'Halftone admin' }),
      el('h1', { text: title }),
      el('p', { class: 'lede', text: intro }),
      form,
    ]);
  }

  function showAuth(info = {}) {
    top.hidden = true;
    document.title = 'Admin · Halftone';
    const msg = el('p', { class: 'form-error', role: 'alert', 'data-msg': '', hidden: true });

    if (info.signupOpen) {
      const form = el('form', { class: 'stack' }, [
        msg,
        el('label', { class: 'field' }, [el('span', { text: 'Admin email' }), el('input', { type: 'email', name: 'email', required: true, autocomplete: 'email' })]),
        el('label', { class: 'field' }, [el('span', { text: 'Signup code (from your server .env)' }), el('input', { type: 'password', name: 'signupCode', required: true, autocomplete: 'off' })]),
        el('label', { class: 'field' }, [el('span', { text: `Create a password (at least ${info.passwordMinLength || 12} characters)` }), el('input', { type: 'password', name: 'password', required: true, minlength: info.passwordMinLength || 12, autocomplete: 'new-password' })]),
        el('button', { class: 'button primary wide', type: 'submit', text: 'Create admin account' }),
        el('p', { class: 'hint', text: 'Only the email and code from ADMIN_EMAIL and ADMIN_SIGNUP_CODE are accepted. Signup closes after the first admin is created.' }),
      ]);
      form.addEventListener('submit', async (event) => {
        event.preventDefault();
        const button = form.querySelector('button[type=submit]');
        setBusy(button, true, 'Creating account…');
        try {
          const data = Object.fromEntries(new FormData(form).entries());
          await api('/signup', { method: 'POST', body: data });
          await boot();
        } catch (err) {
          setMessage(form, 'err', err.message);
          setBusy(button, false);
        }
      });
      render(authCard('Create your admin account', 'This store has no administrator yet. Sign up with the credentials configured on the server.', form));
    } else {
      const form = el('form', { class: 'stack' }, [
        msg,
        el('label', { class: 'field' }, [el('span', { text: 'Email' }), el('input', { type: 'email', name: 'email', required: true, autocomplete: 'email' })]),
        el('label', { class: 'field' }, [el('span', { text: 'Password' }), el('input', { type: 'password', name: 'password', required: true, autocomplete: 'current-password' })]),
        el('button', { class: 'button primary wide', type: 'submit', text: 'Sign in' }),
      ]);
      form.addEventListener('submit', async (event) => {
        event.preventDefault();
        const button = form.querySelector('button[type=submit]');
        setBusy(button, true, 'Signing in…');
        try {
          const data = Object.fromEntries(new FormData(form).entries());
          await api('/login', { method: 'POST', body: data });
          await boot();
        } catch (err) {
          setMessage(form, 'err', err.message);
          setBusy(button, false);
        }
      });
      const note = info.signupConfigured === false
        ? 'Admin signup is not set up yet. Add ADMIN_EMAIL and ADMIN_SIGNUP_CODE to the server environment and restart.'
        : 'Sign in to manage orders, products and settings.';
      render(authCard('Sign in', note, form));
    }
  }

  // ---------- shell ----------

  function render(node) {
    main.replaceChildren(node);
    focusMain();
  }

  function renderShell() {
    top.hidden = false;
    document.title = 'Admin · Halftone';
    const tabs = [
      ['overview', 'Overview'],
      ['orders', 'Orders'],
      ['products', 'Products'],
      ['settings', 'Settings'],
      ['account', 'Account'],
    ];
    const tabBar = el(
      'nav',
      { class: 'tabs', role: 'tablist', 'aria-label': 'Admin sections' },
      tabs.map(([key, label]) =>
        el('button', {
          class: 'tab',
          type: 'button',
          role: 'tab',
          'aria-selected': String(state.tab === key),
          'data-tab': key,
          text: label,
          onclick: () => go(key),
        })
      )
    );
    const body = el('div', { 'data-tab-body': '' });
    main.replaceChildren(tabBar, body);
    return body;
  }

  function go(tab) {
    state.tab = tab;
    location.hash = tab;
    renderTab();
  }

  async function renderTab() {
    const body = renderShell();
    const tab = state.tab;
    document.querySelectorAll('[data-tab]').forEach((b) => b.setAttribute('aria-selected', String(b.dataset.tab === tab)));
    try {
      if (tab === 'overview') await renderOverview(body);
      else if (tab === 'orders') await renderOrders(body);
      else if (tab === 'products') await renderProducts(body);
      else if (tab === 'settings') await renderSettings(body);
      else if (tab === 'account') renderAccount(body);
    } catch (err) {
      if (err.status === 401) return;
      body.replaceChildren(el('p', { class: 'form-error', role: 'alert', text: err.message }));
    }
  }

  // ---------- overview ----------

  async function renderOverview(body) {
    const { stats, setup } = (await api('/stats'));
    state.currency = stats.currency;
    const checks = [
      { ok: setup.paymentsConfigured, title: 'Nanswap Pay API key', detail: setup.paymentsConfigured ? 'Configured.' : 'Set NANSWAP_PAY_API_KEY in .env, then restart.' },
      { ok: setup.webhookSecretConfigured, title: 'Webhook signing secret', detail: setup.webhookSecretConfigured ? 'Configured.' : 'Set NANSWAP_PAY_WEBHOOK_SECRET in .env so payments confirm automatically.' },
      { ok: setup.appUrlIsPublic, title: 'Public app URL', detail: setup.appUrlIsPublic ? `Webhook: ${setup.webhookUrl}` : 'Set APP_URL to your public https:// address so Nanswap can reach the webhook.' },
      { ok: setup.adminBootstrapConfigured, title: 'Admin credentials', detail: setup.adminBootstrapConfigured ? 'ADMIN_EMAIL and ADMIN_SIGNUP_CODE are set.' : 'Set ADMIN_EMAIL and ADMIN_SIGNUP_CODE in .env.' },
    ];
    const statCards = [
      [money(stats.revenue), 'Revenue (completed)'],
      [stats.orders.completed, 'Paid orders'],
      [stats.orders.total, 'All orders'],
      [stats.customers, 'Customers'],
      [`${stats.products.active} / ${stats.products.total}`, 'Products live'],
    ].map(([value, label]) => el('div', { class: 'stat' }, [el('div', { class: 'stat-value', text: String(value) }), el('div', { class: 'stat-label', text: label })]));

    const recent = stats.recentOrders.length
      ? el('div', { class: 'table-wrap' }, [
          el('table', {}, [
            el('thead', {}, el('tr', {}, ['Order', 'Email', 'Status', 'Total', 'Created'].map((h) => el('th', { text: h })))),
            el('tbody', {}, stats.recentOrders.map((o) =>
              el('tr', { class: 'clickable', onclick: () => openOrder(o.id) }, [
                el('td', { class: 'mono', text: o.orderNumber }),
                el('td', { text: o.email }),
                el('td', {}, statusBadge(o.status)),
                el('td', { text: money(o.subtotal) }),
                el('td', { text: when(o.createdAt) }),
              ])
            )),
          ]),
        ])
      : el('p', { class: 'muted', text: 'No orders yet.' });

    body.replaceChildren(
      el('div', { class: 'stats' }, statCards),
      el('section', { class: 'panel' }, [
        el('div', { class: 'panel-head' }, [el('h2', { text: 'Setup checklist' })]),
        el('ul', { class: 'checklist' }, checks.map((c) =>
          el('li', {}, [el('span', { class: `check ${c.ok ? 'ok' : ''}`, 'aria-hidden': 'true', text: c.ok ? '✓' : '!' }), el('div', {}, [el('strong', { text: c.title }), el('small', { text: c.detail })])])
        )),
      ]),
      el('section', { class: 'panel' }, [el('div', { class: 'panel-head' }, [el('h2', { text: 'Recent orders' }), el('button', { class: 'button small', type: 'button', text: 'View all', onclick: () => go('orders') })]), recent]),
    );
  }

  // ---------- orders ----------

  let orderQuery = { status: '', q: '', offset: 0 };

  async function renderOrders(body) {
    const params = new URLSearchParams({ limit: '25', offset: String(orderQuery.offset) });
    if (orderQuery.status) params.set('status', orderQuery.status);
    if (orderQuery.q) params.set('q', orderQuery.q);
    const data = await api(`/orders?${params}`);
    state.currency = state.currency || 'USD';

    const search = el('form', { class: 'toolbar' }, [
      el('label', { class: 'field grow' }, [el('span', { text: 'Search order number, email or invoice' }), el('input', { type: 'search', name: 'q', value: orderQuery.q, maxlength: 100 })]),
      el('label', { class: 'field' }, [
        el('span', { text: 'Status' }),
        el('select', { name: 'status' }, [
          el('option', { value: '', text: 'All statuses' }),
          ...data.statuses.map((s) => el('option', { value: s, selected: s === orderQuery.status, text: s })),
        ]),
      ]),
      el('button', { class: 'button primary small', type: 'submit', text: 'Filter' }),
      el('a', { class: 'button small', href: `/api/admin/orders/export.csv?${new URLSearchParams({ status: orderQuery.status, q: orderQuery.q })}`, text: 'Export CSV' }),
    ]);
    search.addEventListener('submit', (event) => {
      event.preventDefault();
      orderQuery = {
        q: search.q.value.trim(),
        status: search.status.value,
        offset: 0,
      };
      renderTab();
    });

    const rows = data.orders.map((o) =>
      el('tr', { class: 'clickable', onclick: () => openOrder(o.id) }, [
        el('td', { class: 'mono', text: o.orderNumber }),
        el('td', { class: 'wrap-cell', text: o.email }),
        el('td', {}, statusBadge(o.status)),
        el('td', { text: String(o.itemCount) }),
        el('td', { class: 'mono', text: money(o.subtotal) }),
        el('td', { text: when(o.createdAt) }),
      ])
    );

    const from = data.total === 0 ? 0 : data.offset + 1;
    const to = Math.min(data.offset + data.limit, data.total);
    const pager = el('div', { class: 'pager' }, [
      el('span', { text: `${from}–${to} of ${data.total}` }),
      el('div', { class: 'row-inline' }, [
        el('button', { class: 'button small', type: 'button', disabled: data.offset === 0, text: 'Previous', onclick: () => { orderQuery.offset = Math.max(0, data.offset - data.limit); renderTab(); } }),
        el('button', { class: 'button small', type: 'button', disabled: data.offset + data.limit >= data.total, text: 'Next', onclick: () => { orderQuery.offset = data.offset + data.limit; renderTab(); } }),
      ]),
    ]);

    body.replaceChildren(
      el('section', { class: 'panel' }, [
        el('div', { class: 'panel-head' }, [el('h2', { text: 'Orders' })]),
        search,
        data.orders.length
          ? el('div', { class: 'table-wrap' }, [
              el('table', {}, [
                el('thead', {}, el('tr', {}, ['Order', 'Email', 'Status', 'Items', 'Total', 'Created'].map((h) => el('th', { text: h })))),
                el('tbody', {}, rows),
              ]),
            ])
          : el('p', { class: 'muted', text: 'No orders match these filters.' }),
        pager,
      ])
    );
  }

  async function openOrder(id) {
    const body = renderShell();
    document.querySelectorAll('[data-tab]').forEach((b) => b.setAttribute('aria-selected', 'false'));
    const panel = el('section', { class: 'panel' });
    body.replaceChildren(
      el('p', { class: 'hint' }, [el('a', { href: '#orders', text: '← Back to orders', onclick: (e) => { e.preventDefault(); go('orders'); } })]),
      panel
    );
    try {
      const { order } = await api(`/orders/${id}`);
      state.currency = state.currency || 'USD';
      const syncButton = el('button', { class: 'button small', type: 'button', text: 'Check payment now' });
      syncButton.addEventListener('click', async () => {
        setBusy(syncButton, true, 'Checking…');
        try {
          const res = await api(`/orders/${id}/sync`, { method: 'POST' });
          renderOrderDetail(panel, res.order, syncButton);
        } catch (err) {
          setBusy(syncButton, false);
          setMessage(panel, 'err', err.message);
        }
      });
      renderOrderDetail(panel, order, syncButton);
    } catch (err) {
      panel.replaceChildren(el('p', { class: 'form-error', text: err.message }));
    }
  }

  function renderOrderDetail(panel, order, syncButton) {
    panel.replaceChildren(
      el('div', { class: 'panel-head' }, [
        el('div', {}, [el('h2', { text: order.orderNumber }), el('p', { class: 'muted', text: order.email })]),
        el('div', { class: 'row-inline' }, [statusBadge(order.status), syncButton]),
      ]),
      el('dl', { class: 'detail-grid' }, [
        ['Payment status', order.paymentStatus],
        ['Total', money(order.subtotal)],
        ['Invoice', order.nanswapInvoiceId],
        ['Pay to', order.payinAddress],
        ['Expected amount', order.expectedAmountFrom ? `${order.expectedAmountFrom} ${order.payinCurrency || 'XNO'}` : null],
        ['Payout hash', order.payoutHash],
        ['Created', when(order.createdAt)],
        ['Paid', when(order.paidAt)],
        ['Last synced', when(order.lastSyncedAt)],
        ['Last error', order.lastError],
      ].map(([k, v]) => el('div', {}, [el('dt', { text: k }), el('dd', { class: 'mono', text: v || '—' })]))),
      el('h3', { text: 'Items' }),
      el('div', { class: 'table-wrap' }, [
        el('table', {}, [
          el('thead', {}, el('tr', {}, ['Product', 'Price', 'File'].map((h) => el('th', { text: h })))),
          el('tbody', {}, order.items.map((i) =>
            el('tr', {}, [
              el('td', { text: i.title }),
              el('td', { class: 'mono', text: money(i.price) }),
              el('td', { class: 'mono', text: `${i.fileName} ${i.fileSize ? `· ${bytes(i.fileSize)}` : ''}` }),
            ])
          )),
        ]),
      ]),
      el('p', { class: 'hint', text: 'Payments are confirmed by the Nanswap webhook. "Check payment now" asks Nanswap for the latest status.' }),
      el('button', { class: 'button small', type: 'button', text: '← Back to orders', onclick: () => go('orders') }),
    );
  }

  // ---------- products ----------

  async function renderProducts(body) {
    const data = await api('/products');
    state.products = data.products;
    state.covers = data.covers;

    const header = el('div', { class: 'panel-head' }, [
      el('h2', { text: 'Products' }),
      el('button', { class: 'button primary small', type: 'button', text: 'Add product', onclick: () => openProductForm(null) }),
    ]);
    const message = el('div');

    const table = data.products.length
      ? el('div', { class: 'table-wrap' }, [
          el('table', {}, [
            el('thead', {}, el('tr', {}, ['Product', 'Price', 'File', 'Status', 'Actions'].map((h) => el('th', { text: h })))),
            el('tbody', {}, data.products.map((p) => productRow(p, body))),
          ]),
        ])
      : el('p', { class: 'muted', text: 'No products yet. Add your first digital download.' });

    body.replaceChildren(el('section', { class: 'panel' }, [header, message, table]));
  }

  function productRow(p, body) {
    const toggle = el('button', { class: 'button small', type: 'button', text: p.active ? 'Hide' : 'Show' });
    toggle.addEventListener('click', async () => {
      setBusy(toggle, true);
      try {
        await api(`/products/${p.id}/active`, { method: 'PATCH', body: { active: !p.active } });
        renderTab();
      } catch (err) {
        setBusy(toggle, false);
        alert(err.message);
      }
    });
    const del = el('button', { class: 'button small danger', type: 'button', text: 'Delete' });
    del.addEventListener('click', async () => {
      if (!confirm(`Delete "${p.title}"? This removes its file from the server. Products that appear in past orders cannot be deleted.`)) return;
      setBusy(del, true);
      try {
        await api(`/products/${p.id}`, { method: 'DELETE' });
        renderTab();
      } catch (err) {
        setBusy(del, false);
        alert(err.message);
      }
    });
    return el('tr', {}, [
      el('td', {}, el('div', { class: 'product-cell' }, [
        el('img', { class: 'product-thumb', src: p.cover, alt: '', width: 44, height: 44 }),
        el('div', {}, [el('strong', { text: p.title }), el('span', { class: 'muted mono', text: p.slug })]),
      ])),
      el('td', { class: 'mono', text: money(p.price) }),
      el('td', { class: 'wrap-cell' }, [el('span', { class: 'mono', text: p.fileName }), el('br'), el('span', { class: 'muted', text: bytes(p.fileSize) })]),
      el('td', {}, el('span', { class: `badge ${p.active ? 'ok' : ''}`, text: p.active ? 'Live' : 'Hidden' })),
      el('td', {}, el('div', { class: 'row-actions' }, [
        el('button', { class: 'button small', type: 'button', text: 'Edit', onclick: () => openProductForm(p) }),
        toggle,
        del,
      ])),
    ]);
  }

  function openProductForm(product) {
    const isEdit = Boolean(product);
    const form = el('form', { class: 'stack' });
    const coverSelect = el('select', { name: 'cover', required: true }, state.covers.map((c) => el('option', { value: c.value, selected: product ? product.cover === c.value : c === state.covers[0], text: c.label })));
    const fields = el('div', { class: 'form-grid' }, [
      el('label', { class: 'field' }, [el('span', { text: 'Title' }), el('input', { name: 'title', required: true, maxlength: 80, value: product?.title || '' })]),
      el('label', { class: 'field' }, [el('span', { text: 'URL slug (optional)' }), el('input', { name: 'slug', maxlength: 80, value: product?.slug || '', placeholder: 'auto from title' })]),
      el('label', { class: 'field' }, [el('span', { text: 'Price (USD)' }), el('input', { name: 'price', required: true, inputmode: 'decimal', value: product?.price || '', placeholder: '24.00' })]),
      el('label', { class: 'field' }, [el('span', { text: 'Category' }), el('input', { name: 'category', required: true, maxlength: 40, value: product?.category || '', placeholder: 'Design' })]),
      el('label', { class: 'field' }, [el('span', { text: 'Format label' }), el('input', { name: 'format', required: true, maxlength: 60, value: product?.format || '', placeholder: 'ZIP · 120 icons' })]),
      el('label', { class: 'field' }, [el('span', { text: 'Cover design' }), coverSelect]),
      el('label', { class: 'field' }, [el('span', { text: 'Sort order' }), el('input', { name: 'sortOrder', inputmode: 'numeric', value: product ? String(product.sortOrder) : '', placeholder: 'auto' })]),
      el('label', { class: 'check-row' }, [el('input', { type: 'checkbox', name: 'active', checked: product ? product.active : true }), 'Show on the storefront']),
      el('label', { class: 'field span-2' }, [el('span', { text: 'Short description (shown on the card)' }), el('input', { name: 'tagline', required: true, maxlength: 180, value: product?.tagline || '' })]),
      el('label', { class: 'field span-2' }, [el('span', { text: 'Full description' }), el('textarea', { name: 'description', required: true, maxlength: 4000, text: product?.description || '' })]),
      el('label', { class: 'field span-2' }, [el('span', { text: 'What is included (one item per line, up to 12)' }), el('textarea', { name: 'details', rows: 4, maxlength: 3000, text: (product?.details || []).join('\n') })]),
      el('label', { class: 'field span-2' }, [
        el('span', { text: isEdit ? 'Replace the digital file (optional)' : 'Digital file to sell' }),
        el('input', { type: 'file', name: 'file', accept: '.zip,.pdf,.txt,.md,.png,.jpg,.jpeg,.svg,.json,.csv,.mp3,.mp4', required: !isEdit }),
        el('span', { class: 'file-hint', text: isEdit ? `Current file: ${product.fileName} (${bytes(product.fileSize)}). Leave empty to keep it.` : 'Allowed types are listed by the server. Buyers receive this file after payment.' }),
      ]),
      el('label', { class: 'field span-2' }, [el('span', { text: 'Download filename (optional)' }), el('input', { name: 'fileName', maxlength: 300, value: '', placeholder: isEdit ? product.fileName : 'defaults to the uploaded name' })]),
    ]);
    const message = el('div');
    const submit = el('button', { class: 'button primary', type: 'submit', text: isEdit ? 'Save changes' : 'Create product' });
    const cancel = el('button', { class: 'button', type: 'button', text: 'Cancel', onclick: () => renderTab() });
    form.append(message, fields, el('div', { class: 'row-actions' }, [cancel, submit]));

    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      const fd = new FormData();
      const data = new FormData(form);
      for (const key of ['title', 'slug', 'price', 'category', 'format', 'cover', 'sortOrder', 'tagline', 'description', 'details', 'fileName']) {
        fd.set(key, String(data.get(key) ?? '').trim());
      }
      fd.set('active', form.active.checked ? 'true' : 'false');
      const file = form.file.files[0];
      if (file) fd.set('file', file);
      if (!isEdit && !file) return setMessage(form, 'err', 'Choose a digital file to sell with this product.');
      setBusy(submit, true, 'Saving…');
      try {
        if (isEdit) await api(`/products/${product.id}`, { method: 'PUT', form: fd });
        else await api('/products', { method: 'POST', form: fd });
        renderTab();
      } catch (err) {
        setMessage(form, 'err', err.message);
        setBusy(submit, false);
      }
    });

    const body = renderShell();
    document.querySelectorAll('[data-tab]').forEach((b) => b.setAttribute('aria-selected', 'false'));
    body.replaceChildren(el('section', { class: 'panel' }, [
      el('div', { class: 'panel-head' }, [el('h2', { text: isEdit ? `Edit ${product.title}` : 'New product' })]),
      form,
    ]));
    focusMain();
  }

  // ---------- settings ----------

  async function renderSettings(body) {
    const { settings, currency } = await api('/settings');
    state.currency = currency;
    const form = el('form', { class: 'stack' }, [
      el('div', { class: 'form-grid' }, [
        el('label', { class: 'field' }, [el('span', { text: 'Store name' }), el('input', { name: 'storeName', required: true, maxlength: 60, value: settings.storeName })]),
        el('label', { class: 'field' }, [el('span', { text: 'Support email' }), el('input', { name: 'supportEmail', type: 'email', maxlength: 254, value: settings.supportEmail })]),
        el('label', { class: 'field span-2' }, [el('span', { text: 'Tagline (home page headline)' }), el('input', { name: 'tagline', required: true, maxlength: 160, value: settings.tagline })]),
        el('label', { class: 'field span-2' }, [el('span', { text: 'Announcement bar (optional)' }), el('input', { name: 'announcement', maxlength: 240, value: settings.announcement })]),
      ]),
      el('div', { class: 'row-actions' }, [el('button', { class: 'button primary', type: 'submit', text: 'Save settings' })]),
    ]);
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      const submit = form.querySelector('button[type=submit]');
      setBusy(submit, true, 'Saving…');
      try {
        const payload = Object.fromEntries(new FormData(form).entries());
        await api('/settings', { method: 'PUT', body: payload });
        setMessage(form, 'ok', 'Settings saved.');
      } catch (err) {
        setMessage(form, 'err', err.message);
      } finally {
        setBusy(submit, false);
      }
    });
    body.replaceChildren(el('section', { class: 'panel' }, [el('div', { class: 'panel-head' }, [el('h2', { text: 'Store settings' })]), form]));
  }

  // ---------- account ----------

  function renderAccount(body) {
    const form = el('form', { class: 'stack' }, [
      el('label', { class: 'field' }, [el('span', { text: 'Current password' }), el('input', { type: 'password', name: 'currentPassword', required: true, autocomplete: 'current-password' })]),
      el('label', { class: 'field' }, [el('span', { text: `New password (at least ${state.passwordMinLength || 12} characters)` }), el('input', { type: 'password', name: 'newPassword', required: true, minlength: state.passwordMinLength || 12, autocomplete: 'new-password' })]),
      el('div', { class: 'row-actions' }, [el('button', { class: 'button primary', type: 'submit', text: 'Change password' })]),
      el('p', { class: 'hint', text: 'Changing your password signs out every other browser.' }),
    ]);
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      const submit = form.querySelector('button[type=submit]');
      setBusy(submit, true, 'Updating…');
      try {
        await api('/password', { method: 'POST', body: Object.fromEntries(new FormData(form).entries()) });
        form.reset();
        setMessage(form, 'ok', 'Password updated.');
      } catch (err) {
        setMessage(form, 'err', err.message);
      } finally {
        setBusy(submit, false);
      }
    });
    body.replaceChildren(
      el('section', { class: 'panel' }, [
        el('div', { class: 'panel-head' }, [el('h2', { text: 'Account' })]),
        el('p', { class: 'muted', text: `Signed in as ${state.admin.email}` }),
        el('div', { class: 'stack', style: 'margin-top:18px' }, [form]),
      ])
    );
  }

  // ---------- boot ----------

  async function boot() {
    let session;
    try {
      session = await fetch('/api/admin/session', { credentials: 'same-origin' }).then((r) => r.json());
    } catch {
      render(el('p', { class: 'form-error', text: 'Could not reach the server. Refresh to try again.' }));
      return;
    }
    state.passwordMinLength = session.passwordMinLength;
    if (!session.admin) {
      showAuth(session);
      return;
    }
    state.admin = session.admin;
    const hashTab = location.hash.replace('#', '');
    if (['overview', 'orders', 'products', 'settings', 'account'].includes(hashTab)) state.tab = hashTab;
    renderTab();
  }

  document.querySelector('[data-logout]').addEventListener('click', async () => {
    try {
      await api('/logout', { method: 'POST' });
    } catch {
      /* ignore */
    }
    state.admin = null;
    location.hash = '';
    showAuth({ signupOpen: false, signupConfigured: true, passwordMinLength: state.passwordMinLength });
  });

  window.addEventListener('hashchange', () => {
    const hashTab = location.hash.replace('#', '');
    if (state.admin && ['overview', 'orders', 'products', 'settings', 'account'].includes(hashTab) && hashTab !== state.tab) {
      state.tab = hashTab;
      renderTab();
    }
  });

  boot();
})();
