import { PRODUCTS } from '../data/products';
import { 
  CANONICAL_SITE_URL, 
  HOMEPAGE_FAQS,
  SEO_CATEGORIES, 
  SEO_BRANDS, 
  SEO_GUIDES,
  SeoCategoryInfo,
  SeoBrandInfo,
  SeoGuideInfo
} from '../data/seoContent';
import { 
  getProductCanonicalSlug, 
  getProductCanonicalUrl, 
  getProductSeoTitle, 
  getProductSeoDescription,
  getCategoryCollectionSlug,
  generateProductJsonLd,
  generateOrganizationJsonLd,
  generateWebSiteJsonLd,
  generateBreadcrumbJsonLd,
  generateCollectionPageJsonLd,
  generateGuideJsonLd,
  generateFaqPageJsonLd,
  inferBrandFromProduct,
  findProductBySlug,
  mergeCatalogProducts,
  safeDecodeSlug
} from './seo';
import { Product } from '../types';

export interface SeoMetadataPayload {
  title: string;
  description: string;
  canonicalUrl: string;
  ogImage: string;
  ogType: 'website' | 'product' | 'article';
  jsonLd: Record<string, any>[];
  h1: string;
  crawlerHtml: string;
  status: number;
  productMeta?: {
    retailerItemId: string;
    brand: string;
    availability: 'in stock' | 'out of stock';
    condition: 'new';
    priceAmount: string;
    priceCurrency: 'INR';
    category: string;
  };
}

/**
 * Generates an SEO 404 payload when a requested entity does not exist.
 * Ensures:
 * - Real HTTP 404 status
 * - No canonical link to homepage or fake URL
 * - No Product/Collection/Brand/Article structured data (empty jsonLd array)
 * - Semantic crawler HTML with 404 heading and recovery links
 */
function build404Payload(urlPath: string, entityType: string, slug: string): SeoMetadataPayload {
  const displaySlug = slug ? ` "${slug}"` : '';
  const title = 'Page Not Found (404) | Konichiwa Mart';
  const description = `The requested Japanese skincare ${entityType.toLowerCase()}${displaySlug} could not be found. Explore our authentic Japanese-imported collections at Konichiwa Mart.`;
  const h1 = '404 - Page Not Found';
  const crawlerHtml = `
    <main class="seo-crawler-page seo-404-page">
      <nav aria-label="Breadcrumb">
        <a href="/">Home</a> &gt; <span>404 Not Found</span>
      </nav>
      <h1>${h1}</h1>
      <p>The requested ${escapeHtml(entityType.toLowerCase())}${escapeHtml(displaySlug)} does not exist or has been removed from our catalog.</p>
      <div class="product-listing">
        <h2>Explore Authentic Japanese Skincare Essentials</h2>
        <ul>
          <li><a href="/collections/sunscreen">Authentic Japanese Sunscreens (SPF50+ PA++++)</a></li>
          <li><a href="/collections/face-wash">Japanese Cleansers & Face Washes</a></li>
          <li><a href="/collections/toner">Hydrating Toners & Lotions</a></li>
          <li><a href="/collections/serum">Japanese Serums & Vitamin C</a></li>
          <li><a href="/collections/hair-care">Japanese Hair Care & Masks</a></li>
        </ul>
      </div>
      <p><a href="/">Return to Konichiwa Mart Storefront</a></p>
    </main>
  `;

  return {
    title,
    description,
    canonicalUrl: '', // Explicitly empty: No homepage canonicalization for 404s
    ogImage: `${CANONICAL_SITE_URL}/konichiwalaptopbackground.png`,
    ogType: 'website',
    jsonLd: [], // Explicitly empty: Do NOT generate Product/Collection/Brand/Article structured data for nonexistent entities
    h1,
    crawlerHtml,
    status: 404
  };
}

/**
 * Resolves SEO metadata payload for any given URL path
 */
