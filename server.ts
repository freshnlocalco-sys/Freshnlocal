import express from "express";
import path from "path";
import { createServer as createViteServer } from "vite";
import { GoogleGenAI } from "@google/genai";
import dotenv from "dotenv";
import crypto from "crypto";
import { setupOrderEmailTriggers, sendCancellationEmailDirect, sendStatusUpdateEmailDirect } from "./emailTriggers";
import { readProducts, readSetting } from './catalogueRead.mjs';
import { registerCatalogueMirror, mirrorConfigured } from './catalogueMirror';
import { registerCatalogueWrite } from './catalogueWrite';
import { registerOrderMirror, orderMirrorConfigured } from './orderMirror';
import { registerOrderCreate } from './orderCreate';
import { registerOrderHistory } from './orderHistory';
import { registerOtpHook } from './whatsappOtp';
import { registerReviews } from './reviews';
import { registerAdminPoints } from './adminPoints';
import { registerOrderAdminSync } from './orderAdminSync';
import { handleStaffToken } from './staffPhoneAuth';
import { handleRegister } from './customerRegistration';
import { generateMetaFeedXml } from './src/lib/metaFeedGenerator';

dotenv.config();

let aiClient: GoogleGenAI | null = null;

function getAIClient() {
  if (!aiClient) {
    const rawApiKey = process.env.GEMINI_API_KEY;
    const apiKey = rawApiKey ? rawApiKey.replace(/^["']|["']$/g, '').trim() : undefined;
    
    if (!apiKey) {
      console.warn("GEMINI_API_KEY is not set.");
    }
    aiClient = new GoogleGenAI({
      apiKey: apiKey,
      httpOptions: {
        headers: {
          'User-Agent': 'aistudio-build',
        }
      }
    });
  }
  return aiClient;
}

// Security & Budgeting: In-memory stores
const rateLimitStore = new Map<string, { count: number, resetTime: number }>();
const inFlightRequests = new Set<string>(); // Used to prevent duplicate concurrent requests
const responseCache = new Map<string, { data: any, timestamp: number }>();

const RATE_LIMIT_WINDOW_MS = 60000; // 1 minute
const MAX_REQUESTS_PER_WINDOW = 10;
const CACHE_TTL_MS = 1000 * 60 * 60 * 24; // 24 hours

// Global Budget Control
let dailyCostCents = 0;
let lastCostReset = Date.now();
const DAILY_BUDGET_CENTS = 100; // Maximum $1.00 API spend per day
let circuitBreakerTripped = false;

function checkAndResetBudget() {
  const now = Date.now();
  if (now - lastCostReset > 24 * 60 * 60 * 1000) {
    dailyCostCents = 0;
    lastCostReset = now;
    circuitBreakerTripped = false;
  }
}

// Helper to generate a stable cache key
function generateCacheKey(body: any): string {
  const data = JSON.stringify({
    products: body.products || [],
    recipeName: body.recipeName || "",
    preferences: body.preferences || [],
    history: body.history || [],
    bypassCache: body.bypassCache || false
  });
  return crypto.createHash("sha256").update(data).digest("hex");
}

async function startServer() {
  const app = express();
  const portArgIndex = process.argv.indexOf('--port');
  const cliPort = portArgIndex !== -1 && process.argv[portArgIndex + 1] ? Number(process.argv[portArgIndex + 1]) : null;
  const envPort = process.env.PORT && process.env.PORT !== '8080' ? Number(process.env.PORT) : null;
  const defaultAppPort = process.env.DEFAULT_APP_PORT ? Number(process.env.DEFAULT_APP_PORT) : null;
  const PORT = cliPort || defaultAppPort || envPort || 3000;

  // Add trust proxy so req.ip works correctly behind Vercel/Nginx
  app.set('trust proxy', 1);

  // BEFORE express.json(): the Supabase SMS hook signs the raw request body,
  // and a parsed-then-restringified body does not reproduce it byte for byte.
  // This route mounts its own express.raw(), so it has to claim the stream
  // first.
  registerOtpHook(app);

  app.use(express.json({ limit: '5mb' }));

  // Health check endpoint for Cloud Run
  app.get("/api/health", (req, res) => {
    res.json({ status: "ok" });
  });

  // Meta Commerce Catalog Feed API Endpoint
  let cachedServerFeed: { xml: string; stats: any; timestamp: number } | null = null;
  const SERVER_FEED_CACHE_TTL = 60 * 1000; // 60 seconds (1 minute for near real-time live updates)

  const handleMetaFeed = async (req: express.Request, res: express.Response) => {
    const startTime = Date.now();
    const forceRefresh = req.query.force === 'true' || req.query.refresh === 'true';

    try {
      const now = Date.now();
      let feedXml: string;
      let feedStats: any;

      if (!forceRefresh && cachedServerFeed && (now - cachedServerFeed.timestamp < SERVER_FEED_CACHE_TTL)) {
        feedXml = cachedServerFeed.xml;
        feedStats = { ...cachedServerFeed.stats, cached: true, cacheAgeSeconds: Math.round((now - cachedServerFeed.timestamp) / 1000) };
      } else {
        // Supabase is the only catalogue source (catalogueRead.mjs). The
        // settings read may fail on its own: a feed without custom category
        // mappings is still valid, exactly as it was under Firestore.
        const [products, catData] = await Promise.all([
          readProducts(),
          readSetting('categoriesConfig').catch((err: unknown) => {
            console.warn('[META-CATALOG-FEED] categoriesConfig unavailable, using default mappings:', err instanceof Error ? err.message : err);
            return {} as Record<string, any>;
          }),
        ]);
        const customMappings = (catData as Record<string, any>).metaCategoryMapping || {};

        const result = generateMetaFeedXml(products as any[], {
          baseUrl: 'https://www.freshnlocal.co',
          brandName: 'Fresh N Local',
          currency: 'INR',
          feedTitle: 'Fresh N Local Meta Commerce Product Catalog',
          feedDescription: 'Real-time automated product catalog data feed for Meta Business Suite and Commerce Manager.',
          metaCategoryMapping: customMappings
        });

        feedXml = result.xml;
        feedStats = { ...result.stats, cached: false };
        cachedServerFeed = { xml: feedXml, stats: feedStats, timestamp: now };
      }

      if (req.query.diagnostics === 'true' || req.query.format === 'json') {
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        return res.json({
          success: true,
          endpoint: 'https://www.freshnlocal.co/api/meta/catalog-feed.xml',
          executionTimeMs: Date.now() - startTime,
          feedStats
        });
      }

      res.setHeader('Content-Type', 'application/xml; charset=utf-8');
      res.setHeader('Cache-Control', 'public, max-age=60, s-maxage=120, stale-while-revalidate=300');
      res.setHeader('X-Catalog-Total-Items', String(feedStats.totalFeedItems));
      res.setHeader('X-Catalog-Active-Products', String(feedStats.activeIncludedProducts));
      res.setHeader('X-Catalog-Variants', String(feedStats.totalVariantsIncluded));

      if (req.method === 'HEAD') {
        return res.status(200).end();
      }

      return res.send(feedXml);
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
  };

  app.get("/api/meta/catalog-feed.xml", handleMetaFeed);
  app.get("/api/meta/catalog-feed", handleMetaFeed);

  // API routes FIRST
  app.post("/api/gemini/recipe", async (req, res) => {
    const requestId = crypto.randomUUID();
    const startTime = Date.now();
    const clientIp = req.ip || req.socket.remoteAddress || 'unknown';
    
    // 1. Rate Limiting Check
    const now = Date.now();
    let rlData = rateLimitStore.get(clientIp);
    if (!rlData || now > rlData.resetTime) {
      rlData = { count: 0, resetTime: now + RATE_LIMIT_WINDOW_MS };
    }
    rlData.count++;
    rateLimitStore.set(clientIp, rlData);
    
    if (rlData.count > MAX_REQUESTS_PER_WINDOW) {
      console.warn(`[REQ ${requestId}] Rate limit exceeded for IP: ${clientIp}`);
      return res.status(429).json({ error: "Too many requests. Please wait a minute and try again." });
    }

    try {
      const { products = [], catalog = [], preferences = [], recipeName = "", history = [], bypassCache = false } = req.body;
      
      checkAndResetBudget();
      if (circuitBreakerTripped || dailyCostCents > DAILY_BUDGET_CENTS) {
        circuitBreakerTripped = true;
        console.warn(`[REQ ${requestId}] Daily AI budget exceeded. Current spend: $${(dailyCostCents / 100).toFixed(2)}`);
        return res.status(429).json({ error: "Daily AI usage limit reached. Please try again tomorrow." });
      }

      // 2. Cache Check
      const cacheKey = generateCacheKey(req.body);
      const cachedResponse = bypassCache ? null : responseCache.get(cacheKey);
      if (cachedResponse && (now - cachedResponse.timestamp < CACHE_TTL_MS)) {
        console.log(`[REQ ${requestId}] Returning CACHED response for recipe: "${recipeName}"`);
        return res.json(cachedResponse.data);
      }

      // 3. In-flight Request Protection (prevent duplicate parallel clicks)
      const inFlightKey = `${clientIp}_${cacheKey}`;
      if (inFlightRequests.has(inFlightKey)) {
        console.warn(`[REQ ${requestId}] Duplicate request detected for IP: ${clientIp}`);
        return res.status(429).json({ error: "A request is already processing. Please wait." });
      }
      inFlightRequests.add(inFlightKey);

      // We only take the top 80 most relevant catalog items to give Gemini rich recommendation options
      let optimizedCatalog = catalog;
      if (catalog.length > 80) {
        const searchTerms = (recipeName + " " + products.join(" ")).toLowerCase()
          .split(/[\s,.\-()]+/)
          .filter((w: string) => w.length > 2);
        
        const scored = catalog.map((c: string) => {
          let score = 0;
          const cl = c.toLowerCase();
          for (const term of searchTerms) {
            if (cl.includes(term)) score += 5;
          }
          // Slightly boost popular categories/keywords to encourage variety
          if (cl.includes("pepper") || cl.includes("herb") || cl.includes("organic") || cl.includes("fresh") || cl.includes("curry") || cl.includes("spice")) {
            score += 1;
          }
          return { item: c, score };
        });
        
        scored.sort((a: any, b: any) => b.score - a.score);
        
        const relevantItems = scored.filter((s: any) => s.score > 1).map((s: any) => s.item);
        const otherItems = scored.filter((s: any) => s.score <= 1).map((s: any) => s.item);
        
        const targetSize = 80;
        let selectedItems = [...relevantItems];
        if (selectedItems.length < targetSize) {
          const needed = targetSize - selectedItems.length;
          const step = Math.max(1, Math.floor(otherItems.length / needed));
          for (let i = 0; i < otherItems.length && selectedItems.length < targetSize; i += step) {
            if (!selectedItems.includes(otherItems[i])) {
              selectedItems.push(otherItems[i]);
            }
          }
          for (let i = 0; i < otherItems.length && selectedItems.length < targetSize; i++) {
            if (!selectedItems.includes(otherItems[i])) {
              selectedItems.push(otherItems[i]);
            }
          }
        } else if (selectedItems.length > 100) {
          selectedItems = selectedItems.slice(0, 100);
        }
        
        optimizedCatalog = selectedItems;
      }
      const catalogText = optimizedCatalog.join(", ");
      
      const preferencesText = preferences && preferences.length > 0 ? ` The user has the following preferences for the recipe: ${preferences.join(", ")}.` : "";
      
      // Include limited chat history if available
      let historyText = "";
      if (history && history.length > 0) {
        // Only take the last 4 messages to save tokens
        const recentHistory = history.slice(-4).map((h: any) => `${h.sender === 'user' ? 'User' : 'Freshi'}: ${h.text}`).join("\n");
        historyText = `\n\nRecent Chat History:\n${recentHistory}`;
      }

      let prompt = '';
      if (recipeName) {
        prompt = `You are "Freshi", a culinary and grocery AI assistant for FreshNLocal.CO (a premium fresh produce delivery engine in Surat). The user wants to make a specific recipe or asked a question: "${recipeName}".${preferencesText}${historyText}
        
CRITICAL GUARD RAILS:
- You MUST ONLY answer questions or provide recipes that are related to food, cooking, culinary arts, groceries, fresh produce, or the FreshNLocal business.
- If the user's request is NOT related to these topics, you MUST politely refuse to answer and remind them that you are a culinary assistant for FreshNLocal. In this case, return the refusal message in the \`recipeMarkdown\` field and an empty array for \`suggestedProductNames\`. Do not provide a recipe.

If the request IS related to food or cooking:
1. Provide the full recipe for "${recipeName}" (or answer their food-related question), including the required ingredients and step-by-step instructions if applicable. Format it in Markdown. Use proper spacing and newline characters (e.g. \\n\\n) to ensure headings and paragraphs are correctly formatted.
2. Recommend ALL complementary products (ingredients, garnishes, sides, or spices) that the user should buy from our store to make this recipe. Identify as many required ingredients from the catalog as possible (aim for at least 3-6 product recommendations from our catalog if they are relevant to the recipe).

CRITICAL INSTRUCTIONS FOR VARIETY & RECOMMENDATIONS:
- To keep things exciting and diverse, you MUST NOT generate the exact same recipe every time. Use a wide variety of fresh vegetables, exotic fruits, herbs, and local spices from the catalog.
- Check the 'Recent Chat History' if provided. If you have already suggested a specific recipe earlier in this chat session, you MUST suggest a completely different, unique recipe or a highly creative variation. DO NOT repeat the same recipe under any circumstances!
- You MUST select recommendations ONLY from the following exact in-stock store catalog (all listed items are currently in stock, do NOT recommend any out of stock items or items outside this list):
[ ${catalogText} ]
- Try to recommend MORE items from the catalog that fit well into the recipe to make it complete (e.g. key ingredients, seasonings, fresh garnishes).
- You MUST NEVER suggest, recommend, or add any FNL Juices, juices, cold-pressed juices, beverages, or drinks in either the recipe markdown or the suggested products. Focus strictly on solid foods, fresh produce, groceries, spices, or garnishes.
- Use the EXACT product name as it appears in the catalog.`;
      } else {
        prompt = `You are "Freshi", a culinary and grocery AI assistant for FreshNLocal.CO. The user has selected these ingredients they already have: ${products.join(", ")}.${preferencesText}${historyText}
        
CRITICAL GUARD RAILS:
- You MUST ONLY answer questions or provide recipes that are related to food, cooking, culinary arts, groceries, fresh produce, or the FreshNLocal business.
- If the user's request is somehow NOT related to these topics (even with ingredients provided), politely refuse in the \`recipeMarkdown\` field.

If the request IS related to food or cooking:
1. Provide a delicious recipe using some or all of these ingredients. Format it in Markdown. Use proper spacing and newline characters (e.g. \\n\\n) to ensure headings and paragraphs are correctly formatted.
2. Recommend ALL OTHER complementary products that the user should buy from our store to make this recipe even better. Identify as many required ingredients from the catalog as possible (aim for at least 3-6 product recommendations from our catalog if they are relevant to the recipe).

CRITICAL INSTRUCTIONS FOR VARIETY & RECOMMENDATIONS:
- To keep things exciting and diverse, you MUST NOT generate the exact same recipe every time. Be creative and explore different culinary directions (e.g. street food, gourmet, light snack, traditional Indian/Gujarati, or healthy options).
- Check the 'Recent Chat History' if provided. If you have already suggested a specific recipe earlier in this chat session, you MUST suggest a completely different, unique recipe or a highly creative variation. DO NOT repeat the same recipe under any circumstances!
- You MUST select recommendations ONLY from the following exact in-stock store catalog (all listed items are currently in stock, do NOT recommend any out of stock items or items outside this list):
[ ${catalogText} ]
- Do NOT suggest any product that is already in the user's selected list.
- Try to recommend MORE items from the catalog that fit well into the recipe to make it complete (e.g. key ingredients, seasonings, fresh garnishes).
- You MUST NEVER suggest, recommend, or add any FNL Juices, juices, cold-pressed juices, beverages, or drinks in either the recipe markdown or the suggested products. Focus strictly on solid foods, fresh produce, groceries, spices, or garnishes.
- Use the EXACT product name as it appears in the catalog.`;
      }
      
      const ai = getAIClient();
      console.log(`[REQ ${requestId}] Sending Gemini request... (Prompt length: ${prompt.length} chars)`);
      
      // Use exponential backoff for the request itself
      let response;
      let retries = 0;
      const MAX_RETRIES = 2;
      
      while (retries <= MAX_RETRIES) {
        try {
          const modelName = "gemini-3.1-flash-lite"; // Fully supported ultra-low-cost model
          response = await ai.models.generateContent({
            model: modelName,
            contents: prompt,
            config: {
              temperature: 1.0, // High temperature to encourage diverse and creative recipes
              maxOutputTokens: 4000, // Safe limit allowing for reasoning and complete JSON output
              responseMimeType: "application/json",
              responseSchema: {
                type: "OBJECT",
                properties: {
                  recipeMarkdown: { type: "STRING" },
                  suggestedProductNames: { 
                    type: "ARRAY", 
                    items: { type: "STRING" },
                    description: "Array of EXACT product names selected from the store catalog."
                  }
                },
                required: ["recipeMarkdown", "suggestedProductNames"]
              }
            }
          });
          
          // Log detailed token usage and cost metrics
          const usage = response.usageMetadata;
          const inputTokens = usage?.promptTokenCount || 0;
          const outputTokens = usage?.candidatesTokenCount || 0;
          const totalTokens = usage?.totalTokenCount || 0;
          // Approximate cost for gemini-3.5-flash: $0.075 / 1M input, $0.30 / 1M output
          const estCostCents = ((inputTokens / 1000000) * 7.5) + ((outputTokens / 1000000) * 30);
          dailyCostCents += estCostCents;
          
          const execTimeMs = Date.now() - startTime;
          
          console.log(`[REQ ${requestId}] SUCCESS! 
  Model: ${modelName}
  Execution Time: ${execTimeMs}ms
  Tokens: Input=${inputTokens} | Output=${outputTokens} | Total=${totalTokens}
  Estimated Cost: $${(estCostCents / 100).toFixed(6)}
  Daily Budget Used: $${(dailyCostCents / 100).toFixed(6)}`);
          
          break; // success, break retry loop
        } catch (genErr: any) {
          if (retries < MAX_RETRIES && genErr?.status === 429) {
            retries++;
            console.warn(`[REQ ${requestId}] 429 Rate Limit from Gemini. Retrying ${retries}/${MAX_RETRIES} in ${1000 * retries}ms...`);
            await new Promise(resolve => setTimeout(resolve, 1000 * retries));
          } else {
            throw genErr; // Rethrow if max retries exceeded or not a 429
          }
        }
      }

      inFlightRequests.delete(inFlightKey);

      const data = JSON.parse(response?.text || "{}");
      
      // Store in cache
      responseCache.set(cacheKey, { data, timestamp: Date.now() });
      
      res.json(data);
    } catch (error: any) {
      // Ensure we clear in-flight requests on error
      const cacheKey = generateCacheKey(req.body);
      const inFlightKey = `${clientIp}_${cacheKey}`;
      inFlightRequests.delete(inFlightKey);
      
      const errMsg = typeof error?.message === 'string' ? error.message.toLowerCase() : JSON.stringify(error?.message || error).toLowerCase();
      const isCreditsDepleted = errMsg.includes('prepayment') || errMsg.includes('credits are depleted') || errMsg.includes('depleted') || errMsg.includes('resource_exhausted');
      const isRateLimit = !isCreditsDepleted && (error?.status === 429 || errMsg.includes('429') || errMsg.includes('quota'));
      const isUnavailable = error?.status === 503 || errMsg.includes('503') || errMsg.includes('unavailable') || errMsg.includes('overloaded');
      const isInvalidKey = errMsg.includes('api key not valid') || errMsg.includes('api_key_invalid') || error?.status === 401;
      
      if (!isInvalidKey) {
        console.error(`[REQ ${requestId}] Gemini API Request Failed:`, error?.message || error);
      }
      
      let friendlyError = "Failed to generate recipe. Please try again later.";
      const rawApiKey = process.env.GEMINI_API_KEY;
      const apiKey = rawApiKey ? rawApiKey.replace(/^["']|["']$/g, '').trim() : undefined;
      
      if (isInvalidKey || !apiKey) {
        friendlyError = "Invalid or missing Gemini API key. Please configure a valid API key in your environment or settings.";
      } else if (isCreditsDepleted) {
        friendlyError = "Freshi AI Chef is currently under active development and getting polished with new recipes! 🍳✨ This feature is in its building stage. Please check back soon!";
      } else if (isRateLimit) {
        friendlyError = "Recipe AI is currently experiencing high demand. Please try again in a few moments.";
      } else if (isUnavailable) {
        friendlyError = "Recipe AI is currently unavailable or overloaded. Please try again later.";
      }
      
      res.status(isInvalidKey || !apiKey ? 401 : (isCreditsDepleted || isRateLimit ? 429 : (isUnavailable ? 503 : 500))).json({ 
        error: friendlyError, 
        details: error?.message || String(error) 
      });
    }
  });

  // API route for generating high-fidelity product description & SEO meta description
  app.post("/api/gemini/generate-description", async (req, res) => {
    const requestId = crypto.randomUUID();
    const startTime = Date.now();
    const clientIp = req.ip || req.socket.remoteAddress || 'unknown';
    
    // We allow a higher rate limit here for batch admin actions
    const now = Date.now();
    let rlData = rateLimitStore.get(clientIp);
    if (!rlData || now > rlData.resetTime) {
      rlData = { count: 0, resetTime: now + RATE_LIMIT_WINDOW_MS };
    }
    rlData.count++;
    rateLimitStore.set(clientIp, rlData);
    
    if (rlData.count > MAX_REQUESTS_PER_WINDOW * 5) {
      console.warn(`[DESC-REQ ${requestId}] Rate limit exceeded for IP: ${clientIp}`);
      return res.status(429).json({ error: "Too many requests. Please wait a minute and try again." });
    }

    try {
      checkAndResetBudget();
      if (circuitBreakerTripped || dailyCostCents > DAILY_BUDGET_CENTS) {
        circuitBreakerTripped = true;
        console.warn(`[DESC-REQ ${requestId}] Daily AI budget exceeded.`);
        return res.status(429).json({ error: "Daily AI usage limit reached." });
      }

      const { name, category, unit } = req.body;
      if (!name || !category) {
        return res.status(400).json({ error: "Product name and category are required." });
      }

      // Check Cache
      const cacheKey = crypto.createHash("sha256").update(`desc_${name}_${category}`).digest("hex");
      const cachedResponse = responseCache.get(cacheKey);
      if (cachedResponse && (now - cachedResponse.timestamp < CACHE_TTL_MS)) {
        console.log(`[DESC-REQ ${requestId}] Returning CACHED response for description of: "${name}"`);
        return res.json(cachedResponse.data);
      }

      const prompt = `You are an expert food content writer for freshnlocal.co, a premium fresh produce D2C e-commerce brand based in Surat, Gujarat, India.
Your task is to write a unique, highly engaging product description for: "${name}" (Category: ${category}${unit ? `, Unit: ${unit}` : ''}).

STRICT CONTENT & WRITING RULES:
1. The DESCRIPTION must be exactly between 60 and 90 words.
2. It must have a completely distinct sentence structure and opening line. Do NOT reuse templates or identical starting phrases from other products.
3. Include the following elements, woven naturally into smooth, flowing prose (NEVER use bullet points):
   - What the product is and its variety/origins if applicable.
   - Key nutrients: protein, fiber, vitamins, and minerals. Cite approximate figures per 100g where commonly known as "approx." (never state clinical values as exact, undisputed facts).
   - Common traditional culinary uses in Indian households, especially in Western India / Gujarat if relevant (e.g., in curries, subzis, undhiyu, salads, dals, garnishes, etc.).
   - Exactly one clear, practical tip on how to select or store it to keep it fresh.
4. CRITICAL: Do NOT make medical, therapeutic, or curing claims. Avoid words like "cures," "treats," "boosts immunity," "prevents disease," "reduces cholesterol," "heals," or similar medicinal language. Use general health, wellness, and vitality-boosting associations instead.
5. The content must be completely original and creative. Do NOT copy known brand descriptions or Wikipedia copy.
6. Provide a separate SEO META DESCRIPTION that is under 155 characters. It must be completely different in phrasing from the main description, summarizing the product beautifully to drive clicks.

Format your output exactly as a JSON object with these keys:
- description: (a string containing the 60-90 words description)
- metaDescription: (a string containing the SEO meta description under 155 characters)`;

      const ai = getAIClient();
      if (!ai) {
        return res.status(500).json({ error: "Gemini API client not initialized." });
      }

      let response;
      let retries = 0;
      const MAX_RETRIES = 2;
      const modelName = "gemini-3.7-flash"; // Fully supported standard Gemini model
      
      while (retries <= MAX_RETRIES) {
        try {
          response = await ai.models.generateContent({
            model: modelName,
            contents: prompt,
            config: {
              maxOutputTokens: 1000, // Safe output for descriptions and meta tags
              responseMimeType: "application/json",
              responseSchema: {
                type: "OBJECT",
                properties: {
                  description: { type: "STRING" },
                  metaDescription: { type: "STRING" }
                },
                required: ["description", "metaDescription"]
              }
            }
          });
          
          const usage = response.usageMetadata;
          const inputTokens = usage?.promptTokenCount || 0;
          const outputTokens = usage?.candidatesTokenCount || 0;
          const totalTokens = usage?.totalTokenCount || 0;
          const estCostCents = ((inputTokens / 1000000) * 7.5) + ((outputTokens / 1000000) * 30);
          dailyCostCents += estCostCents;
          
          const execTimeMs = Date.now() - startTime;
          
          console.log(`[DESC-REQ ${requestId}] SUCCESS! 
  Model: ${modelName}
  Product: ${name}
  Execution Time: ${execTimeMs}ms
  Tokens: Input=${inputTokens} | Output=${outputTokens} | Total=${totalTokens}
  Estimated Cost: $${(estCostCents / 100).toFixed(6)}
  Daily Budget Used: $${(dailyCostCents / 100).toFixed(6)}`);
          
          break; // success
        } catch (genErr: any) {
          if (retries < MAX_RETRIES && genErr?.status === 429) {
            retries++;
            console.warn(`[DESC-REQ ${requestId}] 429 Rate Limit from Gemini. Retrying ${retries}/${MAX_RETRIES} in ${1000 * retries}ms...`);
            await new Promise(resolve => setTimeout(resolve, 1000 * retries));
          } else {
            throw genErr; // Rethrow if max retries exceeded or not a 429
          }
        }
      }

      const data = JSON.parse(response?.text || "{}");
      
      // Store in cache
      responseCache.set(cacheKey, { data, timestamp: Date.now() });
      
      res.json(data);
    } catch (error: any) {
      console.error(`[DESC-REQ ${requestId}] Gemini description generation failed:`, error?.message || error);
      res.status(500).json({ error: error?.message || "Failed to generate product description." });
    }
  });

  // API route for explicit cancellation email sending (when an order is deleted)
  app.post("/api/emails/cancel-order", async (req, res) => {
    try {
      const { order, id } = req.body;
      if (!order || !id) {
        return res.status(400).json({ error: "Missing order or id" });
      }
      
      // Attempt to send the email directly
      await sendCancellationEmailDirect(order, id);
      res.json({ success: true });
    } catch (error: any) {
      console.error(`[EMAIL-API] Failed to send cancellation email:`, error);
      res.status(500).json({ error: error?.message || "Failed to send cancellation email" });
    }
  });

  // API route for direct, real-time status email sending on update
  app.post("/api/emails/send-status-email", async (req, res) => {
    try {
      const { order, id, status } = req.body;
      if (!order || !id || !status) {
        return res.status(400).json({ error: "Missing order, id, or status" });
      }
      
      await sendStatusUpdateEmailDirect(order, id, status);
      res.json({ success: true });
    } catch (error: any) {
      console.error(`[EMAIL-API] Failed to send status update email:`, error);
      res.status(500).json({ error: error?.message || "Failed to send status update email" });
    }
  });

  // Copies an admin's product and settings edits from Firestore into Supabase
  // as they happen, so the catalogue the storefront reads cannot go stale while
  // writes still land in Firestore. Takes ids only and re-reads Firestore
  // itself -- see catalogueMirror.ts.
  registerCatalogueMirror(app);

  // Stage 2: admin catalogue writes go straight to Supabase through this route
  // (catalogueWrite.ts). The mirror above stays registered for a transition
  // period only, so a dashboard tab still open on the old build keeps its edits
  // reaching the shop. Remove it once Stage 2 has been live for a while.
  registerCatalogueWrite(app);

  // The same route the deployed function serves (api/orders.ts), so a
  // checkout run locally exercises the real path instead of posting into Vite's
  // SPA middleware and reading the page's HTML back as a success.
  registerOrderMirror(app);

  // Creating an order IN Supabase, rather than copying one Firestore already
  // owns. See orderCreate.ts -- this is the route that ends the two-copies
  // arrangement, and it shares the mirror's Supabase configuration check.
  registerOrderCreate(app);

  // The customer's own order history, read from Supabase and translated back
  // into the shape the pages already render. See orderHistory.ts.
  registerOrderHistory(app);

  // An admin's order edit, copied from Firestore to the row the customer's
  // order page reads. See orderAdminSync.ts.
  registerOrderAdminSync(app);

  // Phone sign-in steps. Same handlers api/account.ts serves on Vercel.
  app.post('/api/account/staff-token', async (req, res) => {
    const { status, body } = await handleStaffToken(req.body);
    res.status(status).json(body);
  });
  app.post('/api/account/register', async (req, res) => {
    const { status, body } = await handleRegister(req.body);
    res.status(status).json(body);
  });

  // Posting and removing product reviews. Reading them does not come through
  // here -- web_reviews is publicly readable, so the browser fetches reviews
  // straight from Supabase. Writes need the server because staff hold a
  // Firebase token that Supabase does not accept. See reviews.ts.
  registerReviews(app);

  // Crediting loyalty points when an admin marks an order delivered. Needs the
  // server because an admin's Firebase token means web_firebase_uid() is NULL,
  // so a direct client write would match no row and change nothing. See
  // adminPoints.ts.
  registerAdminPoints(app);
  if (!orderMirrorConfigured()) {
    console.warn(
      "[ORDER MIRROR] SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY are not set; " +
      "orders placed here will NOT reach the ERP from checkout."
    );
  }
  if (!mirrorConfigured()) {
    console.warn(
      "[CATALOGUE MIRROR] SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY are not set; " +
      "admin edits will NOT reach Supabase. Harmless while VITE_CATALOGUE_SOURCE=firestore."
    );
  }

  // Vite middleware for development
  if (process.env.NODE_ENV !== "production") {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), 'dist');
    app.use(express.static(distPath));
    app.get('*', (req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  app.listen(PORT, "0.0.0.0", () => {
    console.log(`Server running on http://0.0.0.0:${PORT}`);
    // Start the background automated order email triggers
    try {
      setupOrderEmailTriggers();
    } catch (triggerErr) {
      console.error("Failed to initialize background order email triggers:", triggerErr);
    }
  });
}

startServer();
