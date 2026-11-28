import { create } from 'zustand';
import { Product } from './useCart';
import { cacheManager, trackSupabaseRead } from '../lib/cacheManager';
import { idb } from '../lib/indexedDB';
import { fetchCatalogue } from '../lib/catalogue';

interface ProductsState {
  products: Product[];
  lastFetched: number;
  loading: boolean;
  loadingNext: boolean;
  hasMore: boolean;
  error: string | null;
  hydrateFromIDB: () => Promise<void>;
  fetchProducts: (categoryOrForce?: string | boolean, force?: boolean) => Promise<void>;
  fetchNextProducts: () => Promise<void>;
  performActualFetch: (isSilent: boolean) => Promise<void>;
}


const loadLocalStorageProducts = (): { products: Product[]; lastFetched: number } => {
  if (typeof window === 'undefined') {
    return { products: [], lastFetched: 0 };
  }
  try {
    const products = cacheManager.get<Product[]>('products_v6', true) || [];
    const lastFetched = cacheManager.get<number>('products_last_fetched_v4', true) || 0;
    return { products, lastFetched };
  } catch {
    return { products: [], lastFetched: 0 };
  }
};

const deduplicateProducts = (list: Product[]): Product[] => {
  const seen = new Set<string>();
  return list.filter(p => {
    if (!p || !p.id) return false;
    if (seen.has(p.id)) return false;
    seen.add(p.id);
    return true;
  });
};

const offline = loadLocalStorageProducts();
offline.products = deduplicateProducts(offline.products);

export const useProducts = create<ProductsState>((set, get) => ({
  products: offline.products,
  lastFetched: offline.lastFetched,
  loading: false,
  loadingNext: false,
  hasMore: true,
  error: null,

  hydrateFromIDB: async () => {
    try {
      let dbProducts = await idb.get<Product[]>('products_v6');
      let dbLastFetched = await idb.get<number>('products_last_fetched_v4');
      
      // Fallback to localStorage if IndexedDB is blocked or empty
      if (!dbProducts || dbProducts.length === 0) {
        dbProducts = cacheManager.get<Product[]>('products_v6', true) || [];
        dbLastFetched = cacheManager.get<number>('products_last_fetched_v4', true) || 0;
      }

      if (dbProducts && dbProducts.length > 0) {
        set({
          products: deduplicateProducts(dbProducts),
          lastFetched: dbLastFetched || Date.now()
        });
      }
    } catch (err) {
      console.warn("Hydration from IndexedDB failed:", err);
    }
  },

  fetchProducts: async (categoryOrForce = false, forceParam = false) => {
    const force = typeof categoryOrForce === 'boolean' ? categoryOrForce : !!forceParam;
    const { products, lastFetched, loading } = get();
    if (loading) return; // Prevent concurrent requests

    const needsFetch = force || (Date.now() - lastFetched) >= 5 * 60 * 1000 || products.length === 0;
    if (!needsFetch && !force && products.length > 0) {
      // Do a silent background refresh to keep it fresh without blocking the UI
      get().performActualFetch(true);
      return;
    }
    
    if (!needsFetch) return;

    // Blocking fetch
    await get().performActualFetch(false);
  },
  performActualFetch: async (isSilent: boolean) => {
    if (!isSilent) {
      set({ loading: true, error: null });
    }

    try {
      // Supabase is the only catalogue source. fetchCatalogue applies the juice
      // de-duplication and the orderIndex sort, and throws rather than
      // returning [] on failure, which is what lets the catch below fall back
      // to the local cache instead of wiping it with an empty shop.
      const uniqueList = await fetchCatalogue();
      trackSupabaseRead('web_products', uniqueList.length);

      try {
        cacheManager.set('products_v6', uniqueList);
        cacheManager.set('products_last_fetched_v4', Date.now());
        await idb.set('products_v6', uniqueList, 24 * 60 * 60 * 1000);
        await idb.set('products_last_fetched_v4', Date.now(), 24 * 60 * 60 * 1000);
      } catch (cacheErr) {
        console.warn("Cache set failed safely:", cacheErr);
      }

      // The whole catalogue arrives in one request, so there is no next page.
      set({
        products: uniqueList,
        lastFetched: Date.now(),
        loading: false,
        hasMore: false,
        error: null
      });
    } catch (error: any) {
      console.warn('Catalogue loading error from Supabase, attempting to fall back to locally cached products:', error);

      const offline = loadLocalStorageProducts();
      if (offline.products && offline.products.length > 0) {
        set({
          products: offline.products,
          lastFetched: offline.lastFetched || Date.now(),
          loading: false,
          hasMore: false,
          error: null
        });
        console.log(`Successfully recovered ${offline.products.length} products from local cache after connection failure.`);
      } else {
        set({ loading: false, error: "Could not connect to server. Please check your internet connection." });
      }
    }
  },

  // Kept for the callers that still invoke it. The catalogue is loaded whole,
  // hasMore is always false after a load, so there is never a next page.
  fetchNextProducts: async () => {
    if (get().loadingNext) return;
    set({ hasMore: false });
  }
}));
