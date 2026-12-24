/**
 * HTML fixtures for extraction tests.
 *
 * Each fixture is a self-contained product page modelled on the markup shapes
 * Australian retailers actually publish. They are strings, not files, so tests
 * can inline variations without a filesystem dependency.
 */

/** A clean JB Hi-Fi style product page with JSON-LD as the authoritative offer. */
export const JSON_LD_PRODUCT_PAGE = `<!doctype html>
<html lang="en-AU">
<head>
  <title>Sony WH-1000XM6 Wireless Noise Cancelling Headphones | JB Hi-Fi</title>
  <script type="application/ld+json">
  {
    "@context": "https://schema.org",
    "@type": "Product",
    "name": "Sony WH-1000XM6 Wireless Noise Cancelling Headphones",
    "brand": { "@type": "Brand", "name": "Sony" },
    "offers": {
      "@type": "Offer",
      "price": "549.00",
      "priceCurrency": "AUD",
      "availability": "https://schema.org/InStock",
      "url": "https://www.jbhifi.com.au/products/sony-wh-1000xm6"
    }
  }
  </script>
</head>
<body>
  <header><nav><a href="/">Home</a></nav></header>
  <main>
    <h1>Sony WH-1000XM6 Wireless Noise Cancelling Headphones</h1>
    <div class="product-price" data-testid="product-price">$549</div>
    <div class="availability">In stock</div>
  </main>
</body>
</html>`;

/** A sale page: RRP struck through, discounted current price, and a save amount. */
export const RRP_AND_SALE_PAGE = `<!doctype html>
<html lang="en-AU">
<head><title>Dyson V15 Detect Absolute — The Good Guys</title></head>
<body>
  <main>
    <h1>Dyson V15 Detect Absolute Cordless Vacuum</h1>
    <div class="price-cluster">
      <span class="rrp was">$1,499.00</span>
      <span class="current-price">$1,199.00</span>
      <span class="savings">Save $300</span>
    </div>
    <p class="delivery">Free delivery on orders over $100</p>
    <div class="instalments">or $100.00 per month interest free with Afterpay</div>
    <div class="stock-status">In stock</div>
  </main>
</body>
</html>`;

/**
 * A page where two different prices are equally credible as the selling price.
 * The engine must report ambiguity rather than guess.
 */
export const AMBIGUOUS_PRICES_PAGE = `<!doctype html>
<html lang="en-AU">
<head><title>Ambiguous listing</title></head>
<body>
  <main>
    <h1>Apple iPad Air 11-inch (M3)</h1>
    <div class="price" data-variant="wifi-128">A$999.00</div>
    <div class="price" data-variant="wifi-256">A$1,199.00</div>
  </main>
</body>
</html>`;

/** A page that only has selectors the monitor configured — no structured data. */
export const SELECTOR_ONLY_PAGE = `<!doctype html>
<html lang="en-AU">
<head><title>Bunnings product</title></head>
<body>
  <main>
    <h1>Ozito PXC 18V Cordless Drill Kit</h1>
    <span class="my-price">$129.00</span>
    <span class="my-stock">In stock</span>
    <div class="related-products">
      <div class="product-tile"><span class="my-price">$89.00</span></div>
    </div>
  </main>
</body>
</html>`;

/** A page with no price anywhere — the classic "shell" before hydration. */
export const EMPTY_SHELL_PAGE = `<!doctype html>
<html lang="en-AU">
<head><title>Loading...</title></head>
<body><div id="root"></div><noscript>Enable JavaScript</noscript></body>
</html>`;

/** A CAPTCHA / bot challenge page (reCAPTCHA + challenge text). */
export const CAPTCHA_PAGE = `<!doctype html>
<html>
<head><title>Just a moment...</title></head>
<body>
  <div class="g-recaptcha" data-sitekey="test"></div>
  <p>Please verify you are human to continue.</p>
  <script src="https://www.google.com/recaptcha/api.js"></script>
</body>
</html>`;

/** A hard access-denied page (HTTP 403 body). */
export const ACCESS_DENIED_PAGE = `<!doctype html>
<html>
<head><title>Access Denied</title></head>
<body>
  <h1>Access Denied</h1>
  <p>You don't have permission to access this page. Automated access is not allowed.</p>
</body>
</html>`;

/** A not-found page (HTTP 404 body). */
export const NOT_FOUND_PAGE = `<!doctype html>
<html>
<head><title>Page not found</title></head>
<body><h1>404 — Page not found</h1><p>We couldn't find that page.</p></body>
</html>`;

/** A rate-limited page (HTTP 429 body). */
export const RATE_LIMITED_PAGE = `<!doctype html>
<html>
<head><title>Too many requests</title></head>
<body><h1>Too many requests</h1><p>You have made too many requests. Please try again later.</p></body>
</html>`;

