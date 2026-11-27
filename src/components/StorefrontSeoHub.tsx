import React, { useState } from 'react';
import { ChevronDown, ArrowRight } from 'lucide-react';
import { HOMEPAGE_FAQS, SEO_GUIDES, SEO_CATEGORIES, SEO_BRANDS } from '../data/seoContent';

interface StorefrontSeoHubProps {
  onNavigateCategory: (slug: string) => void;
  onNavigateBrand: (slug: string) => void;
  onNavigateGuide: (slug: string) => void;
}

const FEATURED_GUIDE_SLUGS = [
  'fino-vs-tsubaki-hair-mask-india',
  'buy-authentic-japanese-beauty-products-india',
  'j-beauty-vs-k-beauty-indian-skin',
];

const FEATURED_BRAND_SLUGS = [
  'shiseido',
  'fino',
  'tsubaki',
  'senka',
  'biore',
  'hada-labo',
  'melano-cc',
  'keana-nadeshiko',
  'lululun',
  'honey',
  'quality-1st',
  'kose',
];

export const StorefrontSeoHub: React.FC<StorefrontSeoHubProps> = ({
  onNavigateCategory,
  onNavigateBrand,
  onNavigateGuide,
}) => {
  const [openFaqIndex, setOpenFaqIndex] = useState<number | null>(0);

  const featuredGuides = FEATURED_GUIDE_SLUGS
    .map((slug) => SEO_GUIDES[slug])
    .filter(Boolean);

  const featuredBrands = FEATURED_BRAND_SLUGS
    .map((slug) => SEO_BRANDS[slug])
    .filter(Boolean);

  const handleLinkClick = (e: React.MouseEvent, callback: () => void) => {
    if (!e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey) {
      e.preventDefault();
      callback();
    }
  };

  return (
    <section
      aria-labelledby="jbeauty-editorial-heading"
      className="relative z-10 border-t border-rose-200/60 dark:border-zinc-800/90 bg-white/85 dark:bg-zinc-950/90 transition-colors"
    >
      <div className="max-w-7xl mx-auto px-4 sm:px-6 md:px-8 py-14 sm:py-20 space-y-16 text-left">
        {/* 1. Editorial J-Beauty Authority & Entity Overview */}
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-8 lg:gap-12 items-start">
          <div className="lg:col-span-5 space-y-3">
            <p className="text-xs font-medium text-pink-700 dark:text-pink-400">
              Konichiwa Mart · Mumbai, India
            </p>
            <h2
              id="jbeauty-editorial-heading"
              className="font-serif text-3xl sm:text-4xl font-semibold tracking-tight text-slate-900 dark:text-zinc-50 leading-tight [text-wrap:balance]"
            >
              Authentic Japanese Beauty Products in India
            </h2>
            <div className="pt-2">
              <a
                href="/collections/japanese-beauty-products"
                onClick={(e) => handleLinkClick(e, () => onNavigateCategory('japanese-beauty-products'))}
                className="inline-flex items-center gap-2 text-sm font-semibold text-pink-700 dark:text-pink-400 hover:text-pink-600 dark:hover:text-pink-300 underline-offset-4 hover:underline transition-colors"
              >
                <span>Browse all Japanese beauty products</span>
                <ArrowRight className="w-4 h-4" />
              </a>
            </div>
          </div>

          <div className="lg:col-span-7 space-y-4 text-[15px] leading-relaxed text-slate-600 dark:text-zinc-300">
            <p>
              <strong className="font-semibold text-slate-900 dark:text-zinc-100">Konichiwa Mart (KonichiwaMart)</strong>{' '}
              is an independent Mumbai-based Japanese beauty dispensary bringing genuine domestic Japan-market skincare,
              haircare, and cosmetics directly to shoppers across India. From water-light{' '}
              <a
                href="/collections/sunscreen"
                onClick={(e) => handleLinkClick(e, () => onNavigateCategory('sunscreen'))}
                className="text-slate-900 dark:text-zinc-100 underline decoration-pink-400/60 underline-offset-4 hover:text-pink-700 dark:hover:text-pink-400 transition-colors"
              >
                Japanese SPF50+ PA++++ sunscreens
              </a>{' '}
              with zero white cast to micro-dense{' '}
              <a
                href="/collections/face-wash"
                onClick={(e) => handleLinkClick(e, () => onNavigateCategory('face-wash'))}
                className="text-slate-900 dark:text-zinc-100 underline decoration-pink-400/60 underline-offset-4 hover:text-pink-700 dark:hover:text-pink-400 transition-colors"
              >
                Senka facial cleansers
              </a>
              ,{' '}
              <a
                href="/collections/hair-care"
                onClick={(e) => handleLinkClick(e, () => onNavigateCategory('hair-care'))}
                className="text-slate-900 dark:text-zinc-100 underline decoration-pink-400/60 underline-offset-4 hover:text-pink-700 dark:hover:text-pink-400 transition-colors"
              >
                Shiseido Fino and Tsubaki hair masks
              </a>
              , and{' '}
              <a
                href="/collections/face-mask"
                onClick={(e) => handleLinkClick(e, () => onNavigateCategory('face-mask'))}
                className="text-slate-900 dark:text-zinc-100 underline decoration-pink-400/60 underline-offset-4 hover:text-pink-700 dark:hover:text-pink-400 transition-colors"
              >
                Japanese rice sheet masks
              </a>
              , every batch is sourced directly from Japan with intact manufacturer seals.
            </p>
            <p>
              Orders dispatch from our Andheri East, Mumbai fulfillment desk with tracked pan-India courier delivery in 5–7
              business days (₹150 standard shipping below ₹1,500 and free shipping at ₹1,500 or above) backed by a clear
              7-day buyer protection policy.
            </p>

            {/* Clean Crawlable Brand Directory */}
            <div className="pt-3 border-t border-slate-200/80 dark:border-zinc-800">
              <p className="text-xs font-medium text-slate-500 dark:text-zinc-400 mb-2">
                Shop authentic Japanese brands
              </p>
              <nav aria-label="Japanese Beauty Brands" className="flex flex-wrap items-center gap-x-3 gap-y-1.5 text-sm">
                {featuredBrands.map((brand, idx) => (
                  <React.Fragment key={brand.slug}>
                    <a
                      href={`/brands/${brand.slug}`}
                      onClick={(e) => handleLinkClick(e, () => onNavigateBrand(brand.slug))}
                      className="text-slate-700 dark:text-zinc-300 hover:text-pink-700 dark:hover:text-pink-400 hover:underline underline-offset-4 transition-colors whitespace-nowrap"
                    >
                      {brand.name}
                    </a>
                    {idx < featuredBrands.length - 1 && (
                      <span aria-hidden="true" className="text-slate-300 dark:text-zinc-700">·</span>
                    )}
                  </React.Fragment>
                ))}
              </nav>
            </div>
          </div>
        </div>

        {/* 2. High-Intent J-Beauty Comparison & Buying Guides */}
        <div className="pt-12 border-t border-slate-200/80 dark:border-zinc-800 space-y-6">
          <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-3">
            <div className="space-y-1">
              <p className="text-xs font-medium text-slate-500 dark:text-zinc-400">
                J-Beauty Journal · Buying &amp; Comparison Guides
              </p>
              <h3 className="font-serif text-2xl sm:text-3xl font-semibold text-slate-900 dark:text-zinc-50 [text-wrap:balance]">
                Choosing the Right Japanese Skincare &amp; Haircare for India
              </h3>
            </div>
            <a
              href="/collections/japanese-beauty-products"
              onClick={(e) => handleLinkClick(e, () => onNavigateCategory('japanese-beauty-products'))}
              className="text-xs font-semibold text-pink-700 dark:text-pink-400 hover:underline underline-offset-4 whitespace-nowrap"
            >
              View {SEO_CATEGORIES['japanese-beauty-products']?.name || 'All J-Beauty'}
            </a>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-3 gap-6">
            {featuredGuides.map((guide) => (
              <a
                key={guide.slug}
                href={`/guides/${guide.slug}`}
                onClick={(e) => handleLinkClick(e, () => onNavigateGuide(guide.slug))}
                className="group flex flex-col justify-between p-6 rounded-2xl bg-[#FAF0F2]/55 dark:bg-zinc-900/75 border border-rose-200/60 dark:border-zinc-800 hover:border-pink-400/70 dark:hover:border-pink-500/50 transition-colors"
              >
                <div className="space-y-2.5">
                  <div className="flex items-center gap-2 text-xs text-slate-500 dark:text-zinc-400">
                    <span>{guide.category}</span>
                    <span aria-hidden="true">·</span>
                    <span>{guide.readTime}</span>
                  </div>
                  <h4 className="font-serif text-lg font-semibold text-slate-900 dark:text-zinc-50 group-hover:text-pink-700 dark:group-hover:text-pink-400 transition-colors leading-snug">
                    {guide.h1}
                  </h4>
                  <p className="text-sm text-slate-600 dark:text-zinc-400 leading-relaxed line-clamp-3">
                    {guide.excerpt}
                  </p>
                </div>
                <span className="mt-5 inline-flex items-center gap-1.5 text-xs font-semibold text-pink-700 dark:text-pink-400">
                  <span>Read guide</span>
                  <ArrowRight className="w-3.5 h-3.5 transition-transform duration-150 group-hover:translate-x-0.5" />
                </span>
              </a>
            ))}
          </div>
        </div>

        {/* 3. Interactive Storefront FAQs (Synced 1:1 with FAQPage JSON-LD) */}
        <div className="pt-12 border-t border-slate-200/80 dark:border-zinc-800 grid grid-cols-1 lg:grid-cols-12 gap-8 lg:gap-12">
          <div className="lg:col-span-4 space-y-2">
            <p className="text-xs font-medium text-slate-500 dark:text-zinc-400">
              Customer Questions
            </p>
            <h3 className="font-serif text-2xl sm:text-3xl font-semibold text-slate-900 dark:text-zinc-50 [text-wrap:balance]">
              Frequently Asked Questions
            </h3>
            <p className="text-sm text-slate-600 dark:text-zinc-400 leading-relaxed">
              Clear answers on batch code authenticity, Mumbai dispatch, shipping thresholds, and choosing Japanese beauty products for Indian weather.
            </p>
          </div>

          <div className="lg:col-span-8 divide-y divide-slate-200/80 dark:divide-zinc-800 border-y border-slate-200/80 dark:border-zinc-800">
            {HOMEPAGE_FAQS.map((faq, idx) => {
              const isOpen = openFaqIndex === idx;
              return (
                <div key={idx} className="py-4">
                  <button
                    type="button"
                    aria-expanded={isOpen}
                    onClick={() => setOpenFaqIndex(isOpen ? null : idx)}
                    className="w-full flex items-center justify-between gap-4 text-left py-1 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-pink-500 rounded-md"
                  >
                    <span className="text-[15px] font-semibold text-slate-900 dark:text-zinc-100 leading-snug">
                      {faq.question}
                    </span>
                    <ChevronDown
                      className={`w-4 h-4 shrink-0 text-slate-500 dark:text-zinc-400 transition-transform duration-200 ${
                        isOpen ? 'rotate-180 text-pink-600 dark:text-pink-400' : ''
                      }`}
                    />
                  </button>
                  {isOpen && (
                    <p className="pt-2.5 pr-6 text-sm leading-relaxed text-slate-600 dark:text-zinc-300">
                      {faq.answer}
                    </p>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      </div>
    </section>
  );
};