export function resolveSeoPayload(urlPath: string, liveProducts: Product[] = []): SeoMetadataPayload {
  // Clean & decode path (handles %C3%A9 etc.)
  const rawPath = urlPath.split('?')[0].replace(/\/+$/, '') || '/';
  const path = safeDecodeSlug(rawPath) || '/';

  // Combine products without duplicates
  const allProducts = mergeCatalogProducts(PRODUCTS, liveProducts);

  const orgSchema = generateOrganizationJsonLd();
  const webSiteSchema = generateWebSiteJsonLd();

  // 1. PRODUCT DETAIL PAGE: /products/:slug
  if (path.startsWith('/products/')) {
    const slug = path.replace('/products/', '').toLowerCase().trim();
    const product = slug ? (findProductBySlug(slug, allProducts) || findProductBySlug(slug, PRODUCTS)) : undefined;

    if (product) {
      const title = getProductSeoTitle(product);
      const description = getProductSeoDescription(product);
      const canonicalUrl = getProductCanonicalUrl(product);
      const brand = inferBrandFromProduct(product);
      const categorySlug = getCategoryCollectionSlug(product.category);
      const categoryInfo = SEO_CATEGORIES[categorySlug] || SEO_CATEGORIES['skincare'];
      const categoryName = categoryInfo ? categoryInfo.name : (product.category || 'Japanese Skincare');
      const hasBrandLink = Boolean(brand && brand.slug && SEO_BRANDS[brand.slug]);
      
      const productJsonLd = generateProductJsonLd(product);
      
      const breadcrumbs = [
        { name: 'Home', url: `${CANONICAL_SITE_URL}/` },
        { name: categoryName, url: `${CANONICAL_SITE_URL}/collections/${categorySlug}` },
        ...(hasBrandLink && brand ? [{ name: brand.name, url: `${CANONICAL_SITE_URL}/brands/${brand.slug}` }] : []),
        { name: product.title, url: canonicalUrl }
      ];
      const breadcrumbJsonLd = generateBreadcrumbJsonLd(breadcrumbs);

      const isInStock = (product.stock ?? 0) > 0 && !product.isComingSoon;
      const mainImage = product.image?.startsWith('http') 
        ? product.image 
        : `${CANONICAL_SITE_URL}${product.image?.startsWith('/') ? product.image : `/${product.image || 'products/keana-rice-mask.png'}`}`;

      const relatedProducts = allProducts
        .filter(p => p.id !== product.id && getCategoryCollectionSlug(p.category) === categorySlug)
        .slice(0, 4);

      const relevantGuides = Object.values(SEO_GUIDES).filter(g => 
        g.sections.some(s => (s.recommendedProductSlugs || []).some(rSlug => rSlug === product.id || (product.slug && rSlug === product.slug))) ||
        g.relatedCategorySlug === categorySlug ||
        (brand?.slug && g.relatedBrandSlugs?.includes(brand.slug))
      );

      const crawlerHtml = `
        <article class="seo-crawler-page product-page-seo" itemscope itemtype="https://schema.org/Product">
          <nav aria-label="Breadcrumb">
            <a href="/">Home</a> &gt; 
            <a href="/collections/${categorySlug}">${escapeHtml(categoryName)}</a>
            ${hasBrandLink && brand ? ` &gt; <a href="/brands/${brand.slug}">${escapeHtml(brand.name)}</a>` : ''} &gt; 
            <span>${escapeHtml(product.title)}</span>
          </nav>

          <h1 itemprop="name">${escapeHtml(product.title)}</h1>
          ${product.subtitle ? `<p class="product-subtitle">${escapeHtml(product.subtitle)}</p>` : ''}

          <div class="product-core-meta">
            <p>
              ${brand && brand.name ? `<strong>Brand:</strong> ${hasBrandLink ? `<a href="/brands/${brand.slug}">${escapeHtml(brand.name)}</a>` : `<span>${escapeHtml(brand.name)}</span>`} | ` : ''}
              <strong>Category:</strong> <a href="/collections/${categorySlug}">${escapeHtml(product.category || categoryName)}</a>
              ${product.volume ? ` | <strong>Size:</strong> <span>${escapeHtml(product.volume)}</span>` : ''} | 
              <strong>Origin:</strong> <span>Japan (Direct Japanese Import)</span>
            </p>
          </div>

          <div class="product-media">
            <img src="${escapeAttr(mainImage)}" alt="${escapeAttr(product.title)}" itemprop="image" loading="eager" />
          </div>

          <div class="product-purchase" itemprop="offers" itemscope itemtype="https://schema.org/Offer">
            <link itemprop="url" href="${escapeAttr(canonicalUrl)}" />
            <meta itemprop="priceCurrency" content="INR" />
            <meta itemprop="price" content="${product.price}" />
            <link itemprop="availability" href="${isInStock ? 'https://schema.org/InStock' : 'https://schema.org/OutOfStock'}" />
            <div class="product-price">
              <strong>Price:</strong> ₹${product.price} INR (Inclusive of all taxes)
              ${product.originalPrice && product.originalPrice > product.price ? ` <span class="product-mrp">(MRP: ₹${product.originalPrice})</span>` : ''}
            </div>
            <div class="product-status">
              <strong>Availability:</strong> ${isInStock ? 'In Stock — Available for online order in India' : 'Currently Out of Stock'}
            </div>
          </div>

          <section class="product-description" itemprop="description">
            <h2>Product Description</h2>
            <p>${escapeHtml(product.description || product.subtitle || `${product.title} imported directly from Japan.`)}</p>
          </section>

          ${product.benefits && product.benefits.length > 0 ? `
          <section class="product-benefits">
            <h2>Key Benefits</h2>
            <ul>
              ${product.benefits.map(b => `<li>${escapeHtml(b)}</li>`).join('')}
            </ul>
          </section>` : ''}

          ${product.keyActives && product.keyActives.length > 0 ? `
          <section class="product-actives">
            <h2>Key Ingredients &amp; Actives</h2>
            <ul>
              ${product.keyActives.map(a => `<li><strong>${escapeHtml(a.name)}</strong>${a.percentage ? ` (${escapeHtml(a.percentage)})` : ''}: ${escapeHtml(a.purpose)}</li>`).join('')}
            </ul>
          </section>` : ''}

          ${product.fullIngredients ? `
          <section class="product-ingredients">
            <h2>Full Ingredients (INCI)</h2>
            <p>${escapeHtml(product.fullIngredients)}</p>
          </section>` : ''}

          ${product.usageHowTo ? `
          <section class="product-usage">
            <h2>How to Use</h2>
            <p>${escapeHtml(product.usageHowTo)}</p>
          </section>` : ''}

          ${product.skinTypes && product.skinTypes.length > 0 && !product.skinTypes.includes('All') ? `
          <div class="product-skintypes">
            <strong>Suitable Skin Types:</strong> ${product.skinTypes.map(escapeHtml).join(', ')}
          </div>` : ''}

          ${product.skinConcerns && product.skinConcerns.length > 0 ? `
          <div class="product-concerns">
            <strong>Target Skin Concerns:</strong> ${product.skinConcerns.map(escapeHtml).join(', ')}
          </div>` : ''}

          ${product.routine ? `
          <div class="product-routine">
            <strong>Recommended Routine:</strong> ${escapeHtml(product.routine)}
          </div>` : ''}

          ${relatedProducts.length > 0 ? `
          <section class="related-products">
            <h2>More Japanese ${escapeHtml(categoryName)} Products</h2>
            <ul>
              ${relatedProducts.map(rp => `
                <li>
                  <a href="${getProductCanonicalUrl(rp)}">${escapeHtml(rp.title)}</a> - ₹${rp.price}
                </li>
              `).join('')}
            </ul>
          </section>` : ''}

          ${relevantGuides.length > 0 ? `
          <section class="product-guide-links">
            <h2>Helpful Japanese Skincare Guides</h2>
            <ul>
              ${relevantGuides.map(g => `
                <li>
                  <a href="/guides/${g.slug}">${escapeHtml(g.h1)}</a> – ${escapeHtml(g.excerpt)}
                </li>
              `).join('')}
            </ul>
          </section>` : ''}

          <footer class="product-footer-links">
            <p>
              Explore all <a href="/collections/${categorySlug}">${escapeHtml(categoryName)}</a> and genuine Japanese imports at <a href="/">Konichiwa Mart</a>.
              ${hasBrandLink && brand ? ` View more products from <a href="/brands/${brand.slug}">${escapeHtml(brand.name)}</a>.` : ''}
            </p>
          </footer>
        </article>
      `;

      return {
        title,
        description,
        canonicalUrl,
        ogImage: mainImage,
        ogType: 'product',
        jsonLd: [orgSchema, webSiteSchema, breadcrumbJsonLd, productJsonLd],
        h1: product.title,
        crawlerHtml,
        status: 200,
        productMeta: {
          retailerItemId: getProductCanonicalSlug(product),
          brand: (brand && brand.name) || product.brand || 'Konichiwa Mart',
          availability: isInStock ? 'in stock' : 'out of stock',
          condition: 'new',
          priceAmount: String(product.price || 0),
          priceCurrency: 'INR',
          category: product.category || categoryName || 'Japanese Skincare'
        }
      };
    }

    // Invalid / Nonexistent product slug -> return genuine 404
    return build404Payload(path, 'Product', slug);
  }

  // 2. CATEGORY / COLLECTION PAGE: /collections/:slug
  // 2. CATEGORY / COLLECTION PAGE: /collections/:slug
  if (path.startsWith('/collections/')) {
    const slug = path.replace('/collections/', '').toLowerCase().trim();
    const categoryInfo: SeoCategoryInfo | undefined = slug ? SEO_CATEGORIES[slug] : undefined;

    if (categoryInfo) {
      const canonicalUrl = `${CANONICAL_SITE_URL}/collections/${categoryInfo.slug}`;
      const matchingProducts = allProducts.filter(p => {
        if (!p) return false;
        const cat = (p.category || '').toLowerCase();
        if (slug === 'sunscreen') return cat.includes('sun') || p.title.toLowerCase().includes('spf');
        if (slug === 'face-wash') return cat.includes('clean') || cat.includes('wash') || p.title.toLowerCase().includes('whip');
        if (slug === 'toner') return cat.includes('tone') || cat.includes('lotion');
        if (slug === 'serum') return cat.includes('serum');
        if (slug === 'face-mask') return cat.includes('mask');
        if (slug === 'hair-care') return cat.includes('hair');
        if (slug === 'skincare' || slug === 'japanese-beauty-products') return true;
        return cat.includes(slug);
      });

      const breadcrumbs = [
        { name: 'Home', url: `${CANONICAL_SITE_URL}/` },
        { name: 'Collections', url: `${CANONICAL_SITE_URL}/#collection` },
        { name: categoryInfo.name, url: canonicalUrl }
      ];
      const breadcrumbJsonLd = generateBreadcrumbJsonLd(breadcrumbs);
      const collectionJsonLd = generateCollectionPageJsonLd(categoryInfo.name, categoryInfo.metaDescription, canonicalUrl, matchingProducts);

      const otherCategories = Object.values(SEO_CATEGORIES).filter(c => c.slug !== categoryInfo.slug);
      const categoryGuides = Object.values(SEO_GUIDES).filter(g => 
        (categoryInfo.relatedGuideSlugs && categoryInfo.relatedGuideSlugs.includes(g.slug)) ||
        g.relatedCategorySlug === categoryInfo.slug
      );

      const crawlerHtml = `
        <main class="seo-crawler-page collection-page-seo">
          <nav aria-label="Breadcrumb">
            <a href="/">Home</a> &gt; <span>${escapeHtml(categoryInfo.name)}</span>
          </nav>
          <h1>${escapeHtml(categoryInfo.h1)}</h1>
          <p class="category-intro">${escapeHtml(categoryInfo.introText)}</p>

          ${categoryInfo.relatedBrandSlugs && categoryInfo.relatedBrandSlugs.length > 0 ? `
          <section class="category-brands-nav">
            <h2>Featured Japanese Brands in this Collection</h2>
            <p>Explore authentic Japanese brands formulating genuine ${escapeHtml(categoryInfo.name)}:</p>
            <ul>
              ${categoryInfo.relatedBrandSlugs.map(bSlug => {
                const b = SEO_BRANDS[bSlug];
                return b ? `<li><a href="/brands/${b.slug}">${escapeHtml(b.name)}</a> – ${escapeHtml(b.h1)}</li>` : '';
              }).filter(Boolean).join('')}
            </ul>
          </section>` : ''}

          ${categoryGuides.length > 0 ? `
          <section class="category-guides-nav">
            <h2>Recommended Japanese Skincare Guides</h2>
            <p>Learn the proven techniques and routine steps for ${escapeHtml(categoryInfo.name)}:</p>
            <ul>
              ${categoryGuides.map(g => `<li><a href="/guides/${g.slug}">${escapeHtml(g.h1)}</a> (${escapeHtml(g.readTime)})</li>`).join('')}
            </ul>
          </section>` : ''}

          <div class="product-listing">
            <h2>Available ${escapeHtml(categoryInfo.name)} in India (${matchingProducts.length})</h2>
            ${matchingProducts.length > 0 ? `
            <ul>
              ${matchingProducts.filter(Boolean).map(p => `
                <li>
                  <a href="${getProductCanonicalUrl(p)}">${escapeHtml(p.title || '')}</a> - ₹${p.price}
                </li>
              `).join('')}
            </ul>` : `
            <p>Our upcoming Japanese shipment is currently restocking items in this collection. Explore other Japanese skincare essentials below.</p>`}
          </div>

          <section class="other-collections-nav">
            <h2>Explore Other Japanese Skincare Collections</h2>
            <ul>
              ${otherCategories.map(c => `<li><a href="/collections/${c.slug}">${escapeHtml(c.name)}</a></li>`).join('')}
            </ul>
          </section>
        </main>
      `;

      return {
        title: categoryInfo.title,
        description: categoryInfo.metaDescription,
        canonicalUrl,
        ogImage: `${CANONICAL_SITE_URL}/konichiwalaptopbackground.png`,
        ogType: 'website',
        jsonLd: [orgSchema, webSiteSchema, breadcrumbJsonLd, collectionJsonLd],
        h1: categoryInfo.h1,
        crawlerHtml,
        status: 200
      };
    }

    // Invalid / Nonexistent collection slug -> return genuine 404
    return build404Payload(path, 'Collection', slug);
  }

  // 3. BRAND LANDING PAGE: /brands/:slug
  if (path.startsWith('/brands/')) {
    const slug = path.replace('/brands/', '').toLowerCase().trim();
    const brandInfo: SeoBrandInfo | undefined = slug ? SEO_BRANDS[slug] : undefined;

    if (brandInfo) {
      const canonicalUrl = `${CANONICAL_SITE_URL}/brands/${brandInfo.slug}`;
      const matchingProducts = allProducts.filter(p => {
        if (!p) return false;
        const brand = inferBrandFromProduct(p);
        if (brand?.slug === slug) return true;
        if (brand?.name && brand.name.toLowerCase() === brandInfo.name.toLowerCase()) return true;
        const titleLower = (p.title || '').toLowerCase();
        if (titleLower.includes(brandInfo.name.toLowerCase())) return true;
        // Parent house brand umbrella queries
        if (slug === 'shiseido' && (titleLower.includes('fino') || titleLower.includes('tsubaki') || titleLower.includes('senka') || titleLower.includes('anessa'))) return true;
        if (slug === 'rohto' && (titleLower.includes('melano cc') || titleLower.includes('hada labo') || titleLower.includes('skin aqua'))) return true;
        return false;
      });

      const breadcrumbs = [
        { name: 'Home', url: `${CANONICAL_SITE_URL}/` },
        { name: 'Brands', url: `${CANONICAL_SITE_URL}/#collection` },
        { name: brandInfo.name, url: canonicalUrl }
      ];
      const breadcrumbJsonLd = generateBreadcrumbJsonLd(breadcrumbs);
      const collectionJsonLd = generateCollectionPageJsonLd(brandInfo.name, brandInfo.metaDescription, canonicalUrl, matchingProducts);

      const brandGuides = Object.values(SEO_GUIDES).filter(g => 
        (brandInfo.relatedGuideSlugs && brandInfo.relatedGuideSlugs.includes(g.slug)) ||
        (g.relatedBrandSlugs && g.relatedBrandSlugs.includes(brandInfo.slug))
      );

      const crawlerHtml = `
        <main class="seo-crawler-page brand-page-seo">
          <nav aria-label="Breadcrumb">
            <a href="/">Home</a> &gt; <span>${escapeHtml(brandInfo.name)}</span>
          </nav>
          <h1>${escapeHtml(brandInfo.h1)}</h1>
          <p class="brand-origin">Origin: ${escapeHtml(brandInfo.countryOfOrigin)} (${escapeHtml(brandInfo.japaneseName)}) ${brandInfo.foundingYear ? `• Est. ${escapeHtml(brandInfo.foundingYear)}` : ''}</p>
          <p class="brand-story">${escapeHtml(brandInfo.brandStory)}</p>

          ${brandInfo.relatedCategorySlugs && brandInfo.relatedCategorySlugs.length > 0 ? `
          <section class="brand-categories-nav">
            <h2>Explore ${escapeHtml(brandInfo.name)} by Category</h2>
            <ul>
              ${brandInfo.relatedCategorySlugs.map(cSlug => {
                const cat = SEO_CATEGORIES[cSlug];
                return cat ? `<li><a href="/collections/${cat.slug}">${escapeHtml(cat.name)}</a></li>` : '';
              }).filter(Boolean).join('')}
            </ul>
          </section>` : ''}

          ${brandGuides.length > 0 ? `
          <section class="brand-guides-nav">
            <h2>Japanese Skincare Guides Featuring ${escapeHtml(brandInfo.name)}</h2>
            <ul>
              ${brandGuides.map(g => `<li><a href="/guides/${g.slug}">${escapeHtml(g.h1)}</a> – ${escapeHtml(g.excerpt)}</li>`).join('')}
            </ul>
          </section>` : ''}

          <div class="product-listing">
            <h2>Authentic ${escapeHtml(brandInfo.name)} Products Available in India (${matchingProducts.length})</h2>
            ${matchingProducts.length > 0 ? `
            <ul>
              ${matchingProducts.filter(Boolean).map(p => `
                <li>
                  <a href="${getProductCanonicalUrl(p)}">${escapeHtml(p.title || '')}</a> - ₹${p.price}
                </li>
              `).join('')}
            </ul>` : `
            <div class="brand-restock-notice">
              <p>Fresh batches of authentic ${escapeHtml(brandInfo.name)} from Japan are currently en route or restocking. In the meantime, browse our popular Japanese skincare essentials below or visit our <a href="/collections/skincare">Skincare Collection</a>.</p>
              <ul>
                ${allProducts.slice(0, 6).map(p => `
                  <li>
                    <a href="${getProductCanonicalUrl(p)}">${escapeHtml(p.title || '')}</a> - ₹${p.price}
                  </li>
                `).join('')}
              </ul>
            </div>`}
          </div>

          <footer class="brand-footer-nav">
            <p>
              Explore all <a href="/collections/skincare">Japanese Skincare Collections</a> or learn about our direct Japanese sourcing on our <a href="/about">About Us</a> page.
            </p>
          </footer>
        </main>
      `;

      return {
        title: brandInfo.title,
        description: brandInfo.metaDescription,
        canonicalUrl,
        ogImage: `${CANONICAL_SITE_URL}/konichiwalaptopbackground.png`,
        ogType: 'website',
        jsonLd: [orgSchema, webSiteSchema, breadcrumbJsonLd, collectionJsonLd],
        h1: brandInfo.h1,
        crawlerHtml,
        status: 200
      };
    }

    // Invalid / Nonexistent brand slug -> return genuine 404
    return build404Payload(path, 'Brand', slug);
  }

  // 4. SKINCARE EDUCATIONAL GUIDES: /guides/:slug
  if (path.startsWith('/guides/')) {
    const slug = path.replace('/guides/', '').toLowerCase().trim();
    const guideInfo: SeoGuideInfo | undefined = slug ? SEO_GUIDES[slug] : undefined;

    if (guideInfo) {
      const canonicalUrl = `${CANONICAL_SITE_URL}/guides/${guideInfo.slug}`;
      const guideCategorySlug = guideInfo.relatedCategorySlug || 'skincare';
      const guideCategory = SEO_CATEGORIES[guideCategorySlug] || SEO_CATEGORIES['skincare'];
      const breadcrumbs = [
        { name: 'Home', url: `${CANONICAL_SITE_URL}/` },
        { name: guideCategory.name, url: `${CANONICAL_SITE_URL}/collections/${guideCategory.slug}` },
        { name: guideInfo.title, url: canonicalUrl }
      ];
      const breadcrumbJsonLd = generateBreadcrumbJsonLd(breadcrumbs);
      const guideJsonLd = generateGuideJsonLd(guideInfo);

      const guideRecommendedSlugs = new Set<string>();
      guideInfo.sections.forEach(s => {
        (s.recommendedProductSlugs || []).forEach(rSlug => guideRecommendedSlugs.add(rSlug.toLowerCase()));
      });
      const matchedProducts = allProducts.filter(p => {
        if (!p) return false;
        const pSlug = getProductCanonicalSlug(p).toLowerCase();
        const rawSlug = (p.slug || '').toLowerCase();
        const id = p.id.toLowerCase();
        return guideRecommendedSlugs.has(id) || guideRecommendedSlugs.has(pSlug) || guideRecommendedSlugs.has(rawSlug);
      });
      const otherGuides = Object.values(SEO_GUIDES).filter(g => g.slug !== guideInfo.slug);

      const crawlerHtml = `
        <article class="seo-crawler-page guide-page-seo" itemscope itemtype="https://schema.org/Article">
          <nav aria-label="Breadcrumb">
            <a href="/">Home</a> &gt; 
            <a href="/collections/${guideCategory.slug}">${escapeHtml(guideCategory.name)}</a> &gt; 
            <span>${escapeHtml(guideInfo.title)}</span>
          </nav>
          <h1 itemprop="headline">${escapeHtml(guideInfo.h1)}</h1>
          <p class="guide-meta">
            By <span itemprop="author">${escapeHtml(guideInfo.author)}</span> | 
            Updated: <time itemprop="dateModified">${escapeHtml(guideInfo.updatedDate)}</time> | 
            <span>${escapeHtml(guideInfo.readTime)}</span> | 
            Category: <a href="/collections/${guideCategory.slug}">${escapeHtml(guideCategory.name)}</a>
          </p>
          <p class="guide-excerpt" itemprop="description">${escapeHtml(guideInfo.excerpt)}</p>

          <div class="guide-sections">
            ${guideInfo.sections.map(s => `
              <section class="guide-section">
                <h2>${escapeHtml(s.heading)}</h2>
                <p>${escapeHtml(s.content)}</p>
              </section>
            `).join('')}
          </div>

          ${guideInfo.comparisonTable ? `
          <section class="guide-comparison-table">
            ${guideInfo.comparisonTable.caption ? `<h2>${escapeHtml(guideInfo.comparisonTable.caption)}</h2>` : ''}
            <table>
              <thead>
                <tr>
                  ${guideInfo.comparisonTable.headers.map(h => `<th>${escapeHtml(h)}</th>`).join('')}
                </tr>
              </thead>
              <tbody>
                ${guideInfo.comparisonTable.rows.map(row => `
                  <tr>
                    ${row.map(cell => `<td>${escapeHtml(cell)}</td>`).join('')}
                  </tr>
                `).join('')}
              </tbody>
            </table>
          </section>` : ''}

          ${matchedProducts.length > 0 ? `
          <section class="guide-recommended-products">
            <h2>Recommended Japanese Skincare Products in this Guide</h2>
            <p>Every product recommended in this guide is 100% authentic, imported directly from Japan, and stocked for fast delivery in India:</p>
            <ul>
              ${matchedProducts.map(p => {
                const brand = inferBrandFromProduct(p);
                const hasBrandLink = Boolean(brand?.slug && SEO_BRANDS[brand.slug]);
                return `
                  <li>
                    <strong><a href="${getProductCanonicalUrl(p)}">${escapeHtml(p.title)}</a></strong>
                    ${brand?.name ? ` by ${hasBrandLink && brand.slug ? `<a href="/brands/${brand.slug}">${escapeHtml(brand.name)}</a>` : escapeHtml(brand.name)}` : ''} 
                    – ₹${p.price} INR
                    ${p.volume ? ` (${escapeHtml(p.volume)})` : ''}
                  </li>
                `;
              }).join('')}
            </ul>
          </section>` : ''}

          <section class="guide-related-collections">
            <h2>Explore Related Japanese Skincare Collections</h2>
            <ul>
              <li><a href="/collections/${guideCategory.slug}">Shop All ${escapeHtml(guideCategory.name)}</a></li>
              ${guideInfo.relatedBrandSlugs && guideInfo.relatedBrandSlugs.length > 0 ? guideInfo.relatedBrandSlugs.map(bSlug => {
                const b = SEO_BRANDS[bSlug];
                return b ? `<li><a href="/brands/${b.slug}">Explore ${escapeHtml(b.name)} Products</a></li>` : '';
              }).filter(Boolean).join('') : ''}
            </ul>
          </section>

          <section class="other-guides-nav">
            <h2>More Japanese Skincare &amp; Beauty Guides</h2>
            <ul>
              ${otherGuides.map(og => `<li><a href="/guides/${og.slug}">${escapeHtml(og.h1)}</a></li>`).join('')}
            </ul>
          </section>

          <footer class="guide-footer-links">
            <p>
              Return to <a href="/">Konichiwa Mart Storefront</a> or browse all authentic <a href="/collections/skincare">Japanese Skincare Collections</a>.
            </p>
          </footer>
        </article>
      `;

      return {
        title: guideInfo.title,
        description: guideInfo.metaDescription,
        canonicalUrl,
        ogImage: `${CANONICAL_SITE_URL}/konichiwalaptopbackground.png`,
        ogType: 'article',
        jsonLd: [orgSchema, webSiteSchema, breadcrumbJsonLd, guideJsonLd],
        h1: guideInfo.h1,
        crawlerHtml,
        status: 200
      };
    }

    // Invalid / Nonexistent guide slug -> return genuine 404
    return build404Payload(path, 'Guide', slug);
  }

  // 5. ABOUT US PAGE: /about
  if (path === '/about') {
    return {
      title: 'About Konichiwa Mart | Authentic Japanese Skincare Dispensary India',
      description: 'Learn about Konichiwa Mart: Direct Japanese imports of authentic Japanese skincare, sunscreens, and cosmetics. Zero middlemen, genuine expiration batches & express India delivery.',
      canonicalUrl: `${CANONICAL_SITE_URL}/about`,
      ogImage: `${CANONICAL_SITE_URL}/konichiwalaptopbackground.png`,
      ogType: 'website',
      jsonLd: [orgSchema, webSiteSchema],
      h1: 'About Konichiwa Mart – Direct Japanese Skincare Dispensary',
      crawlerHtml: `
        <main class="seo-crawler-page">
          <h1>About Konichiwa Mart</h1>
          <p>Konichiwa Mart is India's premier boutique dispensary for 100% authentic Japanese beauty (J-Beauty) and skincare essentials imported directly from Japan.</p>
        </main>
      `,
      status: 200
    };
  }

  // 5b. REFUND & RETURN POLICY PAGES
  if (path === '/return-policy' || path === '/refund-policy' || path === '/cancellation-policy' || path === '/shipping-policy') {
    return {
      title: 'Refund, Return & Cancellation Policy | Konichiwa Mart',
      description: 'Read Konichiwa Mart 100% transparent 7-day return policy, instant 3-5 day refund processing timeline, and order cancellation terms across India.',
      canonicalUrl: `${CANONICAL_SITE_URL}/return-policy`,
      ogImage: `${CANONICAL_SITE_URL}/konichiwalaptopbackground.png`,
      ogType: 'website',
      jsonLd: [orgSchema, webSiteSchema],
      h1: 'Refund, Return & Cancellation Policy',
      crawlerHtml: `
        <main class="seo-crawler-page">
          <h1>Refund, Return & Cancellation Policy - Konichiwa Mart</h1>
          <p>We accept return requests within 7 days from delivery for damaged, defective, or incorrect items. Approved refunds are credited back to the original payment method within 3 to 5 business days. Orders can be cancelled prior to courier dispatch for a 100% full refund.</p>
        </main>
      `,
      status: 200
    };
  }

  // 6. DEFAULT HOMEPAGE: /
  const homeTitle = 'Konichiwa Mart (KonichiwaMart) | Buy Authentic Japanese Beauty Products in India';
  const homeDesc = 'Shop 100% authentic Japanese beauty products & Japanese skincare in India at Konichiwa Mart (KonichiwaMart). Direct Japan imports of Shiseido Fino, Tsubaki, Senka, Bioré UV, Hada Labo & Melano CC with fast Mumbai dispatch.';
  const homeCanonical = `${CANONICAL_SITE_URL}/`;

  const homeCrawlerHtml = `
    <main class="seo-crawler-page">
      <h1>Konichiwa Mart (KonichiwaMart) – Buy Authentic Japanese Beauty Products in India</h1>
      <p>Konichiwa Mart is India’s independent Mumbai-based Japanese beauty dispensary for 100% authentic Japanese beauty products, J-Beauty skincare, sunscreens, hair masks, cleansers, and cosmetics imported directly from Japan.</p>

      <section class="seo-collections-nav">
        <h2>Shop Japanese Beauty Products by Collection</h2>
        <ul>
          <li><a href="/collections/japanese-beauty-products">All Authentic Japanese Beauty Products in India</a></li>
          <li><a href="/collections/sunscreen">Authentic Japanese Sunscreens (SPF50+ PA++++)</a></li>
          <li><a href="/collections/face-wash">Japanese Cleansers & Face Washes (Micro-Dense Foam)</a></li>
          <li><a href="/collections/toner">Hydrating Toners & Conditioning Lotions (Hyaluronic Acid & Vit C)</a></li>
          <li><a href="/collections/serum">Japanese Serums & Fresh Micro-Capsules</a></li>
          <li><a href="/collections/face-mask">Japanese Sheet Masks (100% Domestic Rice & Laser Delivery)</a></li>
          <li><a href="/collections/hair-care">Japanese Hair Masks & Deep Treatments (Fino, Tsubaki &amp; &amp;honey)</a></li>
        </ul>
      </section>

      <section class="seo-brands-nav">
        <h2>Authentic Japanese Beauty Brands</h2>
        <ul>
          <li><a href="/brands/senka">Senka by Shiseido</a></li>
          <li><a href="/brands/biore">Bioré UV & Skincare</a></li>
          <li><a href="/brands/hada-labo">Hada Labo Rohto</a></li>
          <li><a href="/brands/melano-cc">Melano CC Vitamin C</a></li>
          <li><a href="/brands/fino">Fino Premium Touch</a></li>
          <li><a href="/brands/honey">&amp;honey Organic Moisture</a></li>
          <li><a href="/brands/keana-nadeshiko">Keana Nadeshiko Rice Care</a></li>
          <li><a href="/brands/quality-1st">Quality 1st Derma Laser</a></li>
          <li><a href="/brands/lululun">LuLuLun Daily Face Masks</a></li>
          <li><a href="/brands/capsule-serum">Capsule Serum Japan</a></li>
          <li><a href="/brands/kose">Kosé Cosmeport</a></li>
          <li><a href="/brands/tsubaki">Tsubaki by Shiseido</a></li>
          <li><a href="/brands/shiseido">Shiseido Heritage</a></li>
          <li><a href="/brands/rohto">Rohto Pharmaceutical</a></li>
        </ul>
      </section>

      <section class="seo-guides-nav">
        <h2>Japanese Beauty &amp; Skincare Guides for India</h2>
        <ul>
          ${Object.values(SEO_GUIDES).map(g => `<li><a href="/guides/${g.slug}">${escapeHtml(g.h1)}</a> – ${escapeHtml(g.excerpt)}</li>`).join('')}
        </ul>
      </section>

      <section class="seo-products-nav">
        <h2>Featured Japanese Beauty Products in India</h2>
        <ul>
          ${allProducts.filter(Boolean).map(p => `
            <li>
              <a href="${getProductCanonicalUrl(p)}">${escapeHtml(p.title || '')}</a> - ₹${p.price}
            </li>
          `).join('')}
        </ul>
      </section>

      <section class="seo-faq-section">
        <h2>Frequently Asked Questions About Konichiwa Mart &amp; Japanese Beauty Products</h2>
        ${HOMEPAGE_FAQS.map(faq => `
          <div>
            <h3>${escapeHtml(faq.question)}</h3>
            <p>${escapeHtml(faq.answer)}</p>
          </div>
        `).join('')}
      </section>
    </main>
  `;

  const homeCollectionJsonLd = generateCollectionPageJsonLd(
    homeTitle,
    homeDesc,
    homeCanonical,
    allProducts.filter(Boolean).slice(0, 24)
  );
  const homeFaqJsonLd = generateFaqPageJsonLd(HOMEPAGE_FAQS);

  return {
    title: homeTitle,
    description: homeDesc,
    canonicalUrl: homeCanonical,
    ogImage: `${CANONICAL_SITE_URL}/konichiwalaptopbackground.png`,
    ogType: 'website',
    jsonLd: [orgSchema, webSiteSchema, homeCollectionJsonLd, homeFaqJsonLd],
    h1: 'Konichiwa Mart (KonichiwaMart) – Buy Authentic Japanese Beauty Products in India',
    crawlerHtml: homeCrawlerHtml,
    status: 200
  };
}