/** An aggregate offer (lowPrice/highPrice) — variant range. */
export const AGGREGATE_OFFER_PAGE = `<!doctype html>
<html lang="en-AU">
<head>
  <title>Officeworks — Samsung Galaxy Tab</title>
  <script type="application/ld+json">
  {
    "@context": "https://schema.org",
    "@type": "Product",
    "name": "Samsung Galaxy Tab S10 FE",
    "offers": {
      "@type": "AggregateOffer",
      "lowPrice": "799.00",
      "highPrice": "1049.00",
      "priceCurrency": "AUD",
      "availability": "https://schema.org/InStock"
    }
  }
  </script>
</head>
<body><main><h1>Samsung Galaxy Tab S10 FE</h1></main></body>
</html>`;

/** A page with microdata only (no JSON-LD). */
export const MICRODATA_PAGE = `<!doctype html>
<html lang="en-AU">
<head><title>Harvey Norman — LG OLED TV</title></head>
<body>
  <main itemscope itemtype="https://schema.org/Product">
    <h1 itemprop="name">LG 65-inch OLED evo C5 TV</h1>
    <div itemprop="offers" itemscope itemtype="https://schema.org/Offer">
      <meta itemprop="priceCurrency" content="AUD">
      <span itemprop="price" content="3299.00">$3,299</span>
      <link itemprop="availability" href="https://schema.org/InStock">
    </div>
  </main>
</body>
</html>`;

/** A USD page for currency-mismatch tests. */
export const USD_PAGE = `<!doctype html>
<html lang="en-US">
<head>
  <title>Amazon US — Kindle</title>
  <script type="application/ld+json">
  {
    "@context": "https://schema.org",
    "@type": "Product",
    "name": "Kindle Paperwhite",
    "offers": { "@type": "Offer", "price": "149.99", "priceCurrency": "USD", "availability": "https://schema.org/InStock" }
  }
  </script>
</head>
<body><main><h1>Kindle Paperwhite</h1></main></body>
</html>`;

/** A JS-rendered page: the price is injected after load by the fixture server. */
export const JS_RENDERED_PAGE = `<!doctype html>
<html lang="en-AU">
<head><title>The Iconic — product</title></head>
<body>
  <main>
    <h1>The Iconic — Linen Blazer</h1>
    <div id="price-container"></div>
    <span class="availability" id="stock"></span>
  </main>
  <script>
    // Simulates a client-side price widget that renders after hydration.
    setTimeout(function () {
      var el = document.createElement('div');
      el.className = 'product-price';
      el.setAttribute('data-testid', 'product-price');
      el.textContent = '$249.95';
      document.getElementById('price-container').appendChild(el);
      document.getElementById('stock').textContent = 'In stock';
    }, 400);
  </script>
</body>
</html>`;

/** Out-of-stock product: price is present but availability says OutOfStock. */
export const OUT_OF_STOCK_PAGE = `<!doctype html>
<html lang="en-AU">
<head>
  <title>Sold out — Harvey Norman</title>
  <script type="application/ld+json">
  {
    "@context": "https://schema.org",
    "@type": "Product",
    "name": "Dyson Airwrap Multi-Styler",
    "offers": {
      "@type": "Offer",
      "price": "799.00",
      "priceCurrency": "AUD",
      "availability": "https://schema.org/OutOfStock"
    }
  }
  </script>
</head>
<body>
  <main>
    <h1>Dyson Airwrap Multi-Styler</h1>
    <div class="availability">Out of stock</div>
  </main>
</body>
</html>`;

/**
 * A product page with no selling price anywhere. The only currency amounts are a
 * delivery charge, an instalment and an "afterpay" hint — none of which may be
 * reported as the product's price.
 */
export const DELIVERY_AND_INSTALLMENT_ONLY_PAGE = `<!doctype html>
<html lang="en-AU">
<head><title>Accessory — Officeworks</title></head>
<body>
  <main>
    <h1>USB-C Charger 65W</h1>
    <div class="product-details">
      <p class="delivery">Flat rate delivery $9.95</p>
      <p class="afterpay">4 payments of $12.25 with Afterpay</p>
      <p class="instalments">or $49.00 per month interest free</p>
    </div>
  </main>
</body>
</html>`;

/** A product shell that has a title but no price markup at all. */
export const MISSING_PRICE_PAGE = `<!doctype html>
<html lang="en-AU">
<head><title>Product page — no price</title></head>
<body>
  <main>
    <h1>Bosch Cordless Brushless Drill</h1>
    <p class="description">This product is currently unavailable at this location.</p>
  </main>
</body>
</html>`;

