import { readProducts, readSetting } from '../../catalogueRead.mjs';
import { generateMetaFeedXml, type ProductFeedInput } from '../../src/lib/metaFeedGenerator.js';
// In-memory feed cache for edge / serverless instances (TTL: 60 seconds for near real-time live data)
let cachedFeed: { xml: string; stats: any; timestamp: number } | null = null;
const CACHE_TTL_MS = 60 * 1000;

export default async function handler(req: any, res: any) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    return res.status(405).json({ error: 'Method Not Allowed' });
  }

  const startTime = Date.now();
  const forceRefresh = req.query?.force === 'true' || req.query?.refresh === 'true';

  try {
    const now = Date.now();
    let feedXml: string;
    let feedStats: any;

    if (!forceRefresh && cachedFeed && (now - cachedFeed.timestamp < CACHE_TTL_MS)) {
      feedXml = cachedFeed.xml;
      feedStats = { ...cachedFeed.stats, cached: true, cacheAgeSeconds: Math.round((now - cachedFeed.timestamp) / 1000) };
    } else {
      // Supabase is the only catalogue source (catalogueRead.mjs). The
      // settings read may fail on its own: a feed without custom category
      // mappings is still valid, exactly as it was under Firestore.
      const [rawProducts, catData] = await Promise.all([
        readProducts(),
        readSetting('categoriesConfig').catch((err: unknown) => {
          console.warn('[META-CATALOG-FEED] categoriesConfig unavailable, using default mappings:', err instanceof Error ? err.message : err);
          return {} as Record<string, any>;
        }),
      ]);

      // catalogueRead hands back the camelCase product shape the generator was
      // written against; this asserts it rather than checking it, the same
      // trust server.ts places in this data.
      const products = rawProducts as unknown as ProductFeedInput[];
      const customMappings = (catData as Record<string, any>).metaCategoryMapping || {};

      const result = generateMetaFeedXml(products, {
        baseUrl: 'https://www.freshnlocal.co',
        brandName: 'Fresh N Local',
        currency: 'INR',
        feedTitle: 'Fresh N Local Meta Commerce Product Catalog',
        feedDescription: 'Real-time automated product catalog data feed for Meta Business Suite and Commerce Manager.',
        metaCategoryMapping: customMappings
      });

      feedXml = result.xml;
      feedStats = { ...result.stats, cached: false };

      // Update cache
      cachedFeed = {
        xml: feedXml,
        stats: feedStats,
        timestamp: now
      };
    }

    // Diagnostics mode if requested: ?diagnostics=true or ?format=json
    if (req.query?.diagnostics === 'true' || req.query?.format === 'json') {
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      return res.status(200).json({
        success: true,
        endpoint: 'https://www.freshnlocal.co/api/meta/catalog-feed.xml',
        executionTimeMs: Date.now() - startTime,
        feedStats
      });
    }

    // Standard Meta RSS 2.0 XML Feed Response
    res.setHeader('Content-Type', 'application/xml; charset=utf-8');
    res.setHeader('Cache-Control', 'public, max-age=60, s-maxage=120, stale-while-revalidate=300');
    res.setHeader('X-Catalog-Total-Items', String(feedStats.totalFeedItems));
    res.setHeader('X-Catalog-Active-Products', String(feedStats.activeIncludedProducts));
    res.setHeader('X-Catalog-Variants', String(feedStats.totalVariantsIncluded));

    if (req.method === 'HEAD') {
      return res.status(200).end();
    }

    return res.status(200).send(feedXml);
  } catch (error: any) {
    console.error('[META-CATALOG-FEED-ERROR]', error);
    res.setHeader('Content-Type', 'application/xml; charset=utf-8');
    return res.status(500).send(`<?xml version="1.0" encoding="UTF-8"?>
<rss xmlns:g="http://base.google.com/ns/1.0" version="2.0">
  <channel>
    <title>Fresh N Local Product Catalog Feed (Error)</title>
    <link>https://www.freshnlocal.co</link>
    <description>Catalog feed generation error: ${error?.message || 'Internal Server Error'}</description>
  </channel>
</rss>`);
  }
}