/**
 * Injects SEO metadata, OpenGraph tags, JSON-LD schema, and semantic crawler HTML into raw HTML string
 */
export function injectSeoIntoHtml(html: string, urlPath: string, liveProducts: Product[] = []): { html: string; status: number } {
  const seo = resolveSeoPayload(urlPath, liveProducts);

  let modified = html;

  // 1. Replace <title>
  modified = modified.replace(/<title>.*?<\/title>/is, `<title>${escapeHtml(seo.title)}</title>`);

  // 2. Replace meta description
  modified = modified.replace(
    /<meta\s+name=["']description["']\s+content=["'].*?["']\s*\/?>/is,
    `<meta name="description" content="${escapeAttr(seo.description)}" />`
  );

  // 3. Replace or remove canonical link (404s must NOT have canonical pointing to homepage)
  if (seo.canonicalUrl) {
    modified = modified.replace(
      /<link\s+rel=["']canonical["']\s+href=["'].*?["']\s*\/?>/is,
      `<link rel="canonical" href="${escapeAttr(seo.canonicalUrl)}" />`
    );
  } else {
    modified = modified.replace(
      /\s*<link\s+rel=["']canonical["']\s+href=["'].*?["']\s*\/?>/is,
      ''
    );
  }

  // 4. Replace OpenGraph Tags
  modified = modified.replace(
    /<meta\s+property=["']og:title["']\s+content=["'].*?["']\s*\/?>/is,
    `<meta property="og:title" content="${escapeAttr(seo.title)}" />`
  );
  modified = modified.replace(
    /<meta\s+property=["']og:description["']\s+content=["'].*?["']\s*\/?>/is,
    `<meta property="og:description" content="${escapeAttr(seo.description)}" />`
  );
  if (seo.canonicalUrl) {
    modified = modified.replace(
      /<meta\s+property=["']og:url["']\s+content=["'].*?["']\s*\/?>/is,
      `<meta property="og:url" content="${escapeAttr(seo.canonicalUrl)}" />`
    );
  } else {
    modified = modified.replace(
      /\s*<meta\s+property=["']og:url["']\s+content=["'].*?["']\s*\/?>/is,
      ''
    );
  }
  modified = modified.replace(
    /<meta\s+property=["']og:image["']\s+content=["'].*?["']\s*\/?>/is,
    `<meta property="og:image" content="${escapeAttr(seo.ogImage)}" />`
  );
  modified = modified.replace(
    /<meta\s+property=["']og:type["']\s+content=["'].*?["']\s*\/?>/is,
    `<meta property="og:type" content="${escapeAttr(seo.ogType)}" />`
  );

  // 4b. Inject Meta Commerce Manager OpenGraph Product Microdata tags when ogType === 'product'
  modified = modified.replace(/\s*<meta\s+property=["']product:[^"']+["']\s+content=["'][^"']*["']\s*\/?>/gi, '');
  if (seo.productMeta) {
    const productOgTags = [
      `    <meta property="product:retailer_item_id" content="${escapeAttr(seo.productMeta.retailerItemId)}" />`,
      `    <meta property="product:brand" content="${escapeAttr(seo.productMeta.brand)}" />`,
      `    <meta property="product:availability" content="${escapeAttr(seo.productMeta.availability)}" />`,
      `    <meta property="product:condition" content="${escapeAttr(seo.productMeta.condition)}" />`,
      `    <meta property="product:price:amount" content="${escapeAttr(seo.productMeta.priceAmount)}" />`,
      `    <meta property="product:price:currency" content="${escapeAttr(seo.productMeta.priceCurrency)}" />`,
      `    <meta property="product:category" content="${escapeAttr(seo.productMeta.category)}" />`
    ].join('\n');
    modified = modified.replace(
      /(<meta\s+property=["']og:type["']\s+content=["'].*?["']\s*\/?>)/is,
      `$1\n${productOgTags}`
    );
  }

  // 5. Replace Twitter Cards
  modified = modified.replace(
    /<meta\s+name=["']twitter:title["']\s+content=["'].*?["']\s*\/?>/is,
    `<meta name="twitter:title" content="${escapeAttr(seo.title)}" />`
  );
  modified = modified.replace(
    /<meta\s+name=["']twitter:description["']\s+content=["'].*?["']\s*\/?>/is,
    `<meta name="twitter:description" content="${escapeAttr(seo.description)}" />`
  );
  modified = modified.replace(
    /<meta\s+name=["']twitter:image["']\s+content=["'].*?["']\s*\/?>/is,
    `<meta name="twitter:image" content="${escapeAttr(seo.ogImage)}" />`
  );

  // 6. Replace Schema.org JSON-LD in head (Omit completely on 404s)
  if (seo.jsonLd && seo.jsonLd.length > 0) {
    const jsonLdScript = `
      <!-- Comprehensive Schema.org Structured Data (Organization, WebSite, Breadcrumbs & Product) -->
      <script type="application/ld+json">
      ${JSON.stringify({ '@context': 'https://schema.org', '@graph': seo.jsonLd }, null, 2)}
      </script>
    `;
    modified = modified.replace(
      /<script\s+type=["']application\/ld\+json["']>.*?<\/script>/is,
      jsonLdScript.trim()
    );
  } else {
    modified = modified.replace(
      /\s*<script\s+type=["']application\/ld\+json["']>.*?<\/script>/is,
      ''
    );
  }

  // 7. Inject explicit robots directive (noindex, follow on 404; index, follow, max-image-preview:large on 200)
  const robotsContent = seo.status === 404
    ? 'noindex, follow'
    : 'index, follow, max-image-preview:large, max-snippet:-1, max-video-preview:-1';

  if (/<meta\s+name=["']robots["']/i.test(modified)) {
    modified = modified.replace(/<meta\s+name=["']robots["'].*?\/?>/is, `<meta name="robots" content="${robotsContent}" />`);
  } else {
    modified = modified.replace('</head>', `    <meta name="robots" content="${robotsContent}" />\n  </head>`);
  }

  // 8. Inject crawler-accessible HTML inside <div id="root">
  // Works whether Vite places <script type="module"> in <head> (production build) or after #root (dev)
  if (seo.crawlerHtml) {
    if (/<div id=["']root["']>\s*<\/div>/i.test(modified)) {
      modified = modified.replace(
        /<div id=["']root["']>\s*<\/div>/i,
        `<div id="root">${seo.crawlerHtml}</div>`
      );
    } else {
      modified = modified.replace(
        /<div id=["']root["']>[\s\S]*?<\/div>\s*(?=<script\s+type=["']module["']|<\/body>)/i,
        `<div id="root">${seo.crawlerHtml}</div>\n  `
      );
    }
  }

  return { html: modified, status: seo.status };
}

function escapeHtml(str: string): string {
  return str.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function escapeAttr(str: string): string {
  return str.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