/** Prices with thousands separators and two-decimal cents, plus a former price. */
export const THOUSANDS_AND_DISCOUNT_PAGE = `<!doctype html>
<html lang="en-AU">
<head><title>LG OLED — The Good Guys</title></head>
<body>
  <main>
    <h1>LG 77-inch OLED evo G5 TV</h1>
    <div class="price-block">
      <span class="was-price">Was $8,499.00</span>
      <span class="now-price" data-testid="now-price">$6,299.50</span>
      <span class="discount">Save $2,199.50</span>
    </div>
    <div class="stock-status">In stock</div>
  </main>
</body>
</html>`;

/** Malformed JSON-LD plus no usable visible price: must fail cleanly. */
export const MALFORMED_JSON_LD_PAGE = `<!doctype html>
<html lang="en-AU">
<head>
  <title>Broken markup</title>
  <script type="application/ld+json">{ "@type": "Product", "name": "Broken", "offers": { "price": </script>
</head>
<body>
  <main>
    <h1>Broken product page</h1>
  </main>
</body>
</html>`;

/**
 * An Australian page that uses the explicit A$ / AU$ prefixes rather than a bare
 * dollar sign. Both prefixes mean AUD and must be recognised as such.
 */
export const AU_DOLLAR_FORMATS_PAGE = `<!doctype html>
<html lang="en-AU">
<head><title>A$ / AU$ listing — Kogan</title></head>
<body>
  <main>
    <h1>Apple MacBook Air 13-inch M4</h1>
    <div class="price-cluster">
      <span class="was-price">AU$1,799.00</span>
      <span class="now-price" data-testid="now-price">A$1,449.00</span>
    </div>
    <div class="stock-status">In stock</div>
  </main>
</body>
</html>`;

/** A page that prices the product with the explicit US$ prefix (USD). */
export const US_DOLLAR_FORMAT_PAGE = `<!doctype html>
<html lang="en-US">
<head><title>US$ listing — B&amp;H</title></head>
<body>
  <main>
    <h1>Sony Alpha A7 IV Body</h1>
    <div class="product-price" data-testid="product-price">US$2,498.00</div>
    <div class="availability">In stock</div>
  </main>
</body>
</html>`;

/**
 * A product page whose price widget hydrates far too late to be observed. The
 * engine must time out waiting for the configured selector and report that no
 * price was found — never invent one and never report a success.
 */
export const JS_RENDER_TIMEOUT_PAGE = `<!doctype html>
<html lang="en-AU">
<head><title>Hydrating product — David Jones</title></head>
<body>
  <main>
    <h1>Breville Barista Express</h1>
    <p class="description">This product page renders its price after the catalogue service responds.</p>
    <div id="price-container" data-price-state="pending"></div>
    <span class="availability" id="stock"></span>
  </main>
  <script>
    // The catalogue call never resolves in this fixture: the widget renders ten
    // minutes after load, long after the navigation budget has expired.
    setTimeout(function () {
      var el = document.createElement('div');
      el.className = 'product-price';
      el.textContent = '$899.00';
      document.getElementById('price-container').appendChild(el);
      document.getElementById('stock').textContent = 'In stock';
    }, 600000);
  </script>
</body>
</html>`;

/**
 * A readable product page that also pulls a subresource from a prohibited
 * destination. The page itself must still be extracted, and the refused
 * subresource must be recorded instead of being fetched.
 */
export const BLOCKED_SUBRESOURCE_PAGE = `<!doctype html>
<html lang="en-AU">
<head><title>Product with remote asset — Officeworks</title></head>
<body>
  <main>
    <h1>Fellow Stagg EKG Kettle</h1>
    <div class="product-price" data-testid="product-price">$249.00</div>
    <div class="stock-status">In stock</div>
    <img class="promo-asset" src="http://169.254.169.254/latest/meta-data/iam/security-credentials/" alt="promo" />
  </main>
</body>
</html>`;

/**
 * A page with two JSON-LD blocks describing the same product. Retailers often
 * emit a Product block and a separate Organization block; a duplicated product
 * must still produce a single, unambiguous price.
 */
export const DUPLICATED_JSON_LD_PAGE = `<!doctype html>
<html lang="en-AU">
<head>
  <title>Duplicated JSON-LD — JB Hi-Fi</title>
  <script type="application/ld+json">
  {
    "@context": "https://schema.org",
    "@type": "Product",
    "name": "Sonos Era 300 Speaker",
    "offers": {
      "@type": "Offer",
      "price": "749.00",
      "priceCurrency": "AUD",
      "availability": "https://schema.org/InStock"
    }
  }
  </script>
  <script type="application/ld+json">
  {
    "@context": "https://schema.org",
    "@type": "Product",
    "name": "Sonos Era 300 Speaker",
    "offers": {
      "@type": "Offer",
      "price": "749.00",
      "priceCurrency": "AUD",
      "availability": "https://schema.org/InStock"
    }
  }
  </script>
</head>
<body>
  <main>
    <h1>Sonos Era 300 Speaker</h1>
    <div class="product-price" data-testid="product-price">$749.00</div>
  </main>
</body>
</html>`;

