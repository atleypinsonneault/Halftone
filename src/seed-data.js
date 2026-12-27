// Starter catalog and the cover art that ships with the storefront.
// These products seed an empty database once; after that, the admin dashboard owns them.

export const COVERS = [
  { value: '/assets/covers/atlas.svg', label: 'Atlas — cobalt icon grid' },
  { value: '/assets/covers/quiet-web.svg', label: 'Quiet Web — cream essays' },
  { value: '/assets/covers/signal.svg', label: 'Signal — gradient studies' },
  { value: '/assets/covers/ledger.svg', label: 'Ledger — finance templates' },
  { value: '/assets/covers/field-notes.svg', label: 'Field Notes — teardown notes' },
  { value: '/assets/covers/nano-playbook.svg', label: 'Nano Playbook — payments guide' },
];

export const COVER_VALUES = new Set(COVERS.map((cover) => cover.value));

export const SEED_PRODUCTS = [
  {
    slug: 'atlas-icon-system',
    title: 'Atlas Icon System',
    tagline:
      'Forty-eight vector marks drawn on one grid — for interfaces, decks and side projects that deserve better than clip art.',
    description:
      'Atlas is a compact icon library built on a single 24-pixel grid. Every mark uses the same stroke weight, corner logic and optical corrections, so a dashboard, a pricing page and a pitch deck can finally look like they came from the same place.\n\nOpen the SVGs in Figma, Illustrator or your code editor, or drop the sprite sheet straight into a web project. The set is deliberately small: 48 icons you will actually use, sorted into four tidy categories, with no attribution or licence paperwork to chase.',
    priceCents: 2400,
    category: 'Design',
    format: 'ZIP · 48 SVG icons',
    cover: '/assets/covers/atlas.svg',
    sourceFile: 'atlas-icon-system.zip',
    details: [
      '48 original SVG icons across four categories: interface, commerce, media and weather',
      'Two style variants of each mark: stroke-first and solid fill',
      'Sprite sheet with clean, consistent ids for quick web use',
      'Editable source grid and a one-page usage sheet',
      'Royalty-free for unlimited personal and commercial projects',
    ],
    sortOrder: 1,
  },
  {
    slug: 'the-quiet-web',
    title: 'The Quiet Web',
    tagline:
      'Four short essays on slower interfaces, calmer defaults and deciding what your product should leave out.',
    description:
      'The best product decision is often the thing you choose not to ship. The Quiet Web collects four essays on interface restraint — why settings pages become graveyards, how single-purpose tools earn a place on the dock, and what paper can still teach us about attention.\n\nWritten for designers and developers who ship for a living, each essay ends with a short “try this on Monday” list. Ten pages, no filler, readable in one slow sitting.',
    priceCents: 1200,
    category: 'Reading',
    format: 'PDF · 10 pages',
    cover: '/assets/covers/quiet-web.svg',
    sourceFile: 'the-quiet-web.pdf',
    details: [
      'Four original essays across ten designed pages',
      'Why defaults are the real product',
      'The case for single-purpose tools',
      'What pagination and paper still know about attention',
      'A short practical exercise after each essay',
      'Single-user PDF, no DRM',
    ],
    sortOrder: 2,
  },
  {
    slug: 'signal-wallpapers',
    title: 'Signal Wallpapers',
    tagline:
      'Four gradient studies for your desktop and phone — eight crisp PNG wallpapers built from bold colour and calm geometry.',
    description:
      'Signal is a set of four abstract compositions made for the space behind your windows. Each study pairs a warm-to-cool gradient with one precise geometric interruption: a beam, a ring, a horizon, a folded plane.\n\nEvery study is delivered as a desktop wallpaper and a portrait mobile crop, so your lockscreen, laptop and secondary monitor can share a palette without repeating the same picture. Files are watermark-free PNGs, sized for modern screens.',
    priceCents: 900,
    category: 'Wallpaper',
    format: 'ZIP · 8 PNG images',
    cover: '/assets/covers/signal.svg',
    sourceFile: 'signal-wallpapers.zip',
    details: [
      'Four original wallpaper studies',
      'Eight PNG files: four desktop at 1600 × 1000 and four mobile at 900 × 1600',
      'Warm, icy, dusk and phosphor palettes',
      'Watermark-free, ready for lockscreen and desktop',
      'Personal-use licence for all your own devices',
    ],
    sortOrder: 3,
  },
  {
    slug: 'ledger-freelance-finance-kit',
    title: 'Ledger Freelance Finance Kit',
    tagline:
      'Five spreadsheet templates and an eight-page guide to price your work, chase invoices and put tax money aside — without a second job.',
    description:
      'Freelance money gets messy when every client lives in a different tab. Ledger gives you five plain, formula-ready templates that work in Google Sheets, Excel or Numbers: a monthly cashflow tracker, an invoice register, a billable-hours log, a tax-reserve planner and a pricing worksheet.\n\nStart with the eight-page quick guide, load the CSVs into your spreadsheet app of choice, and spend ten minutes a week keeping them current. No subscription, no proprietary format, no lock-in.',
    priceCents: 1800,
    category: 'Templates',
    format: 'ZIP · CSVs + PDF guide',
    cover: '/assets/covers/ledger.svg',
    sourceFile: 'ledger-freelance-finance-kit.zip',
    details: [
      'Cashflow tracker with monthly in/out columns and a running balance',
      'Invoice register with due dates and aging buckets',
      'Billable hours log with rate and project totals',
      'Tax reserve planner with quarterly set-aside targets',
      'Pricing worksheet to find your true minimum day rate',
      'Eight-page quick-start PDF with a weekly ten-minute routine',
    ],
    sortOrder: 4,
  },
  {
    slug: 'field-notes-interface-teardowns',
    title: 'Field Notes: Interface Teardowns',
    tagline:
      'Ten product dissections — from checkout flows to empty states — with annotations on what works, what frustrates and what to steal.',
    description:
      'Every polished interface is a pile of small decisions. Field Notes takes ten of them apart: a one-screen checkout, a search box that knows when to stop, an empty state that sells the next step, a settings page that stays quiet, and six more everyday screens.\n\nEach teardown gets a wireframe, a short argument about why the screen behaves the way it does, and a “steal this” note you can apply to your own work today. Twelve pages of opinionated, practical reading.',
    priceCents: 1400,
    category: 'Reading',
    format: 'PDF · 12 pages',
    cover: '/assets/covers/field-notes.svg',
    sourceFile: 'field-notes-interface-teardowns.pdf',
    details: [
      'Ten annotated interface teardowns',
      'A wireframe and decision notes for every screen',
      'What works, what frustrates, what to steal',
      'Topics include checkout, onboarding, empty states, search and settings',
      'Twelve-page PDF, single-user licence, no DRM',
    ],
    sortOrder: 5,
  },
  {
    slug: 'the-nano-payments-playbook',
    title: 'The Nano Payments Playbook',
    tagline:
      'A practical field guide to accepting Nano with Nanswap Pay — invoices, webhooks, order states and launch day.',
    description:
      'Adding crypto checkout should take an afternoon, not a quarter. The Nano Payments Playbook walks through the exact flow behind a small digital-goods store: the customer pays in Nano, Nanswap settles in your currency, and your site trusts a signed webhook instead of a browser redirect.\n\nYou get the full order state machine, a webhook verification recipe, an environment-variable checklist and the habits that keep a payment page boring in the best way. Written to be read in one sitting and used as a reference on launch day.',
    priceCents: 1600,
    category: 'Guides',
    format: 'PDF · 12 pages',
    cover: '/assets/covers/nano-playbook.svg',
    sourceFile: 'the-nano-payments-playbook.pdf',
    details: [
      'How a Nano payment really moves from wallet to settlement',
      'Creating Nanswap Pay invoices and handling the response',
      'Why webhooks — not redirects — are the source of truth',
      'A small, safe order state machine',
      'Pricing in fiat and settling in Nano',
      'Launch-day checklist and security habits',
      'Twelve-page PDF with reference glossary',
      'Single-user licence, no DRM',
    ],
    sortOrder: 6,
  },
];
