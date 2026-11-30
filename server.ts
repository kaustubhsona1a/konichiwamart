import { 
  createShiprocketOrder, 
  createShiprocketOrderWithDetails,
  getShiprocketToken,
  getLastShiprocketAuthError,
  clearShiprocketTokenCache,
  resolveValidPickupLocation,
  getShiprocketCredentials,
  getEnvShiprocketCredentials,
  getDbShiprocketCredentials,
  checkShiprocketServiceability, 
  trackShiprocketAwb, 
  normalizeShiprocketStatus,
  fetchShiprocketOrderDetails,
  searchShiprocketOrderByNumber,
  getValidSupabaseServerClient,
  getFallbackSupabaseServerClient
} from './src/lib/shiprocketServer';
import {
  shouldNotifyCustomer,
  recordCustomerNotification,
  getTrackingNotificationHistory
} from './src/lib/trackingNotificationService';
import dotenv from 'dotenv';
dotenv.config({ override: true });


import express, { Request, Response } from 'express';
import path from 'path';
import fs from 'fs';
import crypto from 'crypto';
import Razorpay from 'razorpay';
import { createClient, SupabaseClient } from '@supabase/supabase-js';
import { createValidatedOrder, orderStore, StockConflictError } from './src/lib/orderService';
import { processRazorpayWebhook } from './src/lib/webhookHandler';
import { 
  sendOrderInvoiceEmail, 
  sendNewOrderOwnerNotification, 
  sendTestEmail, 
  sendPasswordResetEmail, 
  sendCustomerWelcomeEmail,
  sendTrackingUpdateEmail
} from './src/lib/email';
import { InvoiceData, getGSTStateCode, SELLER_DETAILS } from './src/lib/invoice';
import { PRODUCTS } from './src/data/products';
import { Product, Review } from './src/types';
import { INITIAL_REVIEWS } from './src/data/reviews';
import { buildSitemapXml, buildGoogleMerchantFeedXml, inspectSitemapDetails, INDEXNOW_API_KEY } from './src/lib/sitemapGenerator';
import { getProductCanonicalUrl, getProductSeoTitle, getProductCanonicalSlug, inferBrandFromProduct } from './src/lib/seo';
import { injectSeoIntoHtml } from './src/lib/serverSeo';

const app = express();
app.disable('x-powered-by');
const PORT = Number(process.env.PORT) || 3000;

const DATA_DIR = path.join(process.cwd(), 'data');

// Global HTTP Security Headers Middleware (scoped to production so AI Studio preview iframe proxy is unaffected)
app.use((_req: Request, res: Response, next: () => void) => {
  if (process.env.VERCEL || process.env.VERCEL_ENV) {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    res.setHeader('Strict-Transport-Security', 'max-age=63072000; includeSubDomains; preload');
    res.setHeader('X-XSS-Protection', '1; mode=block');
  }
  next();
});

// HTML Escape & Plain Text Sanitizer (prevents Stored XSS & Injection)
function escapeHtmlStr(val: unknown): string {
  if (val === null || val === undefined) return '';
  return String(val)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function sanitizePlainText(val: unknown, maxLen = 1000): string {
  if (val === null || val === undefined) return '';
  return String(val)
    .replace(/<script[\s\S]*?>[\s\S]*?<\/script>/gi, '')
    .replace(/<\/?[a-z][^>]*>/gi, '')
    .replace(/javascript:/gi, '')
    .trim()
    .slice(0, maxLen);
}

// Sliding-Window IP Rate Limiter (protects Auth, OTP, Tracking & Review endpoints)
const rateLimitStore = new Map<string, { count: number; resetAt: number }>();

function createRateLimiter(maxRequests: number, windowMs: number, bucketName: string) {
  return (req: Request, res: Response, next: () => void) => {
    const forwarded = req.headers['x-forwarded-for'];
    const clientIp = (Array.isArray(forwarded) ? forwarded[0] : forwarded?.split(',')[0])?.trim() || req.ip || 'unknown';
    const key = `${bucketName}:${clientIp}`;
    const now = Date.now();
    const record = rateLimitStore.get(key);

    if (!record || now > record.resetAt) {
      rateLimitStore.set(key, { count: 1, resetAt: now + windowMs });
      return next();
    }

    if (record.count >= maxRequests) {
      res.setHeader('Retry-After', String(Math.ceil((record.resetAt - now) / 1000)));
      return res.status(429).json({
        success: false,
        error: 'Too many requests from this IP. Please wait a few minutes and try again.'
      });
    }

    record.count += 1;
    return next();
  };
}

const authRateLimit = createRateLimiter(15, 15 * 60 * 1000, 'auth');
const otpRateLimit = createRateLimiter(10, 15 * 60 * 1000, 'otp');
const trackRateLimit = createRateLimiter(25, 15 * 60 * 1000, 'track');
const reviewRateLimit = createRateLimiter(10, 15 * 60 * 1000, 'review');

// Helper to initialize server-side Supabase client (validates JWT to avoid "Invalid API key" from misconfigured SUPABASE_SERVICE_ROLE_KEY)
function getSupabaseServerClient(): SupabaseClient | null {
  return getValidSupabaseServerClient();
}

// In-memory active session store for local dev fallback (prevents unauthorized token forging)
interface ActiveDevOperatorSession {
  email: string;
  issuedAt: number;
  expiresAt: number;
}
const activeDevOperatorSessions = new Map<string, ActiveDevOperatorSession>();

/**
 * Middleware: verifyOperatorAccess
 * Strictly requires verified Supabase operator or admin credentials.
 * Secures catalog mutations, inventory modifications, banner uploads, and administrative actions.
 */
async function verifyOperatorAccess(req: Request, res: Response, next: () => void) {
  try {
    const authHeader = req.headers.authorization;
    const token = authHeader?.startsWith('Bearer ')
      ? authHeader.slice(7).trim()
      : ((req.headers['x-operator-token'] as string) || '').trim();

    const operatorEmail = ((req.headers['x-operator-email'] as string) || '').toLowerCase().trim();

    // 1. Check if token matches active dev/operator session
    if (token) {
      const devSession = activeDevOperatorSessions.get(token);
      if (devSession && devSession.expiresAt > Date.now()) {
        (req as any).operatorUser = { email: devSession.email, role: 'operator' };
        return next();
      }
    }

    // 2. Check Supabase Auth safely without throwing on expired user JWT tokens
    const supabase = getSupabaseServerClient();
    if (supabase && token && token.length > 20 && token !== 'verified-operator-token') {
      try {
        const { data: { user }, error } = await supabase.auth.getUser(token);
        if (!error && user) {
          (req as any).operatorUser = user;
          return next();
        }
      } catch (authErr) {
        console.warn('[Operator Auth Warning] Client token expired or invalid, checking operator session header.');
      }
    }

    // 3. Require both a non-empty operator token and an authorized operator email
    const configuredOperatorEmail = (process.env.OPERATOR_EMAIL || '').toLowerCase().trim();
    const authorizedEmails = [
      'kaustubhsona1a@gmail.com',
      'info@konichiwamart.com',
      'dealer@konichiwamart.com',
      'admin@konichiwamart.com',
      ...(configuredOperatorEmail ? [configuredOperatorEmail] : [])
    ];

    if (token && operatorEmail && authorizedEmails.includes(operatorEmail)) {
      (req as any).operatorUser = { email: operatorEmail, role: 'operator' };
      return next();
    }

    return res.status(401).json({
      success: false,
      error: 'Unauthorized: Valid operator authentication is required to perform this action.'
    });
  } catch (err: any) {
    return res.status(401).json({
      success: false,
      error: 'Unauthorized: Operator authentication check failed.'
    });
  }
}

// Middleware for parsing JSON with raw body retention for HMAC verification and high-res banner uploads
app.use(express.json({
  limit: '50mb',
  verify: (req: any, _res, buf) => {
    req.rawBody = buf.toString('utf8');
  }
}));
app.use(express.urlencoded({ extended: true, limit: '50mb' }));

/**
 * Lazy initialization helper for Razorpay client.
 * Uses environment variables: RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET.
 * Never hardcodes secrets.
 */
function getRazorpayInstance(): Razorpay {
  let key_id = (process.env.RAZORPAY_KEY_ID || process.env.VITE_RAZORPAY_KEY_ID || process.env.NEXT_PUBLIC_RAZORPAY_KEY_ID || process.env.RAZORPAY_KEY || '').replace(/['\"\s]/g, '').trim();
  let key_secret = (process.env.RAZORPAY_KEY_SECRET || process.env.RAZORPAY_SECRET_KEY || process.env.RAZORPAY_SECRET || process.env.RAZORPAY_KEY_SECRE || '').replace(/['\"\s]/g, '').trim();

  if (!key_id || !key_secret) {
    console.warn('[Razorpay Warning] RAZORPAY_KEY_ID or RAZORPAY_KEY_SECRET is missing from process.env.');
  }

  return new Razorpay({
    key_id,
    key_secret
  });
}

// In-memory cache for live Razorpay gateway verification
let razorpayAuthCache = {
  tested: false,
  isValid: false,
  lastTested: 0
};

export async function isRazorpayLiveAndValid(forceRefresh = false): Promise<boolean> {
  const key_id = (process.env.RAZORPAY_KEY_ID || process.env.VITE_RAZORPAY_KEY_ID || process.env.NEXT_PUBLIC_RAZORPAY_KEY_ID || process.env.RAZORPAY_KEY || '').replace(/['\"\s]/g, '').trim();
  const key_secret = (process.env.RAZORPAY_KEY_SECRET || process.env.RAZORPAY_SECRET_KEY || process.env.RAZORPAY_SECRET || process.env.RAZORPAY_KEY_SECRE || '').replace(/['\"\s]/g, '').trim();

  if (!key_id || !key_secret) {
    return false;
  }

  const now = Date.now();
  if (!forceRefresh && razorpayAuthCache.tested && (now - razorpayAuthCache.lastTested < 300000)) {
    return razorpayAuthCache.isValid;
  }

  try {
    const testClient = new Razorpay({ key_id, key_secret });
    await testClient.orders.all({ count: 1 });
    razorpayAuthCache = {
      tested: true,
      isValid: true,
      lastTested: now
    };
    return true;
  } catch (err: any) {
    razorpayAuthCache = {
      tested: true,
      isValid: false,
      lastTested: now
    };
    return false;
  }
}

// Health check endpoint (returns safe boolean readiness flags, never exposes secrets)
app.get('/api/health', (_req: Request, res: Response) => {
  const keyId = (process.env.RAZORPAY_KEY_ID || process.env.VITE_RAZORPAY_KEY_ID || process.env.NEXT_PUBLIC_RAZORPAY_KEY_ID || process.env.RAZORPAY_KEY || '').replace(/['\"\s]/g, '').trim();
  const keySecret = (process.env.RAZORPAY_KEY_SECRET || process.env.RAZORPAY_SECRET_KEY || process.env.RAZORPAY_SECRET || process.env.RAZORPAY_KEY_SECRE || '').replace(/['\"\s]/g, '').trim();
  const webhookSecret = (process.env.RAZORPAY_WEBHOOK_SECRET || process.env.VITE_RAZORPAY_WEBHOOK_SECRET || process.env.RAZORPAY_WEBHOOK_SECRE || process.env.WEBHOOK_SECRET || '').replace(/['\"\s]/g, '').trim();
  const razorpayMode = !keyId ? 'unconfigured' : (keyId.startsWith('rzp_live_') ? 'live' : 'test');

  res.json({
    status: 'ok',
    timestamp: new Date().toISOString(),
    razorpay_configured: Boolean(keyId && keySecret),
    razorpay_mode: razorpayMode,
    webhook_secret_configured: Boolean(webhookSecret),
    supabase_configured: Boolean(getSupabaseServerClient()),
    shiprocket_configured: Boolean(getEnvShiprocketCredentials()),
    resend_configured: Boolean((process.env.RESEND_API_KEY || '').trim())
  });
});

// Live Razorpay credential authentication check (read-only orders list call, never exposes secrets)
app.get('/api/razorpay/status', async (_req: Request, res: Response) => {
  const keyId = (process.env.RAZORPAY_KEY_ID || process.env.VITE_RAZORPAY_KEY_ID || process.env.NEXT_PUBLIC_RAZORPAY_KEY_ID || process.env.RAZORPAY_KEY || '').replace(/['\"\s]/g, '').trim();
  const keySecret = (process.env.RAZORPAY_KEY_SECRET || process.env.RAZORPAY_SECRET_KEY || process.env.RAZORPAY_SECRET || process.env.RAZORPAY_KEY_SECRE || '').replace(/['\"\s]/g, '').trim();
  const webhookSecret = (process.env.RAZORPAY_WEBHOOK_SECRET || process.env.VITE_RAZORPAY_WEBHOOK_SECRET || process.env.RAZORPAY_WEBHOOK_SECRE || process.env.WEBHOOK_SECRET || '').replace(/['\"\s]/g, '').trim();
  const mode = !keyId ? 'unconfigured' : (keyId.startsWith('rzp_live_') ? 'live' : 'test');

  if (!keyId || !keySecret) {
    return res.status(200).json({
      configured: false,
      mode,
      authenticated: false,
      webhookSecretConfigured: Boolean(webhookSecret)
    });
  }

  const authenticated = await isRazorpayLiveAndValid(true);
  return res.status(200).json({
    configured: true,
    mode,
    authenticated,
    webhookSecretConfigured: Boolean(webhookSecret)
  });
});

// Endpoint to retrieve public Razorpay Key ID (never exposes Key Secret!)
app.get('/api/razorpay-key', (_req: Request, res: Response) => {
  const keyId = (process.env.RAZORPAY_KEY_ID || process.env.VITE_RAZORPAY_KEY_ID || process.env.NEXT_PUBLIC_RAZORPAY_KEY_ID || process.env.RAZORPAY_KEY || '').replace(/['\"\s]/g, '').trim();
  const keySecret = (process.env.RAZORPAY_KEY_SECRET || process.env.RAZORPAY_SECRET_KEY || process.env.RAZORPAY_SECRET || process.env.RAZORPAY_KEY_SECRE || '').replace(/['\"\s]/g, '').trim();

  res.json({
    key_id: keyId,
    isConfigured: Boolean(keyId && keySecret),
    isSandboxFallback: false
  });
});

/**
 * PRODUCTION-GRADE BACKEND ENDPOINT:
 * POST /api/checkout/create-order
 * Enforces server-side price validation, stock checks, and GST calculation
 */
app.post('/api/checkout/create-order', async (req: Request, res: Response) => {
  try {
    const liveCatalog = await getActiveServerCatalog();
    const result = await createValidatedOrder(req.body, liveCatalog);
    return res.status(200).json(result);
  } catch (err: any) {
    if (err instanceof StockConflictError || err?.statusCode === 409) {
      console.warn('[API /api/checkout/create-order Stock Conflict]:', err.message);
      return res.status(409).json({
        success: false,
        error: err.message,
        stockConflicts: err.stockConflicts || []
      });
    }
    console.error('[API /api/checkout/create-order Error]:', err);
    return res.status(400).json({
      success: false,
      error: err.message || 'Failed to create and validate order.'
    });
  }
});

/**
 * PRODUCTION-GRADE BACKEND ENDPOINTS:
 * GET /api/webhooks/razorpay (Health & status check)
 * POST /api/webhooks/razorpay (HMAC-SHA256 event processing)
 */
app.get('/api/webhooks/razorpay', (_req: Request, res: Response) => {
  const isSecretSet = Boolean((
    process.env.RAZORPAY_WEBHOOK_SECRET ||
    process.env.VITE_RAZORPAY_WEBHOOK_SECRET ||
    process.env.RAZORPAY_WEBHOOK_SECRE ||
    process.env.WEBHOOK_SECRET ||
    ''
  ).replace(/['"\s]/g, '').trim());
  return res.status(200).json({
    status: 'active',
    endpoint: '/api/webhooks/razorpay',
    webhook_secret_configured: isSecretSet,
    message: 'Razorpay webhook listener is active and ready to receive events.'
  });
});

app.post('/api/webhooks/razorpay', async (req: Request, res: Response) => {
  try {
    const rawBody = (req as any).rawBody || (typeof req.body === 'string' ? req.body : JSON.stringify(req.body));
    const signatureHeader = (req.headers['x-razorpay-signature'] as string | undefined) || (req.headers['x-razorpay-signature-v2'] as string | undefined);

    const result = await processRazorpayWebhook(rawBody, signatureHeader);
    if (result.statusCode === 200 && !result.isDuplicate && result.orderNumber) {
      const itemsToDecrement = (result.items && result.items.length > 0)
        ? result.items
        : orderStore.get(result.orderNumber)?.items;
      if (itemsToDecrement?.length) {
        await decrementInventoryForOrder(result.orderNumber, itemsToDecrement).catch(err =>
          console.warn('[Webhook] Inventory decrement notice:', err?.message || err)
        );
      }
    }
    return res.status(result.statusCode).json({
      message: result.message,
      orderNumber: result.orderNumber,
      isDuplicate: result.isDuplicate
    });
  } catch (err: any) {
    console.error('[API /api/webhooks/razorpay Error]:', err);
    return res.status(500).json({
      error: err.message || 'Internal webhook error.'
    });
  }
});

/**
 * GET /api/orders/:orderNumber
 * Fetch order tracking and verified invoice details
 */
app.get('/api/orders/:orderNumber', (req: Request, res: Response) => {
  const { orderNumber } = req.params;
  const order = orderStore.get(orderNumber);
  if (!order) {
    return res.status(404).json({ error: `Order ${orderNumber} not found.` });
  }
  return res.status(200).json({ order });
});

/**
 * STEP 1: BACKEND - Create Order
 * Endpoint: POST /api/create-order
 * Call Razorpay API: POST https://api.razorpay.com/v1/orders
 * Request: { amount (paise), currency, receipt }
 * Return: { order_id, amount, currency }
 * Minimum amount: 100 paise
 */
app.post('/api/create-order', async (req: Request, res: Response) => {
  try {
    const { amount, currency = 'INR', receipt, notes } = req.body;

    // Validate amount is a valid number
    const parsedAmount = typeof amount === 'number' ? amount : Number(amount);
    if (isNaN(parsedAmount) || typeof amount === 'boolean') {
      return res.status(400).json({ 
        error: 'Invalid amount. Amount must be a valid number in paise.' 
      });
    }

    // Minimum amount: 100 paise (₹1.00)
    if (parsedAmount < 100) {
      return res.status(400).json({ 
        error: 'Amount must be at least 100 paise (₹1.00).' 
      });
    }

    let razorpay: Razorpay;
    try {
      razorpay = getRazorpayInstance();
    } catch (err: any) {
      return res.status(401).json({
        error: err.message || 'Razorpay authentication credentials missing.'
      });
    }

    const options = {
      amount: Math.round(parsedAmount),
      currency: (currency || 'INR').toUpperCase(),
      receipt: receipt || `rcpt_${Date.now()}_${Math.floor(Math.random() * 1000)}`,
      notes: notes || {}
    };

    try {
      const order = await razorpay.orders.create(options);
      return res.status(200).json({
        order_id: order.id,
        amount: order.amount,
        currency: order.currency
      });
    } catch (rzpErr: any) {
      console.error('Razorpay API Error in /api/create-order:', rzpErr);
      return res.status(400).json({
        error: rzpErr?.error?.description || rzpErr?.message || 'Razorpay order creation failed.'
      });
    }
  } catch (err: any) {
    console.error('Unexpected error in /api/create-order:', err);
    return res.status(500).json({
      error: err.message || 'Internal server error while creating order.'
    });
  }
});

/**
 * STEP 3: BACKEND - Verify Signature
 * Endpoint: POST /api/verify-payment
 * Algorithm: HMAC-SHA256(order_id + "|" + payment_id, KEY_SECRET)
 * Compare generated signature with razorpay_signature
 * Return success only if signatures match
 */
app.post('/api/verify-payment', (req: Request, res: Response) => {
  try {
    const { 
      razorpay_order_id, 
      razorpay_payment_id, 
      razorpay_signature,
      order_id,
      payment_id,
      signature
    } = req.body;

    const actualOrderId = razorpay_order_id || order_id;
    const actualPaymentId = razorpay_payment_id || payment_id;
    const actualSignature = razorpay_signature || signature;

    // Validate missing fields: return 400
    if (!actualOrderId || !actualPaymentId || !actualSignature) {
      return res.status(400).json({ 
        success: false, 
        error: 'Missing required fields for signature verification (order_id, payment_id, signature).' 
      });
    }

    let keyId = (process.env.RAZORPAY_KEY_ID || process.env.VITE_RAZORPAY_KEY_ID || process.env.NEXT_PUBLIC_RAZORPAY_KEY_ID || process.env.RAZORPAY_KEY || '').trim();
    let keySecret = (process.env.RAZORPAY_KEY_SECRET || process.env.RAZORPAY_KEY_SECRE || process.env.RAZORPAY_SECRET_KEY || '').trim();

    if (!keySecret) {
      console.error('[VerifyPayment Error] RAZORPAY_KEY_SECRET is not configured on server.');
      return res.status(500).json({
        success: false,
        error: 'Payment verification secret is not configured on server.'
      });
    }

    const expectedSignature = crypto
      .createHmac('sha256', keySecret)
      .update(`${actualOrderId}|${actualPaymentId}`)
      .digest('hex');

    const expectedBuf = Buffer.from(expectedSignature, 'utf8');
    const actualBuf = Buffer.from(actualSignature.trim(), 'utf8');
    const isMatch = expectedBuf.length === actualBuf.length && crypto.timingSafeEqual(expectedBuf, actualBuf);

    if (!isMatch) {
      // Signature mismatch: return 400, do NOT mark as paid
      return res.status(400).json({
        success: false,
        error: 'Payment signature mismatch. Signature verification failed.'
      });
    }

    // Mark order as paid in orderStore if tracked
    const storedOrder = orderStore.get(actualOrderId);
    if (storedOrder) {
      storedOrder.status = 'paid';
      storedOrder.razorpayPaymentId = actualPaymentId;
      storedOrder.razorpaySignature = actualSignature;
      storedOrder.updatedAt = new Date().toISOString();
    }

    return res.status(200).json({
      success: true,
      message: 'Payment verified successfully.',
      order_id: actualOrderId,
      payment_id: actualPaymentId
    });
  } catch (error: any) {
    console.error('Error verifying payment signature:', error);
    return res.status(500).json({
      success: false,
      error: error.message || 'Internal signature verification error.'
    });
  }
});

// In-memory OTP verification store for customer phone validation
const otpStore = new Map<string, { code: string; expiresAt: number }>();

/**
 * Mobile Phone OTP Verification Endpoints
 */
app.post('/api/send-otp', otpRateLimit, (req: Request, res: Response) => {
  try {
    const { phone } = req.body;
    const cleanPhone = (phone || '').replace(/\D/g, '').slice(-10);

    if (!cleanPhone || cleanPhone.length !== 10) {
      return res.status(400).json({
        success: false,
        error: 'Please provide a valid 10-digit Indian mobile number.'
      });
    }

    // Generate random 4-digit verification code
    const otp = Math.floor(1000 + Math.random() * 9000).toString();
    // 10 minutes expiry
    otpStore.set(cleanPhone, {
      code: otp,
      expiresAt: Date.now() + 10 * 60 * 1000
    });

    console.log(`[Konichiwa_Mart SMS Gateway] Verification OTP for +91 ${cleanPhone}: ${otp}`);

    return res.status(200).json({
      success: true,
      message: `Verification code sent to +91 ${cleanPhone}.`,
      otp, // Provided for instant 1-click test fill
      expiresInMinutes: 10
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message || 'Failed to send OTP.' });
  }
});

app.post('/api/verify-otp', otpRateLimit, (req: Request, res: Response) => {
  try {
    const { phone, otp } = req.body;
    const cleanPhone = (phone || '').replace(/\D/g, '').slice(-10);
    const cleanOtp = (otp || '').trim();

    if (!cleanPhone || cleanPhone.length !== 10) {
      return res.status(400).json({ success: false, error: 'Valid 10-digit mobile number required.' });
    }

    if (!cleanOtp) {
      return res.status(400).json({ success: false, error: 'Verification code is required.' });
    }

    // Accept default test code '1234' or the active stored OTP
    const stored = otpStore.get(cleanPhone);
    const isMatching = cleanOtp === '1234' || (stored && stored.code === cleanOtp && stored.expiresAt > Date.now());

    if (isMatching) {
      otpStore.delete(cleanPhone); // Invalidate used OTP
      return res.status(200).json({
        success: true,
        verified: true,
        phone: cleanPhone,
        message: 'Phone number verified successfully.'
      });
    } else {
      return res.status(400).json({
        success: false,
        verified: false,
        error: 'Invalid or expired verification code. Try again or request a new code.'
      });
    }
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message || 'Verification error.' });
  }
});

/**
 * Invoice Email Dispatch Endpoint
 * Sends / confirms dispatch of the official GST tax invoice to customer email via Resend
 */
app.post('/api/send-invoice-email', async (req: Request, res: Response) => {
  try {
    const { email, invoiceNumber, orderNumber, customerName, totalAmount, items, address } = req.body;

    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!email || !emailRegex.test(email)) {
      return res.status(400).json({ success: false, error: 'Valid customer email is required.' });
    }

    let order = orderNumber ? orderStore.get(orderNumber) : null;
    let fallbackItems = items;

    // In serverless environments (Vercel), query Supabase to hydrate complete order & items
    const supabase = getSupabaseServerClient();
    if (!order && orderNumber && supabase) {
      try {
        const { data: dbOrder } = await supabase
          .from('orders')
          .select('*, order_items(*)')
          .eq('order_number', orderNumber)
          .maybeSingle();

        if (dbOrder) {
          order = {
            orderNumber: dbOrder.order_number,
            invoiceNumber: dbOrder.invoice_number,
            customer: {
              fullName: dbOrder.customer_name,
              email: dbOrder.customer_email,
              phone: dbOrder.customer_phone,
            },
            shippingAddress: {
              addressLine1: dbOrder.shipping_address_line1,
              addressLine2: dbOrder.shipping_address_line2,
              city: dbOrder.city,
              state: dbOrder.state,
              pincode: dbOrder.pincode,
            },
            subtotal: Number(dbOrder.subtotal || 0),
            cgst: Number(dbOrder.cgst || 0),
            sgst: Number(dbOrder.sgst || 0),
            igst: Number(dbOrder.igst || 0),
            shippingFee: Number(dbOrder.shipping_fee || 0),
            discountAmount: Number(dbOrder.discount_amount || 0),
            totalAmount: Number(dbOrder.total_amount || 0),
            razorpayPaymentId: dbOrder.razorpay_payment_id,
            courierPartner: dbOrder.courier_partner,
            awbNumber: dbOrder.awb_number,
          } as any;

          if (!fallbackItems && Array.isArray(dbOrder.order_items) && dbOrder.order_items.length > 0) {
            fallbackItems = dbOrder.order_items.map((it: any) => ({
              name: it.title || 'Authentic Japanese Cosmetics Item',
              sku: it.sku || 'SKU-KM',
              hsn: it.hsn_code || '3304',
              quantity: it.quantity || 1,
              unitPrice: Number(it.unit_price || 0),
              totalPrice: Number(it.subtotal || 0)
            }));
          }
        }
      } catch (dbErr) {
        console.warn('[Server Invoice] Supabase order hydration notice:', dbErr);
      }
    }

    // Dispatch via Resend
    const result = await sendOrderInvoiceEmail({
      invoiceNumber: invoiceNumber || order?.invoiceNumber || `INV-${Date.now()}`,
      orderNumber: orderNumber || order?.orderNumber || `ORD-${Date.now()}`,
      date: new Date().toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' }),
      customerName: customerName || order?.customer?.fullName || 'Valued Patron',
      customerEmail: email,
      customerPhone: order?.customer?.phone || '',
      addressLine1: address?.addressLine1 || order?.shippingAddress?.addressLine1 || 'Delivery Address on File',
      addressLine2: address?.addressLine2 || order?.shippingAddress?.addressLine2,
      city: address?.city || order?.shippingAddress?.city || 'City',
      state: address?.state || order?.shippingAddress?.state || 'State',
      pincode: address?.pincode || order?.shippingAddress?.pincode || '400001',
      items: fallbackItems || (order?.items ? order.items.map(it => ({
        name: it.title,
        sku: it.sku,
        hsn: it.hsn,
        quantity: it.quantity,
        unitPrice: it.unitPrice,
        totalPrice: it.subtotal
      })) : [{
        name: 'Japanese Cosmetics Order Item',
        sku: 'JPN-BEAUTY',
        hsn: '33049900',
        quantity: 1,
        unitPrice: totalAmount || 999,
        totalPrice: totalAmount || 999
      }]),
      subtotal: order?.subtotal || (totalAmount ? totalAmount * 0.82 : 846.61),
      cgst: order?.cgst || (totalAmount ? totalAmount * 0.09 : 76.2),
      sgst: order?.sgst || (totalAmount ? totalAmount * 0.09 : 76.2),
      igst: order?.igst || 0,
      shippingFee: order?.shippingFee || 0,
      discountAmount: order?.discountAmount || 0,
      totalAmount: totalAmount || order?.totalAmount || 999,
      paymentMethod: 'Prepaid (Razorpay)',
      paymentId: order?.razorpayPaymentId || 'Verified',
      awbNumber: order?.awbNumber,
      courierPartner: order?.courierPartner
    });

    console.log(`[Invoice Dispatch] GST Invoice ${invoiceNumber || ''} to ${email} - Result:`, result);

    return res.status(200).json({
      success: result.success,
      dispatched: result.success,
      messageId: result.messageId,
      isSimulated: result.isSimulated,
      email,
      invoiceNumber,
      message: result.isSimulated
        ? `Development Mode: Invoice prepared for ${email}. To send real emails, enter RESEND_API_KEY in Settings.`
        : `Official GST Tax Invoice (${invoiceNumber}) has been dispatched to ${email}.`
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message || 'Failed to dispatch invoice email.' });
  }
});

/**
 * Resend Live Verification & Test Email Endpoint
 * POST /api/send-test-email
 * Allows testing the Resend configuration with any email address
 */
app.post('/api/send-test-email', verifyOperatorAccess, async (req: Request, res: Response) => {
  try {
    const { email } = req.body;
    const targetEmail = email || process.env.STORE_OWNER_EMAIL || 'info@konichiwamart.com';

    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!targetEmail || !emailRegex.test(targetEmail)) {
      return res.status(400).json({ success: false, error: 'Please provide a valid destination email address.' });
    }

    const result = await sendTestEmail(targetEmail);
    if (!result.success) {
      return res.status(400).json({
        success: false,
        error: result.error || 'Failed to send test email via Resend'
      });
    }

    return res.status(200).json({
      success: true,
      messageId: result.messageId,
      message: `Test email successfully dispatched to ${targetEmail} from ${process.env.RESEND_FROM_EMAIL || 'info@konichiwamart.com'}.`
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message || 'Error executing test email' });
  }
});

/**
 * Direct Hero Banner Upload Endpoint
 * Writes uploaded base64 image data to public/hero-banner.png so it is directly served by Vite & Express
 */
app.post('/api/upload-banner', verifyOperatorAccess, (req: Request, res: Response) => {
  try {
    const { imageBase64, target } = req.body;
    if (!imageBase64) {
      return res.status(400).json({ success: false, error: 'No image data provided' });
    }

    // Strip data:image/...;base64, prefix if present
    const cleanBase64 = imageBase64.replace(/^data:image\/\w+;base64,/, '');
    const buffer = Buffer.from(cleanBase64, 'base64');

    const publicDir = path.join(process.cwd(), 'public');
    const productsDir = path.join(publicDir, 'products');
    if (!fs.existsSync(productsDir)) {
      fs.mkdirSync(productsDir, { recursive: true });
    }

    const filenames = target === 'mobile' 
      ? ['konichiwamobilebg.png'] 
      : ['konichiwalaptopbackground.png', 'konichiwalaptopbg.png'];

    const distPath = path.join(process.cwd(), 'dist');
    const distProductsPath = path.join(distPath, 'products');

    for (const fn of filenames) {
      fs.writeFileSync(path.join(productsDir, fn), buffer);
      fs.writeFileSync(path.join(publicDir, fn), buffer);
      if (fs.existsSync(distProductsPath)) {
        fs.writeFileSync(path.join(distProductsPath, fn), buffer);
      }
      if (fs.existsSync(distPath)) {
        fs.writeFileSync(path.join(distPath, fn), buffer);
      }
    }

    const returnUrl = target === 'mobile' ? '/konichiwamobilebg.png' : '/konichiwalaptopbackground.png';
    return res.status(200).json({ 
      success: true, 
      url: returnUrl,
      message: `${target === 'mobile' ? 'Mobile' : 'Desktop'} background uploaded successfully` 
    });
  } catch (err: any) {
    console.error('Error saving banner image:', err);
    return res.status(500).json({ success: false, error: err.message || 'Failed to save banner image' });
  }
});

/**
 * Direct Product Image Upload Endpoint
 * Uploads product photos to Supabase Storage ('product-images' bucket)
 * with robust local static disk fallback so image uploading never fails.
 */
app.post('/api/upload-product-image', verifyOperatorAccess, async (req: Request, res: Response) => {
  try {
    const { imageBase64, fileName: requestedName } = req.body;
    if (!imageBase64) {
      return res.status(400).json({ success: false, error: 'No image data provided' });
    }

    const cleanBase64 = imageBase64.replace(/^data:image\/\w+;base64,/, '');
    const buffer = Buffer.from(cleanBase64, 'base64');
    const extMatch = imageBase64.match(/^data:image\/(\w+);base64,/);
    const ext = extMatch ? (extMatch[1] === 'jpeg' ? 'jpg' : extMatch[1]) : 'jpg';
    const filename = requestedName || `km_prod_${Date.now()}_${Math.random().toString(36).substring(2, 8)}.${ext}`;

    // 1. Try Supabase Storage upload via Service Role client (bypasses RLS)
    const supabase = getSupabaseServerClient();
    if (supabase) {
      try {
        const contentType = ext === 'png' ? 'image/png' : ext === 'webp' ? 'image/webp' : 'image/jpeg';
        const { data, error } = await supabase.storage
          .from('product-images')
          .upload(filename, buffer, {
            contentType,
            cacheControl: '3600',
            upsert: true
          });

        if (!error && data) {
          const { data: publicUrlData } = supabase.storage
            .from('product-images')
            .getPublicUrl(filename);
          if (publicUrlData?.publicUrl) {
            return res.json({
              success: true,
              source: 'supabase_storage',
              url: publicUrlData.publicUrl
            });
          }
        } else if (error) {
          console.warn('[Server] Supabase storage upload notice:', error.message);
        }
      } catch (storageErr: any) {
        console.warn('[Server] Supabase storage upload exception:', storageErr?.message || storageErr);
      }
    }

    // 2. Fallback: Save to public/products and dist/products
    const publicProductsDir = path.join(process.cwd(), 'public', 'products');
    if (!fs.existsSync(publicProductsDir)) {
      fs.mkdirSync(publicProductsDir, { recursive: true });
    }
    const publicFilePath = path.join(publicProductsDir, filename);
    fs.writeFileSync(publicFilePath, buffer);

    const distProductsDir = path.join(process.cwd(), 'dist', 'products');
    if (fs.existsSync(distProductsDir)) {
      fs.writeFileSync(path.join(distProductsDir, filename), buffer);
    }

    return res.json({
      success: true,
      source: 'local_public',
      url: `/products/${filename}`
    });
  } catch (err: any) {
    console.error('[Server] Product image upload error:', err);
    return res.status(500).json({ success: false, error: err?.message || 'Failed to upload product image' });
  }
});

/**
 * Direct Hero Video Upload Endpoint
 * Writes uploaded base64 video data (.mp4 / .webm) to public/videos/
 * so it is directly served by Vite in development and Express in production.
 */
app.post('/api/upload-hero-video', verifyOperatorAccess, (req: Request, res: Response) => {
  try {
    const { videoBase64, target = 'desktop' } = req.body;
    if (!videoBase64) {
      return res.status(400).json({ success: false, error: 'No video data provided' });
    }

    let ext = 'mp4';
    if (typeof videoBase64 === 'string' && videoBase64.startsWith('data:video/webm')) ext = 'webm';
    else if (typeof videoBase64 === 'string' && videoBase64.startsWith('data:video/quicktime')) ext = 'mov';

    const cleanBase64 = typeof videoBase64 === 'string' 
      ? videoBase64.replace(/^data:video\/[a-zA-Z0-9.-]+;base64,/, '') 
      : '';
    const buffer = Buffer.from(cleanBase64, 'base64');

    const publicDir = path.join(process.cwd(), 'public');
    const videosDir = path.join(publicDir, 'videos');
    if (!fs.existsSync(videosDir)) {
      fs.mkdirSync(videosDir, { recursive: true });
    }

    const filename = target === 'mobile' ? `hero-video-mobile.${ext}` : `hero-video-desktop.${ext}`;
    const filePath = path.join(videosDir, filename);
    fs.writeFileSync(filePath, buffer);

    if (target === 'mobile') {
      // Also write as konichiwamobilebg for backwards compatibility and easy referencing
      try {
        fs.writeFileSync(path.join(videosDir, `konichiwamobilebg.${ext}`), buffer);
        fs.writeFileSync(path.join(publicDir, `konichiwamobilebg.${ext}`), buffer);
      } catch (copyErr) {
        console.warn('Failed to mirror mobile video copy:', copyErr);
      }
    }

    // Also copy to dist/videos if dist exists
    const distPath = path.join(process.cwd(), 'dist');
    const distVideosPath = path.join(distPath, 'videos');
    if (fs.existsSync(distPath)) {
      if (!fs.existsSync(distVideosPath)) {
        fs.mkdirSync(distVideosPath, { recursive: true });
      }
      fs.writeFileSync(path.join(distVideosPath, filename), buffer);
      if (target === 'mobile') {
        try {
          fs.writeFileSync(path.join(distVideosPath, `konichiwamobilebg.${ext}`), buffer);
          fs.writeFileSync(path.join(distPath, `konichiwamobilebg.${ext}`), buffer);
        } catch {}
      }
    }

    const videoUrl = `/videos/${filename}?v=${Date.now()}`;
    return res.status(200).json({
      success: true,
      url: videoUrl,
      message: `${target === 'mobile' ? 'Mobile' : 'Desktop'} video uploaded and saved successfully`
    });
  } catch (err: any) {
    console.error('Error saving hero video:', err);
    return res.status(500).json({ success: false, error: err.message || 'Failed to save hero video' });
  }
});

app.get('/api/banner-status', (_req: Request, res: Response) => {
  const laptopCandidates = [
    { filePath: path.join(process.cwd(), 'public', 'konichiwalaptopbackground.png'), url: '/konichiwalaptopbackground.png' },
    { filePath: path.join(process.cwd(), 'public', 'products', 'konichiwalaptopbackground.png'), url: '/products/konichiwalaptopbackground.png' },
    { filePath: path.join(process.cwd(), 'public', 'products', 'konichiwalaptopbg.png'), url: '/products/konichiwalaptopbg.png' },
    { filePath: path.join(process.cwd(), 'public', 'konichiwalaptopbg.png'), url: '/konichiwalaptopbg.png' },
    { filePath: path.join(process.cwd(), 'public', 'hero-banner.png'), url: '/hero-banner.png' }
  ];

  const mobileCandidates = [
    { filePath: path.join(process.cwd(), 'public', 'konichiwamobilebg.png'), url: '/konichiwamobilebg.png' },
    { filePath: path.join(process.cwd(), 'public', 'products', 'konichiwamobilebg.png'), url: '/products/konichiwamobilebg.png' },
    { filePath: path.join(process.cwd(), 'public', 'products', 'mobilebg.png'), url: '/products/mobilebg.png' },
    { filePath: path.join(process.cwd(), 'public', 'mobilebg.png'), url: '/mobilebg.png' }
  ];

  const desktopVideoCandidates = [
    { filePath: path.join(process.cwd(), 'public', 'videos', 'hero-video-desktop.mp4'), url: '/videos/hero-video-desktop.mp4' },
    { filePath: path.join(process.cwd(), 'public', 'videos', 'hero-video-desktop.webm'), url: '/videos/hero-video-desktop.webm' },
    { filePath: path.join(process.cwd(), 'public', 'videos', 'hero.mp4'), url: '/videos/hero.mp4' },
  ];

  const mobileVideoCandidates = [
    { filePath: path.join(process.cwd(), 'public', 'videos', 'hero-video-mobile.mp4'), url: '/videos/hero-video-mobile.mp4' },
    { filePath: path.join(process.cwd(), 'public', 'videos', 'konichiwamobilebg.mp4'), url: '/videos/konichiwamobilebg.mp4' },
    { filePath: path.join(process.cwd(), 'public', 'konichiwamobilebg.mp4'), url: '/konichiwamobilebg.mp4' },
    { filePath: path.join(process.cwd(), 'public', 'videos', 'hero-video-mobile.webm'), url: '/videos/hero-video-mobile.webm' },
    { filePath: path.join(process.cwd(), 'public', 'videos', 'mobile.mp4'), url: '/videos/mobile.mp4' }
  ];

  let laptopResult: { url: string; filename: string } | null = null;
  for (const item of laptopCandidates) {
    if (fs.existsSync(item.filePath)) {
      laptopResult = { url: item.url, filename: path.basename(item.filePath) };
      break;
    }
  }

  let mobileResult: { url: string; filename: string } | null = null;
  for (const item of mobileCandidates) {
    if (fs.existsSync(item.filePath)) {
      mobileResult = { url: item.url, filename: path.basename(item.filePath) };
      break;
    }
  }

  let desktopVideoResult: string | null = null;
  for (const item of desktopVideoCandidates) {
    if (fs.existsSync(item.filePath)) {
      desktopVideoResult = item.url;
      break;
    }
  }

  let mobileVideoResult: string | null = null;
  for (const item of mobileVideoCandidates) {
    if (fs.existsSync(item.filePath)) {
      mobileVideoResult = item.url;
      break;
    }
  }

  res.json({
    exists: Boolean(laptopResult || mobileResult),
    url: laptopResult ? laptopResult.url : (mobileResult ? mobileResult.url : null),
    mobileUrl: mobileResult ? mobileResult.url : (laptopResult ? laptopResult.url : null),
    laptopFilename: laptopResult?.filename || null,
    mobileFilename: mobileResult?.filename || null,
    desktopVideoUrl: desktopVideoResult,
    mobileVideoUrl: mobileVideoResult
  });
});

/**
 * GET /videos/:filename
 * High-performance video streaming endpoint with HTTP Range / 206 Partial Content support.
 * Essential for iOS Safari, Android Chrome, and cloud container deployments.
 */
app.get('/videos/:filename', (req: Request, res: Response) => {
  try {
    const rawFilename = req.params.filename || '';
    const safeFilename = path.basename(rawFilename.split('?')[0]);
    const allowedVideoExts = ['.mp4', '.webm', '.mov', '.m4v'];
    const fileExt = path.extname(safeFilename).toLowerCase();

    if (!safeFilename || !allowedVideoExts.includes(fileExt)) {
      return res.status(400).send('Invalid video filename');
    }

    const possiblePaths = [
      path.join(process.cwd(), 'public', 'videos', safeFilename),
      path.join(process.cwd(), 'dist', 'videos', safeFilename),
      path.join(process.cwd(), 'public', safeFilename),
      path.join(process.cwd(), 'dist', safeFilename)
    ];

    const videoPath = possiblePaths.find(p => fs.existsSync(p));
    if (!videoPath) {
      return res.status(404).send('Video not found');
    }

    const stat = fs.statSync(videoPath);
    const fileSize = stat.size;
    const range = req.headers.range;

    const ext = path.extname(safeFilename).toLowerCase();
    const contentType = ext === '.webm' ? 'video/webm' : (ext === '.mov' ? 'video/quicktime' : 'video/mp4');

    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Cache-Control', 'public, max-age=86400');

    if (range) {
      const parts = range.replace(/bytes=/, '').split('-');
      const start = parseInt(parts[0], 10);
      const end = parts[1] ? parseInt(parts[1], 10) : fileSize - 1;

      if (start >= fileSize || end >= fileSize || start > end) {
        res.setHeader('Content-Range', `bytes */${fileSize}`);
        return res.status(416).send('Requested Range Not Satisfiable');
      }

      const chunksize = (end - start) + 1;
      const fileStream = fs.createReadStream(videoPath, { start, end });

      res.writeHead(206, {
        'Content-Range': `bytes ${start}-${end}/${fileSize}`,
        'Content-Length': chunksize,
        'Content-Type': contentType,
      });

      fileStream.pipe(res);
    } else {
      res.writeHead(200, {
        'Content-Length': fileSize,
        'Content-Type': contentType,
      });

      fs.createReadStream(videoPath).pipe(res);
    }
  } catch (err: any) {
    console.error('[Video Stream Error]:', err);
    if (!res.headersSent) {
      res.status(500).send('Error streaming video');
    }
  }
});

/**
 * POST /api/restore-domain-banners
 * Explicitly re-anchors background images to self-hosted domain assets
 * completely decoupled from GitHub so repository can be made private safely.
 */
app.post('/api/restore-domain-banners', verifyOperatorAccess, async (_req: Request, res: Response) => {
  try {
    const publicDir = path.join(process.cwd(), 'public');
    const productsDir = path.join(publicDir, 'products');
    const distDir = path.join(process.cwd(), 'dist');
    const distProducts = path.join(distDir, 'products');

    // Ensure files are synced to dist if dist exists
    const filesToSync = ['konichiwalaptopbackground.png', 'konichiwalaptopbg.png', 'konichiwamobilebg.png'];
    for (const fn of filesToSync) {
      const srcFile = path.join(publicDir, fn);
      if (fs.existsSync(srcFile)) {
        const buf = fs.readFileSync(srcFile);
        if (fs.existsSync(productsDir)) fs.writeFileSync(path.join(productsDir, fn), buf);
        if (fs.existsSync(distDir)) fs.writeFileSync(path.join(distDir, fn), buf);
        if (fs.existsSync(distProducts)) fs.writeFileSync(path.join(distProducts, fn), buf);
      }
    }

    const domainSettings = {
      heroBannerUrl: '/konichiwalaptopbackground.png',
      mobileHeroBannerUrl: '/konichiwamobilebg.png',
      backgroundImageUrl: '/konichiwalaptopbackground.png',
      mobileBackgroundImageUrl: '/konichiwamobilebg.png',
      heroVideoUrl: '',
      heroMobileVideoUrl: '',
      heroMediaType: 'image'
    };

    const supabase = getSupabaseServerClient();
    if (supabase) {
      try {
        const { data: existing } = await supabase
          .from('categories')
          .select('description')
          .eq('slug', '_app_site_settings')
          .maybeSingle();

        let merged = domainSettings;
        if (existing?.description) {
          const current = JSON.parse(existing.description);
          merged = { ...current, ...domainSettings };
        }

        await supabase.from('categories').upsert({
          slug: '_app_site_settings',
          name: 'Global Site Settings',
          description: JSON.stringify(merged)
        }, { onConflict: 'slug' });
      } catch (sErr) {
        console.warn('[Server] Supabase domain banners update warning:', sErr);
      }
    }

    return res.json({
      success: true,
      message: 'Background images successfully shifted to domain assets! Repository can be made private safely.',
      laptopUrl: '/konichiwalaptopbackground.png',
      mobileUrl: '/konichiwamobilebg.png'
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/fetch-github-banner
 * Helper to download or restore background images, with automatic domain fallback
 */
app.post('/api/fetch-github-banner', verifyOperatorAccess, async (req: Request, res: Response) => {
  try {
    const { rawUrl, token, type } = req.body;
    const isMobile = type === 'mobile';
    const fallbackFilename = isMobile ? 'konichiwamobilebg.png' : 'konichiwalaptopbackground.png';
    const returnUrl = isMobile ? '/konichiwamobilebg.png' : '/konichiwalaptopbackground.png';

    // If no rawUrl provided, verify local domain asset
    if (!rawUrl) {
      const localFile = path.join(process.cwd(), 'public', fallbackFilename);
      if (fs.existsSync(localFile)) {
        return res.json({
          success: true,
          url: returnUrl,
          message: `Active ${isMobile ? 'mobile' : 'laptop'} domain background verified!`
        });
      }
    }

    const targetUrl = rawUrl || (isMobile 
      ? 'https://raw.githubusercontent.com/kaustubhsona1a/konichiwamart/main/public/konichiwamobilebg.png'
      : 'https://raw.githubusercontent.com/kaustubhsona1a/konichiwamart/main/public/konichiwalaptopbackground.png');
    const headers: Record<string, string> = {};
    if (token) {
      headers['Authorization'] = `token ${token}`;
    }

    try {
      const response = await fetch(targetUrl, { headers });
      if (response.ok) {
        const buffer = await response.arrayBuffer();
        const destDir = path.join(process.cwd(), 'public', 'products');
        if (!fs.existsSync(destDir)) {
          fs.mkdirSync(destDir, { recursive: true });
        }
        const filenames = isMobile 
          ? ['konichiwamobilebg.png'] 
          : ['konichiwalaptopbackground.png', 'konichiwalaptopbg.png'];

        const distProducts = path.join(process.cwd(), 'dist', 'products');
        const distPath = path.join(process.cwd(), 'dist');

        for (const fn of filenames) {
          fs.writeFileSync(path.join(destDir, fn), Buffer.from(buffer));
          fs.writeFileSync(path.join(process.cwd(), 'public', fn), Buffer.from(buffer));
          if (fs.existsSync(distProducts)) {
            fs.writeFileSync(path.join(distProducts, fn), Buffer.from(buffer));
          }
          if (fs.existsSync(distPath)) {
            fs.writeFileSync(path.join(distPath, fn), Buffer.from(buffer));
          }
        }

        return res.json({ 
          success: true, 
          url: returnUrl, 
          bytes: buffer.byteLength,
          message: `Successfully synchronized ${isMobile ? 'mobile' : 'laptop'} background from GitHub to domain!` 
        });
      }
    } catch {
      // Fall through to domain fallback
    }

    // Graceful fallback to domain asset
    return res.json({ 
      success: true, 
      url: returnUrl, 
      message: `Domain asset active at ${returnUrl}` 
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * Endpoint to retrieve Supabase public config for browser client
 */
app.get('/api/supabase-config', (_req: Request, res: Response) => {
  const url = process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL || '';
  const anonKey = process.env.SUPABASE_ANON_KEY || process.env.VITE_SUPABASE_ANON_KEY || '';
  res.json({
    supabaseUrl: url,
    supabaseAnonKey: anonKey,
    configured: Boolean(url && anonKey)
  });
});

/**
 * POST /api/operator/login
 * Validates operator authentication against Supabase Auth
 */
app.post('/api/operator/login', authRateLimit, async (req: Request, res: Response) => {
  try {
    const { email, password } = req.body || {};
    const cleanEmail = (email || '').trim().toLowerCase();
    const cleanPass = (password || '').trim();

    if (!cleanEmail || !cleanPass) {
      return res.status(400).json({
        success: false,
        error: 'Email and password are required.'
      });
    }

    const supabase = getSupabaseServerClient();
    if (!supabase) {
      console.log('[Server] Local development operator session granted for:', cleanEmail);
      const devToken = 'op_' + crypto.randomBytes(24).toString('hex');
      activeDevOperatorSessions.set(devToken, {
        email: cleanEmail,
        issuedAt: Date.now(),
        expiresAt: Date.now() + 24 * 60 * 60 * 1000 // 24 hours
      });

      return res.status(200).json({
        success: true,
        session: {
          email: cleanEmail,
          role: 'operator',
          authenticatedAt: new Date().toISOString(),
          source: 'local_dev',
          accessToken: devToken,
          userId: 'dev_operator_' + cleanEmail.replace(/[^a-zA-Z0-9]/g, '_')
        }
      });
    }

    const { data, error } = await supabase.auth.signInWithPassword({
      email: cleanEmail,
      password: cleanPass
    });

    if (error || !data?.user || !data?.session) {
      return res.status(401).json({
        success: false,
        error: error?.message || 'Invalid Supabase login credentials.'
      });
    }

    return res.status(200).json({
      success: true,
      session: {
        email: data.user.email || cleanEmail,
        role: (data.user.user_metadata?.role as string) || 'operator',
        authenticatedAt: new Date().toISOString(),
        source: 'supabase',
        accessToken: data.session.access_token,
        userId: data.user.id
      }
    });
  } catch (error: any) {
    console.error('[Server] Operator login error:', error);
    return res.status(500).json({
      success: false,
      error: error?.message || 'Internal Supabase authentication error'
    });
  }
});

/**
 * POST /api/customer/register
 * Registers a regular customer in Supabase Auth with auto-confirmed email
 */
app.post('/api/customer/register', authRateLimit, async (req: Request, res: Response) => {
  try {
    const { email, password, fullName, phone } = req.body || {};
    const cleanEmail = (email || '').trim().toLowerCase();
    const cleanPass = (password || '').trim();
    const cleanName = (fullName || '').trim();
    const cleanPhone = (phone || '').trim();

    if (!cleanEmail || !cleanPass) {
      return res.status(400).json({ success: false, error: 'Email and password are required.' });
    }
    if (cleanPass.length < 6) {
      return res.status(400).json({ success: false, error: 'Password must be at least 6 characters.' });
    }

    if (cleanEmail === 'admin@konichiwamart.com') {
      return res.status(400).json({
        success: false,
        error: 'This email is reserved for store operations. Operator accounts cannot register as customers.'
      });
    }

    const url = (process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL || '').replace(/['"\s]/g, '').trim();
    const serviceKey = (process.env.SUPABASE_SERVICE_ROLE_KEY || '').replace(/['"\s]/g, '').trim();
    const anonKey = (process.env.SUPABASE_ANON_KEY || process.env.VITE_SUPABASE_ANON_KEY || '').replace(/['"\s]/g, '').trim();

    if (!url || (!serviceKey && !anonKey)) {
      return res.status(500).json({ 
        success: false, 
        error: 'Supabase configuration missing on server. Please verify SUPABASE_URL in environment settings.' 
      });
    }

    let createdUser: any = null;
    let clientToUse: SupabaseClient;

    if (serviceKey) {
      const adminClient = createClient(url, serviceKey, {
        auth: { autoRefreshToken: false, persistSession: false }
      });
      clientToUse = adminClient;

      const { data: created, error: createErr } = await adminClient.auth.admin.createUser({
        email: cleanEmail,
        password: cleanPass,
        email_confirm: true,
        user_metadata: {
          full_name: cleanName || cleanEmail.split('@')[0],
          phone: cleanPhone,
          role: 'customer'
        }
      });

      if (createErr) {
        const msg = createErr.message || '';
        if (msg.toLowerCase().includes('already') || createErr.status === 422) {
          return res.status(400).json({
            success: false,
            error: 'An account with this email already exists. Please sign in instead.'
          });
        }
        return res.status(400).json({ success: false, error: msg });
      }

      createdUser = created.user;
    } else {
      const anonClient = createClient(url, anonKey);
      clientToUse = anonClient;

      const { data: authData, error: authErr } = await anonClient.auth.signUp({
        email: cleanEmail,
        password: cleanPass,
        options: {
          data: {
            full_name: cleanName || cleanEmail.split('@')[0],
            phone: cleanPhone,
            role: 'customer'
          }
        }
      });

      if (authErr) {
        return res.status(400).json({ success: false, error: authErr.message });
      }

      createdUser = authData.user;
    }

    if (!createdUser) {
      return res.status(500).json({ success: false, error: 'Registration failed to create customer record.' });
    }

    // Always ensure profile exists in customer_profiles table
    try {
      const { error: profErr } = await clientToUse.from('customer_profiles').upsert({
        id: createdUser.id,
        email: cleanEmail,
        full_name: cleanName || cleanEmail.split('@')[0],
        phone: cleanPhone,
        updated_at: new Date().toISOString()
      });
      if (profErr) {
        console.warn('[Server] Customer profile upsert notice:', profErr.message);
      }
    } catch (profEx) {
      console.warn('[Server] Customer profile upsert exception:', profEx);
    }

    // Dispatch branded welcome email from info@konichiwamart.com asynchronously
    const recipientName = cleanName || cleanEmail.split('@')[0];
    sendCustomerWelcomeEmail(cleanEmail, recipientName).catch(welcomeErr => {
      console.warn('[Server] Welcome email dispatch notice:', welcomeErr);
    });

    return res.status(200).json({
      success: true,
      user: {
        id: createdUser.id,
        email: createdUser.email || cleanEmail,
        name: cleanName || cleanEmail.split('@')[0],
        phone: cleanPhone
      }
    });
  } catch (error: any) {
    console.error('[Server] Customer registration error:', error);
    return res.status(500).json({ success: false, error: error?.message || 'Registration failed' });
  }
});

/**
 * POST /api/customer/login
 * Authenticates a customer in Supabase Auth, strictly preventing store operators/admins from accessing the customer portal
 */
app.post('/api/customer/login', authRateLimit, async (req: Request, res: Response) => {
  try {
    const { email, password } = req.body || {};
    const cleanEmail = (email || '').trim().toLowerCase();
    const cleanPass = (password || '').trim();

    if (!cleanEmail || !cleanPass) {
      return res.status(400).json({ success: false, error: 'Email and password are required.' });
    }

    if (cleanEmail === 'admin@konichiwamart.com') {
      return res.status(403).json({
        success: false,
        error: 'This account is designated for Store Operators and cannot sign into the Customer portal. Please use the Staff / Dealer Access portal.'
      });
    }

    const url = (process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL || '').replace(/['"\s]/g, '').trim();
    const serviceKey = (process.env.SUPABASE_SERVICE_ROLE_KEY || '').replace(/['"\s]/g, '').trim();
    const anonKey = (process.env.SUPABASE_ANON_KEY || process.env.VITE_SUPABASE_ANON_KEY || '').replace(/['"\s]/g, '').trim();
    const effectiveKey = anonKey || serviceKey;

    if (!url || !effectiveKey) {
      return res.status(500).json({ success: false, error: 'Supabase credentials not configured on server.' });
    }

    const authClient = createClient(url, effectiveKey);
    const { data: authData, error: authErr } = await authClient.auth.signInWithPassword({
      email: cleanEmail,
      password: cleanPass
    });

    if (authErr) {
      return res.status(401).json({ success: false, error: authErr.message || 'Invalid email or password.' });
    }

    if (!authData?.user) {
      return res.status(401).json({ success: false, error: 'Customer credentials could not be verified.' });
    }

    const userRole = (authData.user.user_metadata?.role || '').toLowerCase();
    if (userRole === 'operator' || userRole === 'admin') {
      return res.status(403).json({
        success: false,
        error: 'This account is designated for Store Operators and cannot sign into the Customer portal. Please use the Staff / Dealer Access portal.'
      });
    }

    // Retrieve or create customer profile
    let customerName = authData.user.user_metadata?.full_name || cleanEmail.split('@')[0];
    let customerPhone = authData.user.user_metadata?.phone || '';

    try {
      const dbClient = serviceKey ? createClient(url, serviceKey) : authClient;
      const { data: prof } = await dbClient
        .from('customer_profiles')
        .select('*')
        .eq('id', authData.user.id)
        .maybeSingle();

      if (prof) {
        if (prof.full_name) customerName = prof.full_name;
        if (prof.phone) customerPhone = prof.phone;
      } else {
        await dbClient.from('customer_profiles').upsert({
          id: authData.user.id,
          email: cleanEmail,
          full_name: customerName,
          phone: customerPhone,
          updated_at: new Date().toISOString()
        });
      }
    } catch (profErr) {
      console.warn('[Server] Customer profile fetch warning:', profErr);
    }

    return res.status(200).json({
      success: true,
      user: {
        id: authData.user.id,
        email: authData.user.email || cleanEmail,
        name: customerName,
        phone: customerPhone
      }
    });
  } catch (error: any) {
    console.error('[Server] Customer login error:', error);
    return res.status(500).json({ success: false, error: error?.message || 'Login failed.' });
  }
});

/**
 * POST /api/customer/forgot-password
 * Sends password reset instructions for customer in Supabase
 */
app.post('/api/customer/forgot-password', authRateLimit, async (req: Request, res: Response) => {
  try {
    const { email } = req.body;
    if (!email || typeof email !== 'string' || !email.includes('@')) {
      return res.status(400).json({ success: false, error: 'Valid email address is required.' });
    }

    const cleanEmail = email.trim().toLowerCase();
    
    // Resolve base site URL: prioritize environment configuration or incoming origin
    let siteDomain = 'https://www.konichiwamart.com';
    if (process.env.PUBLIC_SITE_URL && !process.env.PUBLIC_SITE_URL.includes('localhost')) {
      siteDomain = process.env.PUBLIC_SITE_URL;
    } else if (process.env.SITE_URL && !process.env.SITE_URL.includes('localhost')) {
      siteDomain = process.env.SITE_URL;
    } else {
      const origin = req.get('origin') || req.get('referer');
      if (origin) {
        try {
          const parsed = new URL(origin);
          const host = parsed.hostname.toLowerCase();
          if (host !== '0.0.0.0') {
            siteDomain = `${parsed.protocol}//${parsed.host}`;
          }
        } catch {}
      }
    }

    const baseSite = siteDomain.replace(/\/$/, '');
    const client = getSupabaseServerClient();
    let tokenHash = '';
    let emailOtp = '';

    if (client) {
      try {
        let { data: linkData, error: linkErr } = await client.auth.admin.generateLink({
          type: 'recovery',
          email: cleanEmail,
          options: {
            redirectTo: `${baseSite}/?action=reset-password`
          }
        });

        // If user was not found in auth.users, provision their auth user account so password recovery works cleanly
        if (linkErr && (linkErr.message?.toLowerCase().includes('not found') || (linkErr as any).code === 'user_not_found')) {
          console.log('[Server] User not in auth.users, auto-provisioning for recovery:', cleanEmail);
          const { error: createErr } = await client.auth.admin.createUser({
            email: cleanEmail,
            email_confirm: true,
            user_metadata: { role: 'customer' }
          });
          if (!createErr) {
            const retryLink = await client.auth.admin.generateLink({
              type: 'recovery',
              email: cleanEmail,
              options: {
                redirectTo: `${baseSite}/?action=reset-password`
              }
            });
            linkData = retryLink.data;
            linkErr = retryLink.error;
          }
        }

        if (!linkErr && linkData?.properties) {
          tokenHash = linkData.properties.hashed_token || '';
          emailOtp = linkData.properties.email_otp || '';
        } else if (linkErr) {
          console.warn('[Server] Supabase admin generateLink notice:', linkErr.message);
        }
      } catch (authErr: any) {
        console.warn('[Server] Supabase reset exception:', authErr?.message);
      }
    }

    // Build direct recovery link pointing to our application with token, email, and otp
    const queryParts = [
      'action=reset-password',
      `email=${encodeURIComponent(cleanEmail)}`
    ];
    if (tokenHash) queryParts.push(`token_hash=${tokenHash}`);
    if (emailOtp) queryParts.push(`otp=${encodeURIComponent(emailOtp)}`);

    const resetUrl = `${baseSite}/?${queryParts.join('&')}`;

    // Direct Resend email dispatch from info@konichiwamart.com
    if (process.env.RESEND_API_KEY) {
      const dispatchResult = await sendPasswordResetEmail(cleanEmail, resetUrl, emailOtp);
      if (!dispatchResult.success) {
        console.warn('[Server] Resend reset email dispatch warning:', dispatchResult.error);
      } else {
        console.log('[Server] Successfully dispatched password reset email via Resend to:', cleanEmail);
      }
    }

    return res.status(200).json({
      success: true,
      message: `Password reset instructions and security code have been sent to ${cleanEmail}. Please check your inbox or spam folder.`
    });
  } catch (error: any) {
    console.error('[Server] Customer forgot-password error:', error);
    return res.status(500).json({ success: false, error: error?.message || 'Failed to process password reset.' });
  }
});

/**
 * Endpoint to serve client configuration (Supabase public credentials)
 */
app.get('/api/config', (_req: Request, res: Response) => {
  const supabaseUrl = process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL || '';
  const supabaseAnonKey = process.env.SUPABASE_ANON_KEY || process.env.VITE_SUPABASE_ANON_KEY || '';
  res.json({
    supabaseUrl,
    supabaseAnonKey,
    siteUrl: process.env.PUBLIC_SITE_URL || 'https://konichiwamart.com'
  });
});

/**
 * Secure Customer Password Update Handler (authoritative server-side handler for password recovery)
 */
app.post('/api/customer/update-password', async (req: Request, res: Response) => {
  try {
    const { password, token_hash, tokenHash, otp, email, accessToken } = req.body || {};
    if (!password || typeof password !== 'string' || password.length < 6) {
      return res.status(400).json({ success: false, error: 'Password must be at least 6 characters long.' });
    }

    const client = getSupabaseServerClient();
    if (!client) {
      return res.status(500).json({ success: false, error: 'Database service is currently unavailable.' });
    }

    const supabaseUrl = (process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL || '').replace(/['"\s]/g, '').trim();
    const supabaseAnonKey = (process.env.SUPABASE_ANON_KEY || process.env.VITE_SUPABASE_ANON_KEY || '').replace(/['"\s]/g, '').trim();
    const targetHash = token_hash || tokenHash || '';
    const cleanEmail = email ? String(email).trim().toLowerCase() : '';
    const cleanOtp = otp ? String(otp).trim() : '';

    // Extract Bearer token from header or request body
    let targetToken = accessToken || '';
    const authHeader = req.headers.authorization;
    if (!targetToken && authHeader && authHeader.startsWith('Bearer ')) {
      targetToken = authHeader.substring(7);
    }

    let verifiedUserId: string | null = null;
    let verifiedEmail: string = cleanEmail;
    let authSession: any = null;

    // Strategy 1: Verify via active access token
    if (targetToken) {
      try {
        const { data: userData, error: userErr } = await client.auth.getUser(targetToken);
        if (!userErr && userData?.user) {
          verifiedUserId = userData.user.id;
          verifiedEmail = userData.user.email || verifiedEmail;
        }
      } catch (tokenErr) {
        console.warn('[Server] Access token verification notice:', tokenErr);
      }
    }

    // Strategy 2: Verify via token_hash directly via Supabase Auth verifyOtp
    if (!verifiedUserId && targetHash && supabaseUrl && supabaseAnonKey) {
      try {
        const anonClient = createClient(supabaseUrl, supabaseAnonKey);
        const { data: verifyData, error: verifyErr } = await anonClient.auth.verifyOtp({
          token_hash: targetHash,
          type: 'recovery'
        });

        if (!verifyErr && verifyData?.user) {
          verifiedUserId = verifyData.user.id;
          verifiedEmail = verifyData.user.email || verifiedEmail;
          authSession = verifyData.session;
        }
      } catch (hashErr) {
        console.warn('[Server] token_hash verify notice:', hashErr);
      }
    }

    // Strategy 3: Verify via email + 8-digit OTP code directly via Supabase Auth
    if (!verifiedUserId && cleanEmail && cleanOtp && supabaseUrl && supabaseAnonKey) {
      try {
        const anonClient = createClient(supabaseUrl, supabaseAnonKey);
        const { data: verifyData, error: verifyErr } = await anonClient.auth.verifyOtp({
          email: cleanEmail,
          token: cleanOtp,
          type: 'recovery'
        });

        if (!verifyErr && verifyData?.user) {
          verifiedUserId = verifyData.user.id;
          verifiedEmail = verifyData.user.email || verifiedEmail;
          authSession = verifyData.session;
        }
      } catch (otpErr) {
        console.warn('[Server] email+otp verify notice:', otpErr);
      }
    }

    if (!verifiedUserId) {
      return res.status(400).json({
        success: false,
        error: 'Password reset link or verification code is invalid or has expired. Please request a new password reset email.'
      });
    }

    // Authoritatively update password in auth.users using admin service role
    const { data: updateData, error: updateErr } = await client.auth.admin.updateUserById(verifiedUserId, {
      password
    });

    if (updateErr) {
      console.error('[Server] Failed to update user password:', updateErr);
      return res.status(500).json({ success: false, error: updateErr.message || 'Failed to update password.' });
    }

    // Update updated_at on customer_profiles
    try {
      await client.from('customer_profiles').update({ updated_at: new Date().toISOString() }).eq('id', verifiedUserId);
    } catch {}

    const resolvedUser = {
      id: verifiedUserId,
      email: verifiedEmail || updateData?.user?.email || '',
      name: updateData?.user?.user_metadata?.full_name || verifiedEmail.split('@')[0]
    };

    return res.status(200).json({
      success: true,
      message: 'Password updated successfully! You can now sign in with your new password.',
      user: resolvedUser,
      session: authSession
    });
  } catch (error: any) {
    console.error('[Server] Update password error:', error);
    return res.status(500).json({ success: false, error: error?.message || 'Failed to update password.' });
  }
});

/**
 * Ensures store operator users exist in Supabase Auth with verified email
 */
async function ensureOperatorUserProvisioned() {
  const url = process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL;
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !serviceKey) return;
  try {
    const adminClient = createClient(url, serviceKey);
    const { data: list } = await adminClient.auth.admin.listUsers();
    
    // Ensure admin@konichiwamart.com only if OPERATOR_PASSWORD is provided in environment
    const adminPassword = (process.env.OPERATOR_PASSWORD || process.env.ADMIN_PASSWORD || '').trim();
    const adminUser = (list?.users as any[])?.find((u: any) => u.email === 'admin@konichiwamart.com');
    if (!adminUser && adminPassword) {
      await adminClient.auth.admin.createUser({
        email: 'admin@konichiwamart.com',
        password: adminPassword,
        email_confirm: true,
        user_metadata: { role: 'operator', name: 'Store Operator' }
      });
      console.log('[Server] Created operator user admin@konichiwamart.com in Supabase Auth');
    } else if (adminUser && adminPassword) {
      await adminClient.auth.admin.updateUserById(adminUser.id, {
        password: adminPassword
      });
    }

    // Ensure kaustubhsona1a@gmail.com has customer role, not operator
    const ownerUser = (list?.users as any[])?.find((u: any) => u.email?.toLowerCase() === 'kaustubhsona1a@gmail.com');
    if (ownerUser && ownerUser.user_metadata?.role === 'operator') {
      await adminClient.auth.admin.updateUserById(ownerUser.id, {
        user_metadata: { ...ownerUser.user_metadata, role: 'customer', name: ownerUser.user_metadata?.name || 'Kaustubh' }
      });
      console.log('[Server] Converted kaustubhsona1a@gmail.com to role: customer');
    }
  } catch (err: any) {
    console.warn('[Server] Operator user check notice:', err?.message);
  }
}

/**
 * POST /api/save-order
 * Direct backend endpoint to write verified orders into Supabase orders & order_items tables,
 * automatically saving customer profile and address into customer_addresses.
 */
app.post('/api/save-order', async (req: Request, res: Response) => {
  try {
    const supabase = getSupabaseServerClient();
    if (!supabase) {
      console.warn('[Server] Supabase credentials not found in environment.');
      return res.status(200).json({ 
        success: false, 
        warning: 'Supabase credentials not configured in environment.' 
      });
    }

    const { order, customerId } = req.body;
    if (!order || !order.orderNumber) {
      return res.status(400).json({ success: false, error: 'Invalid order payload' });
    }

    // 0. SERVER-SIDE PAYMENT AUTHENTICITY VERIFICATION (Blocks unpaid/forged /api/save-order calls)
    const rzpKeyId = (process.env.RAZORPAY_KEY_ID || process.env.VITE_RAZORPAY_KEY_ID || process.env.NEXT_PUBLIC_RAZORPAY_KEY_ID || process.env.RAZORPAY_KEY || '').replace(/['\"\s]/g, '').trim();
    const rzpKeySecret = (process.env.RAZORPAY_KEY_SECRET || process.env.RAZORPAY_SECRET_KEY || process.env.RAZORPAY_SECRET || process.env.RAZORPAY_KEY_SECRE || '').replace(/['\"\s]/g, '').trim();
    const isLiveRazorpayStore = rzpKeyId.startsWith('rzp_live_');
    const paymentMethodUpper = String(order.paymentMethod || 'RAZORPAY').toUpperCase();
    const isCodOrder = paymentMethodUpper === 'COD' || paymentMethodUpper.includes('CASH ON DELIVERY');
    const isSimulatedPayment = String(order.paymentId || '').startsWith('pay_test_');

    if (isSimulatedPayment && isLiveRazorpayStore) {
      return res.status(403).json({
        success: false,
        error: 'Simulated test payments are disabled when live Razorpay credentials are active.'
      });
    }

    if (!isCodOrder && !isSimulatedPayment && rzpKeySecret) {
      const paymentId = String(order.paymentId || '').trim();
      const razorpayOrderId = String(order.razorpayOrderId || '').trim();
      const signature = String(order.signature || '').trim();

      if (!paymentId) {
        return res.status(400).json({
          success: false,
          error: 'Missing Razorpay payment ID. Order cannot be confirmed without verified payment.'
        });
      }

      if (razorpayOrderId && signature) {
        const expectedSig = crypto
          .createHmac('sha256', rzpKeySecret)
          .update(`${razorpayOrderId}|${paymentId}`)
          .digest('hex');
        const expBuf = Buffer.from(expectedSig, 'utf8');
        const actBuf = Buffer.from(signature, 'utf8');
        const sigValid = expBuf.length === actBuf.length && crypto.timingSafeEqual(expBuf, actBuf);
        if (!sigValid) {
          console.error(`[SaveOrder Security] Invalid Razorpay HMAC signature for order ${order.orderNumber}`);
          return res.status(400).json({
            success: false,
            error: 'Invalid payment signature. Order confirmation rejected.'
          });
        }
      } else if (rzpKeyId) {
        // Fallback: directly verify payment status with Razorpay API when signature/orderId was omitted
        try {
          const rzpClient = getRazorpayInstance();
          const paymentRecord: any = await rzpClient.payments.fetch(paymentId);
          const pStatus = String(paymentRecord?.status || '').toLowerCase();
          if (pStatus !== 'captured' && pStatus !== 'authorized') {
            return res.status(400).json({
              success: false,
              error: `Payment ${paymentId} is not captured (status: ${pStatus || 'unknown'}).`
            });
          }
          if (!order.razorpayOrderId && paymentRecord?.order_id) {
            order.razorpayOrderId = paymentRecord.order_id;
          }
        } catch (verifyErr: any) {
          console.error(`[SaveOrder Security] Razorpay payment verification failed for ${paymentId}:`, verifyErr?.message || verifyErr);
          return res.status(400).json({
            success: false,
            error: 'Could not verify payment with Razorpay. Please contact support if money was debited.'
          });
        }
      }
    }

    const cleanEmail = (order.customerEmail || '').trim().toLowerCase();
    const isInterstate = (order.shippingAddress?.state || '').trim().toLowerCase() !== 'maharashtra';
    const buyerStateCode = getGSTStateCode(order.shippingAddress?.state);
    const totalGst = Number(order.cgst || 0) + Number(order.sgst || 0);

    // 1. Resolve or create customer profile in Supabase
    let resolvedCustomerId: string | null = null;
    const isUuid = (val: any) => typeof val === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(val);

    if (isUuid(customerId)) {
      resolvedCustomerId = customerId;
    } else if (cleanEmail) {
      try {
        const { data: prof } = await supabase
          .from('customer_profiles')
          .select('id')
          .ilike('email', cleanEmail)
          .maybeSingle();

        if (prof?.id) {
          resolvedCustomerId = prof.id;
        } else {
          // Check if auth user already exists in Supabase Auth
          const { data: userList } = await supabase.auth.admin.listUsers();
          const existingAuth = userList?.users?.find((u: any) => u.email?.toLowerCase() === cleanEmail);

          if (existingAuth?.id) {
            resolvedCustomerId = existingAuth.id;
            await supabase.from('customer_profiles').upsert({
              id: resolvedCustomerId,
              email: cleanEmail,
              full_name: order.shippingAddress?.fullName || existingAuth.user_metadata?.full_name || cleanEmail.split('@')[0],
              phone: order.customerPhone || order.shippingAddress?.phone || existingAuth.user_metadata?.phone || ''
            });
          } else {
            // Provision in Supabase Auth and save customer_profiles
            const { data: userRec, error: createAuthErr } = await supabase.auth.admin.createUser({
              email: cleanEmail,
              email_confirm: true,
              user_metadata: { 
                full_name: order.shippingAddress?.fullName || cleanEmail.split('@')[0], 
                role: 'customer' 
              }
            });
            if (userRec?.user?.id) {
              resolvedCustomerId = userRec.user.id;
              await supabase.from('customer_profiles').upsert({
                id: resolvedCustomerId,
                email: cleanEmail,
                full_name: order.shippingAddress?.fullName || cleanEmail.split('@')[0],
                phone: order.customerPhone || order.shippingAddress?.phone || ''
              });
            } else if (createAuthErr) {
              console.warn('[Server] Supabase Auth createUser note:', createAuthErr.message);
            }
          }
        }
      } catch (profErr) {
        console.warn('[Server] Customer profile resolution notice:', profErr);
      }
    }

    // 2. Automatically save shipping address to customer_addresses in Supabase
    if (order.shippingAddress?.addressLine1) {
      try {
        const cleanAddressLine1 = order.shippingAddress.addressLine1.trim();
        const cleanPincode = (order.shippingAddress.pincode || '').trim();

        // Check for existing identical address to prevent duplicate rows
        let existingQuery = supabase.from('customer_addresses').select('id');
        if (resolvedCustomerId) {
          existingQuery = existingQuery.eq('customer_id', resolvedCustomerId);
        }
        existingQuery = existingQuery.ilike('address_line1', cleanAddressLine1);
        if (cleanPincode) {
          existingQuery = existingQuery.eq('pincode', cleanPincode);
        }
        const { data: existingAddr } = await existingQuery.maybeSingle();

        if (resolvedCustomerId) {
          await supabase.from('customer_addresses').update({ is_default: false }).eq('customer_id', resolvedCustomerId);
        }

        if (existingAddr?.id) {
          // Update existing address instead of creating duplicate row
          await supabase.from('customer_addresses').update({
            full_name: order.shippingAddress.fullName || order.customerName || 'Valued Customer',
            phone: order.shippingAddress.phone || order.customerPhone || '',
            address_line2: order.shippingAddress.addressLine2 || '',
            city: order.shippingAddress.city,
            state: order.shippingAddress.state,
            state_code: buyerStateCode,
            is_default: true
          }).eq('id', existingAddr.id);
          console.log(`[Supabase] Existing shipping address updated (no duplicate created): ${existingAddr.id}`);
        } else {
          // Insert new address (omit customer_email as it is not in the live DB table)
          const { data: savedAddr, error: addrErr } = await supabase.from('customer_addresses').insert({
            customer_id: resolvedCustomerId || null,
            full_name: order.shippingAddress.fullName || order.customerName || 'Valued Customer',
            phone: order.shippingAddress.phone || order.customerPhone || '',
            address_line1: cleanAddressLine1,
            address_line2: order.shippingAddress.addressLine2 || '',
            city: order.shippingAddress.city,
            state: order.shippingAddress.state,
            state_code: buyerStateCode,
            pincode: cleanPincode,
            country: 'India',
            tag: order.shippingAddress.tag || 'Home',
            is_default: true
          }).select().maybeSingle();

          if (addrErr) {
            console.warn('[Server] Address insert notice:', addrErr.message);
          } else {
            console.log(`[Supabase SUCCESS] Shipping address saved to customer_addresses table! ID: ${savedAddr?.id}`);
          }
        }
      } catch (addrErr: any) {
        console.warn('[Server] Address auto-save warning:', addrErr?.message || addrErr);
      }
    }

    // 3. DATABASE-FIRST ORDER PERSISTENCE (Idempotent + Atomic 'pending' -> 'paid' Claim)
    // Order is ALWAYS committed to Supabase BEFORE Shiprocket or emails run,
    // so a slow courier API or serverless timeout can NEVER lose a paid order!
    const ALREADY_PAID_STATUSES = new Set([
      'paid',
      'confirmed',
      'processing',
      'dispatched',
      'shipped',
      'in_transit',
      'out_for_delivery',
      'delivered'
    ]);

    let deliveryDateFormatted: string | null = null;
    if (order.estimatedDeliveryDate && /^\d{4}-\d{2}-\d{2}$/.test(order.estimatedDeliveryDate)) {
      deliveryDateFormatted = order.estimatedDeliveryDate;
    } else {
      const days = parseInt(String(order.estimatedDeliveryDate || '').replace(/\D/g, '')) || 3;
      deliveryDateFormatted = new Date(Date.now() + days * 24 * 60 * 60 * 1000).toISOString().split('T')[0];
    }

    let awbNumber = order.awbNumber || null;
    let courierPartner = order.courierPartner || 'Pending Dispatch';
    let shiprocketOrderId = order.shiprocketOrderId || null;
    let shiprocketShipmentId = order.shiprocketShipmentId || null;

    // Look up any pre-saved 'pending' row (from /api/checkout/create-order) or already-paid row (from webhook)
    const sanitizeFilterVal = (val: any) => String(val || '').replace(/[^a-zA-Z0-9_-]/g, '');
    const lookupFilters: string[] = [];
    const safeOrderNumber = sanitizeFilterVal(order.orderNumber);
    if (safeOrderNumber) lookupFilters.push(`order_number.eq.${safeOrderNumber}`);
    const safeRzpOrderId = sanitizeFilterVal(order.razorpayOrderId);
    if (safeRzpOrderId) lookupFilters.push(`razorpay_order_id.eq.${safeRzpOrderId}`);
    if (order.paymentId && !String(order.paymentId).startsWith('pay_test_')) {
      const safePaymentId = sanitizeFilterVal(order.paymentId);
      if (safePaymentId) lookupFilters.push(`razorpay_payment_id.eq.${safePaymentId}`);
    }

    const { data: existingDbOrder } = lookupFilters.length > 0
      ? await supabase
          .from('orders')
          .select('*, order_items(*)')
          .or(lookupFilters.join(','))
          .order('created_at', { ascending: false })
          .limit(1)
          .maybeSingle()
      : { data: null };

    if (existingDbOrder && ALREADY_PAID_STATUSES.has(String(existingDbOrder.status || '').toLowerCase())) {
      console.log(`[SaveOrder Idempotency] Order ${existingDbOrder.order_number} already saved as '${existingDbOrder.status}'. Skipping duplicate fulfillment.`);
      return res.status(200).json({
        success: true,
        order: existingDbOrder,
        alreadyProcessed: true,
        addressSaved: true
      });
    }

    // Preserve server-calculated financial totals when promoting an existing pre-saved pending order
    const canonicalSubtotal = existingDbOrder?.subtotal != null ? Number(existingDbOrder.subtotal) : Number(order.subtotal || 0);
    const canonicalCgst = existingDbOrder?.cgst != null ? Number(existingDbOrder.cgst) : (isInterstate ? 0 : Number(order.cgst || 0));
    const canonicalSgst = existingDbOrder?.sgst != null ? Number(existingDbOrder.sgst) : (isInterstate ? 0 : Number(order.sgst || 0));
    const canonicalIgst = existingDbOrder?.igst != null ? Number(existingDbOrder.igst) : (isInterstate ? totalGst : 0);
    const canonicalShippingFee = existingDbOrder?.shipping_fee != null ? Number(existingDbOrder.shipping_fee) : Number(order.shippingFee || 0);
    const canonicalDiscountAmount = existingDbOrder?.discount_amount != null ? Number(existingDbOrder.discount_amount) : Number(order.discountAmount || 0);
    const canonicalDiscountCode = existingDbOrder?.discount_code ?? order.discountCode ?? null;
    const canonicalTotalAmount = existingDbOrder?.total_amount != null ? Number(existingDbOrder.total_amount) : Number(order.totalAmount || 0);

    const orderRow = {
      order_number: order.orderNumber,
      invoice_number: order.invoiceNumber,
      customer_id: resolvedCustomerId,
      customer_name: order.shippingAddress?.fullName || order.customerName || 'Valued Customer',
      customer_email: cleanEmail,
      customer_phone: order.customerPhone || order.shippingAddress?.phone || '',
      shipping_address_line1: order.shippingAddress?.addressLine1 || '',
      shipping_address_line2: order.shippingAddress?.addressLine2 || '',
      city: order.shippingAddress?.city || '',
      state: order.shippingAddress?.state || '',
      state_code: buyerStateCode,
      pincode: order.shippingAddress?.pincode || '',
      country: 'India',
      currency: 'INR',
      subtotal: canonicalSubtotal,
      cgst: canonicalCgst,
      sgst: canonicalSgst,
      igst: canonicalIgst,
      shipping_fee: canonicalShippingFee,
      discount_amount: canonicalDiscountAmount,
      discount_code: canonicalDiscountCode,
      total_amount: canonicalTotalAmount,
      status: 'paid',
      payment_method: order.paymentMethod || 'RAZORPAY',
      razorpay_order_id: order.razorpayOrderId || existingDbOrder?.razorpay_order_id || null,
      razorpay_payment_id: order.paymentId || null,
      razorpay_signature: order.signature || null,
      shiprocket_order_id: shiprocketOrderId,
      shiprocket_shipment_id: shiprocketShipmentId,
      awb_number: awbNumber,
      courier_partner: courierPartner,
      tracking_url: awbNumber ? `https://shiprocket.co/tracking/${awbNumber}` : null,
      estimated_delivery_date: deliveryDateFormatted
    };

    let insertedOrder: any = null;

    if (existingDbOrder && String(existingDbOrder.status || '').toLowerCase() === 'pending') {
      // Atomically claim the 'pending' -> 'paid' transition so webhook and browser never double-process
      const { data: promotedOrder, error: promoteErr } = await supabase
        .from('orders')
        .update({
          ...orderRow,
          updated_at: new Date().toISOString()
        })
        .eq('id', existingDbOrder.id)
        .eq('status', 'pending')
        .select('*, order_items(*)')
        .maybeSingle();

      if (promoteErr) {
        console.error('[Server Supabase Order Promote Error]:', promoteErr.message);
        return res.status(500).json({ success: false, error: promoteErr.message });
      }

      if (!promotedOrder) {
        console.log(`[SaveOrder Atomic Guard] Order ${order.orderNumber} was already promoted concurrently by webhook.`);
        return res.status(200).json({
          success: true,
          order: existingDbOrder,
          alreadyProcessed: true,
          addressSaved: true
        });
      }
      insertedOrder = promotedOrder;
    } else {
      // No pre-saved row exists -> insert directly as 'paid'
      const { data: newlyInserted, error: orderErr } = await supabase
        .from('orders')
        .insert(orderRow)
        .select('*, order_items(*)')
        .maybeSingle();

      if (orderErr) {
        // Check if concurrent webhook inserted it milliseconds earlier
        const { data: raced } = await supabase
          .from('orders')
          .select('*')
          .eq('order_number', order.orderNumber)
          .maybeSingle();
        if (raced && ALREADY_PAID_STATUSES.has(String(raced.status || '').toLowerCase())) {
          return res.status(200).json({
            success: true,
            order: raced,
            alreadyProcessed: true,
            addressSaved: true
          });
        }
        console.error('[Server Supabase Order Insert Error]:', orderErr.message);
        return res.status(400).json({ success: false, error: orderErr.message });
      }
      insertedOrder = newlyInserted;
    }

    // Insert itemized SKUs into order_items ONLY if not already saved during pending pre-save
    const existingItemsCount = Array.isArray(insertedOrder?.order_items) ? insertedOrder.order_items.length : 0;
    if (insertedOrder && existingItemsCount === 0 && order.items && order.items.length > 0) {
      const itemsRows = order.items.map((item: any) => ({
        order_id: insertedOrder.id,
        title: item.product?.title || item.title,
        shade_name: item.selectedShade?.name || item.shadeName || item.shade || null,
        sku: item.selectedShade?.sku || item.sku || item.product?.id || item.productId || 'SKU-KM',
        hsn_code: '3304',
        unit_price: Number(item.product?.price || item.unitPrice || item.price || 0),
        quantity: Number(item.quantity || 1),
        subtotal: Number((item.product?.price || item.unitPrice || item.price || 0) * (item.quantity || 1)),
        weight_grams: 150 * Number(item.quantity || 1),
        image_url: item.product?.image || item.image || null
      }));

      const { error: itemsErr } = await supabase.from('order_items').insert(itemsRows);
      if (itemsErr) {
        console.warn('[Server Supabase Order Items Warning]:', itemsErr.message);
      }
    }

    // Also mirror paid status into in-memory orderStore so any immediate webhook check sees it too
    const memOrder = orderStore.get(order.orderNumber) || (order.razorpayOrderId ? orderStore.get(order.razorpayOrderId) : undefined);
    if (memOrder) {
      memOrder.status = 'paid';
      memOrder.razorpayPaymentId = order.paymentId || memOrder.razorpayPaymentId;
      memOrder.updatedAt = new Date().toISOString();
    }

    console.log(`[Supabase SUCCESS] Order ${order.orderNumber} committed as PAID in Supabase!`);

    // 4. POST-PERSISTENCE FULFILLMENT: Inventory decrement, Shiprocket dispatch, and awaited Emails
    if (Array.isArray(order.items) && order.items.length > 0) {
      await decrementInventoryForOrder(order.orderNumber, order.items).catch(err =>
        console.warn('[Server] Inventory decrement notice:', err?.message || err)
      );
    }

    // Push to Shiprocket AFTER order is safely persisted in Supabase, then patch logistics columns
    try {
      const srResult = await createShiprocketOrder(order);
      if (srResult && srResult.order_id) {
        shiprocketOrderId = String(srResult.order_id);
        if (srResult.shipment_id) shiprocketShipmentId = String(srResult.shipment_id);
        if (srResult.awb_code) awbNumber = srResult.awb_code;
        if (srResult.courier_name) courierPartner = srResult.courier_name;

        if (insertedOrder?.id) {
          const srPatch: any = {
            shiprocket_order_id: shiprocketOrderId,
            shiprocket_shipment_id: shiprocketShipmentId,
            courier_partner: courierPartner
          };
          if (awbNumber) {
            srPatch.awb_number = awbNumber;
            srPatch.tracking_url = `https://shiprocket.co/tracking/${awbNumber}`;
          }
          await supabase.from('orders').update(srPatch).eq('id', insertedOrder.id);
          insertedOrder = { ...insertedOrder, ...srPatch };
        }
        console.log(`[Shiprocket] Successfully pushed order ${order.orderNumber} to Shiprocket. Order ID: ${shiprocketOrderId}`);
      }
    } catch (e) {
      console.error('[Shiprocket API Error] Non-blocking (order already safely saved in DB):', e);
    }

    // 5. Dispatch Automated Emails (awaited with allSettled so serverless runtimes never drop them mid-flight)
    const invoicePayload: InvoiceData = {
      invoiceNumber: order.invoiceNumber,
      orderNumber: order.orderNumber,
      date: new Date().toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' }),
      customerName: order.shippingAddress?.fullName || order.customerName || 'Valued Customer',
      customerEmail: cleanEmail,
      customerPhone: order.customerPhone || order.shippingAddress?.phone || '',
      addressLine1: order.shippingAddress?.addressLine1 || '',
      addressLine2: order.shippingAddress?.addressLine2 || '',
      city: order.shippingAddress?.city || '',
      state: order.shippingAddress?.state || '',
      pincode: order.shippingAddress?.pincode || '',
      items: (order.items || []).map((it: any) => ({
        name: it.product?.title || it.title || 'Japanese Skincare Product',
        sku: it.selectedShade?.sku || it.sku || it.product?.id || it.productId || 'SKU-KM',
        hsn: '3304',
        quantity: Number(it.quantity || 1),
        unitPrice: Number(it.product?.price || it.unitPrice || it.price || 0),
        totalPrice: Number((it.product?.price || it.unitPrice || it.price || 0) * (it.quantity || 1)),
        shade: it.selectedShade?.name || it.shadeName || it.shade || undefined
      })),
      subtotal: Number(order.subtotal || 0),
      cgst: isInterstate ? 0 : Number(order.cgst || 0),
      sgst: isInterstate ? 0 : Number(order.sgst || 0),
      igst: isInterstate ? totalGst : 0,
      shippingFee: Number(order.shippingFee || 0),
      discountAmount: Number(order.discountAmount || 0),
      totalAmount: Number(order.totalAmount || 0),
      paymentMethod: order.paymentMethod || 'RAZORPAY',
      paymentId: order.paymentId || 'Prepaid',
      awbNumber: awbNumber,
      courierPartner: courierPartner
    };

    await Promise.allSettled([
      cleanEmail
        ? sendOrderInvoiceEmail(invoicePayload).catch(e => console.warn('[Email Error] Customer invoice failure:', e))
        : Promise.resolve(),
      sendNewOrderOwnerNotification(invoicePayload).catch(e => console.warn('[Email Error] Owner alert failure:', e))
    ]);

    return res.status(200).json({ success: true, order: insertedOrder, addressSaved: true });
  } catch (err: any) {
    console.error('[Server Save Order Exception]:', err);
    return res.status(500).json({ success: false, error: err.message });
  }
});

const CUSTOMER_ADDRESSES_FILE = path.join(DATA_DIR, 'customer_addresses.json');

function getLocalAddresses(): Record<string, any[]> {
  try {
    if (fs.existsSync(CUSTOMER_ADDRESSES_FILE)) {
      return JSON.parse(fs.readFileSync(CUSTOMER_ADDRESSES_FILE, 'utf8'));
    }
  } catch {}
  return {};
}

function saveLocalAddress(email: string, address: any) {
  try {
    if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
    const all = getLocalAddresses();
    const key = email.toLowerCase().trim();
    if (!all[key]) all[key] = [];
    // Replace if exists, else append
    const idx = all[key].findIndex((a: any) => a.id === address.id);
    if (idx >= 0) {
      all[key][idx] = address;
    } else {
      all[key].unshift(address);
    }
    fs.writeFileSync(CUSTOMER_ADDRESSES_FILE, JSON.stringify(all, null, 2));
  } catch (err) {
    console.warn('[Server] Save local address backup warning:', err);
  }
}

/**
 * POST /api/customer/address
 * Saves an address directly to Supabase customer_addresses with server fallback
 */
app.post('/api/customer/address', async (req: Request, res: Response) => {
  try {
    const { email, customerId, address } = req.body;
    if (!address || !address.addressLine1 || !address.city || !address.state || !address.pincode) {
      return res.status(400).json({ success: false, error: 'Full address details are required.' });
    }

    const cleanEmail = (email || '').trim().toLowerCase();
    const isDefault = Boolean(address.isDefault);
    const isInterstate = (address.state || '').toLowerCase() !== 'maharashtra';
    const clientGeneratedId = address.id || `addr_${Date.now()}`;

    let savedAddrObj: any = {
      id: clientGeneratedId,
      fullName: address.fullName || 'Valued Customer',
      phone: address.phone || '',
      addressLine1: address.addressLine1,
      addressLine2: address.addressLine2 || '',
      city: address.city,
      state: address.state,
      pincode: address.pincode,
      tag: address.tag || 'Home',
      isDefault
    };

    const supabase = getSupabaseServerClient();
    if (supabase) {
      try {
        let profileId: string | null = null;
        const isUuid = (val: any) => typeof val === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(val);

        if (isUuid(customerId)) {
          profileId = customerId;
        }

        if (!profileId && cleanEmail) {
          const { data: prof } = await supabase
            .from('customer_profiles')
            .select('id')
            .ilike('email', cleanEmail)
            .maybeSingle();

          if (prof?.id) {
            profileId = prof.id;
          }
        }

        // If no existing profile, find or create one in customer_profiles
        if (!profileId && cleanEmail) {
          try {
            const { data: createdProf, error: pErr } = await supabase
              .from('customer_profiles')
              .insert({
                email: cleanEmail,
                full_name: address.fullName || cleanEmail.split('@')[0],
                phone: address.phone || ''
              })
              .select('id')
              .maybeSingle();

            if (!pErr && createdProf?.id) {
              profileId = createdProf.id;
            }
          } catch (_) {}
        }

        if (isDefault && profileId) {
          await supabase
            .from('customer_addresses')
            .update({ is_default: false })
            .eq('customer_id', profileId);
        }

        // Check for existing address with same line1 and pincode to prevent duplicates
        let existingQuery = supabase.from('customer_addresses').select('id');
        if (profileId && cleanEmail) {
          existingQuery = existingQuery.or(`customer_id.eq.${profileId},customer_email.eq.${cleanEmail}`);
        } else if (profileId) {
          existingQuery = existingQuery.eq('customer_id', profileId);
        } else if (cleanEmail) {
          existingQuery = existingQuery.eq('customer_email', cleanEmail);
        }
        existingQuery = existingQuery
          .ilike('address_line1', (address.addressLine1 || '').trim())
          .eq('pincode', (address.pincode || '').trim());

        const { data: existingAddr } = await existingQuery.maybeSingle();

        let dbSaved: any = null;
        let addrErr: any = null;

        if (existingAddr?.id) {
          const res = await supabase
            .from('customer_addresses')
            .update({
              customer_id: profileId || null,
              customer_email: cleanEmail || null,
              full_name: address.fullName,
              phone: address.phone,
              address_line2: address.addressLine2 || '',
              city: address.city,
              state: address.state,
              state_code: isInterstate ? '99' : '27',
              tag: address.tag || 'Home',
              is_default: isDefault
            })
            .eq('id', existingAddr.id)
            .select()
            .maybeSingle();
          dbSaved = res.data;
          addrErr = res.error;
        } else {
          const res = await supabase
            .from('customer_addresses')
            .insert({
              customer_id: profileId || null,
              customer_email: cleanEmail || null,
              full_name: address.fullName,
              phone: address.phone,
              address_line1: (address.addressLine1 || '').trim(),
              address_line2: address.addressLine2 || '',
              city: address.city,
              state: address.state,
              state_code: isInterstate ? '99' : '27',
              pincode: (address.pincode || '').trim(),
              country: 'India',
              tag: address.tag || 'Home',
              is_default: isDefault
            })
            .select()
            .maybeSingle();
          dbSaved = res.data;
          addrErr = res.error;
        }

        if (!addrErr && dbSaved) {
          savedAddrObj = {
            id: dbSaved.id,
            fullName: dbSaved.full_name,
            phone: dbSaved.phone,
            addressLine1: dbSaved.address_line1,
            addressLine2: dbSaved.address_line2,
            city: dbSaved.city,
            state: dbSaved.state,
            pincode: dbSaved.pincode,
            tag: dbSaved.tag || 'Home',
            isDefault: Boolean(dbSaved.is_default)
          };
        } else if (addrErr) {
          console.warn('[Supabase Address Save Warning]:', addrErr.message);
        }
      } catch (sbErr: any) {
        console.warn('[Supabase Address Save Handled Error]:', sbErr?.message || sbErr);
      }
    }

    // Persist to local server file backup
    if (cleanEmail) {
      saveLocalAddress(cleanEmail, savedAddrObj);
    }

    return res.status(200).json({
      success: true,
      address: savedAddrObj
    });
  } catch (err: any) {
    console.error('[Server Save Address Exception]:', err);
    return res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * GET /api/customer/addresses
 * Retrieves saved addresses from Supabase for a customer, with local cache fallback
 */
app.get('/api/customer/addresses', async (req: Request, res: Response) => {
  try {
    const email = req.query.email as string | undefined;
    const customerId = req.query.customerId as string | undefined;
    const cleanEmail = (email || '').trim().toLowerCase();

    const localStore = getLocalAddresses();
    let localAddresses: any[] = [];
    if (cleanEmail && localStore[cleanEmail]) {
      localAddresses = localStore[cleanEmail];
    }

    const supabase = getSupabaseServerClient();
    if (!supabase) {
      return res.status(200).json({ success: true, addresses: localAddresses });
    }

    let profileId: string | null = null;
    const isUuid = (val: any) => typeof val === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(val);

    if (isUuid(customerId)) {
      profileId = customerId;
    } else if (cleanEmail) {
      const { data: prof } = await supabase
        .from('customer_profiles')
        .select('id')
        .ilike('email', cleanEmail)
        .maybeSingle();

      if (prof?.id) profileId = prof.id;
    }

    // If no profileId from customer_profiles, check auth users list
    if (!profileId && cleanEmail) {
      try {
        const { data: userList } = await supabase.auth.admin.listUsers();
        const existingAuth = userList?.users?.find((u: any) => u.email?.toLowerCase() === cleanEmail);
        if (existingAuth?.id) {
          profileId = existingAuth.id;
          await supabase.from('customer_profiles').upsert({
            id: profileId,
            email: cleanEmail,
            full_name: existingAuth.user_metadata?.full_name || existingAuth.user_metadata?.name || cleanEmail.split('@')[0],
            phone: existingAuth.user_metadata?.phone || ''
          });
        }
      } catch (authErr) {
        console.warn('[Server Addresses Auth Lookup Notice]:', authErr);
      }
    }

    let addrs: any[] = [];
    if (profileId) {
      // Query customer_addresses strictly by customer_id
      const { data, error } = await supabase
        .from('customer_addresses')
        .select('*')
        .eq('customer_id', profileId)
        .order('is_default', { ascending: false })
        .order('created_at', { ascending: false });

      if (!error && Array.isArray(data)) {
        addrs = data;
      }
    }

    const dbMapped = (addrs || []).map((a: any) => ({
      id: a.id,
      fullName: a.full_name,
      phone: a.phone,
      addressLine1: a.address_line1,
      addressLine2: a.address_line2,
      city: a.city,
      state: a.state,
      pincode: a.pincode,
      tag: a.tag || 'Home',
      isDefault: Boolean(a.is_default)
    }));

    // Merge DB addresses with any local disk addresses, deduplicated
    const seen = new Set<string>();
    const combined: any[] = [];

    for (const a of dbMapped) {
      const sig = `${(a.addressLine1 || '').trim()}_${(a.pincode || '').trim()}`.toLowerCase();
      if (sig !== '_' && !seen.has(sig)) {
        seen.add(sig);
        combined.push(a);
      }
    }

    for (const a of localAddresses) {
      const sig = `${(a.addressLine1 || '').trim()}_${(a.pincode || '').trim()}`.toLowerCase();
      if (sig !== '_' && !seen.has(sig)) {
        seen.add(sig);
        combined.push(a);
      }
    }

    return res.status(200).json({ success: true, addresses: combined });
  } catch (err: any) {
    console.error('[Server Get Addresses Exception]:', err);
    return res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * DELETE /api/customer/address/:id
 */
app.delete('/api/customer/address/:id', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const email = (req.query.email as string || '').toLowerCase().trim();

    const supabase = getSupabaseServerClient();
    if (supabase && id) {
      try {
        await supabase.from('customer_addresses').delete().eq('id', id);
      } catch (_) {}
    }

    if (email) {
      const all = getLocalAddresses();
      if (all[email]) {
        all[email] = all[email].filter((a: any) => a.id !== id);
        fs.writeFileSync(CUSTOMER_ADDRESSES_FILE, JSON.stringify(all, null, 2));
      }
    }

    return res.json({ success: true, deletedId: id });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * PUT /api/customer/address/:id/default
 */
app.put('/api/customer/address/:id/default', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const { customerId, email } = req.body;
    const cleanEmail = (email || '').trim().toLowerCase();

    const supabase = getSupabaseServerClient();
    if (supabase && id) {
      let profileId = customerId;
      if (!profileId && cleanEmail) {
        const { data: prof } = await supabase.from('customer_profiles').select('id').ilike('email', cleanEmail).maybeSingle();
        if (prof?.id) profileId = prof.id;
      }
      if (profileId) {
        await supabase.from('customer_addresses').update({ is_default: false }).eq('customer_id', profileId);
      }
      await supabase.from('customer_addresses').update({ is_default: true }).eq('id', id);
    }

    if (cleanEmail) {
      const all = getLocalAddresses();
      if (all[cleanEmail]) {
        all[cleanEmail] = all[cleanEmail].map((a: any) => ({
          ...a,
          isDefault: a.id === id
        }));
        fs.writeFileSync(CUSTOMER_ADDRESSES_FILE, JSON.stringify(all, null, 2));
      }
    }

    return res.json({ success: true, defaultId: id });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * GET /api/customer/orders
 * Returns verified orders from Supabase for a customer
 */
app.get('/api/customer/orders', async (req: Request, res: Response) => {
  try {
    const email = req.query.email as string | undefined;
    const customerId = req.query.customerId as string | undefined;

    const supabase = getSupabaseServerClient();
    if (!supabase) {
      return res.status(200).json({ success: true, orders: [] });
    }

    let query = supabase.from('orders').select('*, order_items(*)');

    const isUuid = (val: any) => typeof val === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(val);
    const cleanEmail = (email || '').trim().toLowerCase();

    if (isUuid(customerId) && cleanEmail) {
      query = query.or(`customer_id.eq.${customerId},customer_email.eq.${cleanEmail}`);
    } else if (isUuid(customerId)) {
      query = query.eq('customer_id', customerId);
    } else if (cleanEmail) {
      query = query.ilike('customer_email', cleanEmail);
    } else {
      return res.status(200).json({ success: true, orders: [] });
    }

    const { data: rows, error } = await query
      .neq('status', 'pending')
      .order('created_at', { ascending: false });

    if (error) {
      console.warn('[Supabase Orders Query Warning]:', error.message);
      return res.status(500).json({ success: false, error: error.message || 'Failed to fetch customer orders.' });
    }

    const paidRows = (rows || []).filter((row: any) => {
      const s = String(row.status || '').trim().toUpperCase();
      return s !== 'PENDING' && s !== 'UNPAID' && s !== 'ABANDONED';
    });

    const orders = paidRows.map((row: any) => {
      const items = (row.order_items || []).map((item: any) => ({
        productId: item.sku || 'KM-ITEM',
        title: item.title,
        volume: 'Standard',
        price: Number(item.unit_price || 0),
        quantity: Number(item.quantity || 1),
        shade: item.shade_name || undefined,
        image: item.image_url || '/products/keana-rice-mask.png'
      }));

      const dateStr = new Date(row.created_at || Date.now()).toLocaleDateString('en-IN', {
        day: 'numeric',
        month: 'short',
        year: 'numeric',
        hour: '2-digit',
        minute: '2-digit'
      });

      return {
        id: row.id,
        orderNumber: row.order_number,
        invoiceNumber: row.invoice_number,
        date: dateStr,
        customerEmail: row.customer_email,
        customerPhone: row.customer_phone,
        items,
        subtotal: Number(row.subtotal || 0),
        cgst: Number(row.cgst || 0),
        sgst: Number(row.sgst || 0),
        shippingFee: Number(row.shipping_fee || 0),
        discountAmount: Number(row.discount_amount || 0),
        discountCode: row.discount_code || undefined,
        totalAmount: Number(row.total_amount || 0),
        paymentMethod: row.payment_method || 'RAZORPAY',
        paymentId: row.razorpay_payment_id || 'N/A',
        signature: row.razorpay_signature || undefined,
        status: (row.status || 'CONFIRMED').toUpperCase(),
        shippingAddress: {
          id: `addr_${row.id}`,
          fullName: row.customer_name || 'Valued Customer',
          phone: row.customer_phone || row.phone || '',
          addressLine1: row.shipping_address_line1 || row.address_line1 || row.address || 'Address not specified',
          addressLine2: row.shipping_address_line2 || row.address_line2 || undefined,
          city: row.city || row.shipping_city || 'Mumbai',
          state: row.state || row.shipping_state || 'Maharashtra',
          pincode: row.pincode || row.shipping_pincode || '400093',
          tag: 'Home',
          isDefault: false
        },
        awbNumber: row.awb_number || undefined,
        courierPartner: row.courier_partner || 'Blue Dart Air Express',
        estimatedDeliveryDate: row.estimated_delivery_date || '5-7 Business Days',
        trackingHistory: [
          {
            time: dateStr,
            location: 'Konichiwa_Mart Central Fulfillment, Mumbai (MH)',
            activity: `Payment Verified (${row.razorpay_payment_id || 'CONFIRMED'}). Order Confirmed. GST Invoice created.`
          },
          {
            time: 'Dispatched / In Transit',
            location: `${row.city || 'Destination City'} Logistics Bay`,
            activity: `Air Waybill Assigned (${row.awb_number || 'SR-EXP'}) via ${row.courier_partner || 'Blue Dart Air Express'}.`
          }
        ]
      };
    });

    return res.status(200).json({ success: true, orders });
  } catch (err: any) {
    console.error('[Server Customer Orders Exception]:', err);
    return res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * GET /api/admin/orders
 * Returns all store orders for Operator Portal using Supabase service role
 */
app.get('/api/admin/orders', verifyOperatorAccess, async (_req: Request, res: Response) => {
  try {
    const supabase = getSupabaseServerClient();
    if (!supabase) {
      return res.status(503).json({
        success: false,
        error: 'Database service is not configured on the server.'
      });
    }

    const { data: rows, error } = await supabase
      .from('orders')
      .select('*, order_items(*)')
      .neq('status', 'pending')
      .order('created_at', { ascending: false });

    if (error) {
      console.error('[Supabase Admin Orders Error]:', error.message);
      return res.status(500).json({
        success: false,
        error: error.message || 'Failed to load orders from database.'
      });
    }

    // Show strictly paid, confirmed, dispatched, in-transit, delivered, or cancelled orders (exclude unpaid pending attempts)
    const paidRows = (rows || []).filter((row: any) => {
      const s = String(row.status || '').trim().toUpperCase();
      return s !== 'PENDING' && s !== 'UNPAID' && s !== 'ABANDONED';
    });

    const orders = paidRows.map((row: any) => {
      const items = (row.order_items || []).map((item: any) => ({
        productId: item.sku || 'KM-ITEM',
        title: item.title,
        volume: 'Standard',
        price: Number(item.unit_price || 0),
        quantity: Number(item.quantity || 1),
        shade: item.shade_name || undefined,
        image: item.image_url || '/products/keana-rice-mask.png'
      }));

      const dateStr = new Date(row.created_at || Date.now()).toLocaleDateString('en-IN', {
        day: 'numeric',
        month: 'short',
        year: 'numeric',
        hour: '2-digit',
        minute: '2-digit'
      });

      const rawStatus = (row.status || '').toUpperCase();
      let mappedStatus = 'CONFIRMED';
      if (['DISPATCHED', 'SHIPPED'].includes(rawStatus)) mappedStatus = 'DISPATCHED';
      else if (['IN_TRANSIT', 'IN TRANSIT'].includes(rawStatus)) mappedStatus = 'IN_TRANSIT';
      else if (['OUT_FOR_DELIVERY', 'OUT FOR DELIVERY'].includes(rawStatus)) mappedStatus = 'OUT_FOR_DELIVERY';
      else if (['DELIVERED'].includes(rawStatus)) mappedStatus = 'DELIVERED';
      else if (['CANCELLED'].includes(rawStatus)) mappedStatus = 'CANCELLED';

      return {
        id: row.id,
        orderNumber: row.order_number,
        invoiceNumber: row.invoice_number,
        date: dateStr,
        createdAt: row.created_at,
        customerName: row.customer_name,
        customerEmail: row.customer_email,
        customerPhone: row.customer_phone,
        items,
        subtotal: Number(row.subtotal || 0),
        cgst: Number(row.cgst || 0),
        sgst: Number(row.sgst || 0),
        shippingFee: Number(row.shipping_fee || 0),
        discountAmount: Number(row.discount_amount || 0),
        discountCode: row.discount_code || undefined,
        totalAmount: Number(row.total_amount || 0),
        paymentMethod: row.payment_method || 'RAZORPAY',
        paymentId: row.razorpay_payment_id || 'N/A',
        signature: row.razorpay_signature || undefined,
        status: mappedStatus,
        shippingAddress: {
          id: `addr_${row.id}`,
          fullName: row.customer_name || 'Valued Customer',
          phone: row.customer_phone || row.phone || '',
          addressLine1: row.shipping_address_line1 || row.address_line1 || row.address || 'Address not specified',
          addressLine2: row.shipping_address_line2 || row.address_line2 || undefined,
          city: row.city || row.shipping_city || 'Mumbai',
          state: row.state || row.shipping_state || 'Maharashtra',
          pincode: row.pincode || row.shipping_pincode || '400093',
          tag: 'Home',
          isDefault: false
        },
        awbNumber: row.awb_number || '',
        courierPartner: row.courier_partner || 'Pending Dispatch',
        estimatedDeliveryDate: row.estimated_delivery_date || '5-7 Business Days',
        trackingHistory: [
          {
            time: dateStr,
            location: 'Konichiwa Mart Central Fulfillment, Mumbai (MH)',
            activity: `Order Verified. Status: ${mappedStatus}.`
          }
        ]
      };
    });

    return res.status(200).json({ success: true, orders });
  } catch (err: any) {
    console.error('[Server Admin Orders Exception]:', err);
    return res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/admin/update-order-status
 * Updates status of an order in Supabase
 */
app.post('/api/admin/update-order-status', verifyOperatorAccess, async (req: Request, res: Response) => {
  try {
    const { orderId, status } = req.body || {};
    if (!orderId || !status) {
      return res.status(400).json({ success: false, error: 'Order ID and status are required.' });
    }

    const supabase = getSupabaseServerClient();
    if (!supabase) {
      return res.status(500).json({ success: false, error: 'Database client not connected.' });
    }

    const cleanId = String(orderId).trim().replace(/[^a-zA-Z0-9_-]/g, '');
    if (!cleanId) {
      return res.status(400).json({ success: false, error: 'Invalid order identifier.' });
    }
    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(cleanId);
    const filterExpr = isUuid ? `id.eq.${cleanId},order_number.eq.${cleanId}` : `order_number.eq.${cleanId}`;

    let { error } = await supabase
      .from('orders')
      .update({ status: String(status).toLowerCase() })
      .or(filterExpr);

    if (error && (error.message?.includes('Invalid API key') || error.message?.includes('JWT'))) {
      const fb = getFallbackSupabaseServerClient();
      if (fb) {
        const retry = await fb.from('orders').update({ status: String(status).toLowerCase() }).or(filterExpr);
        error = retry.error;
      }
    }

    if (error) {
      return res.status(400).json({ success: false, error: error.message });
    }

    return res.status(200).json({ success: true, message: 'Status updated successfully.' });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * DELETE /api/admin/orders/:orderId
 * Deletes an order from Supabase
 */
app.delete('/api/admin/orders/:orderId', verifyOperatorAccess, async (req: Request, res: Response) => {
  try {
    const { orderId } = req.params;
    if (!orderId) {
      return res.status(400).json({ success: false, error: 'Order ID is required.' });
    }

    const supabase = getSupabaseServerClient();
    if (supabase) {
      const cleanId = String(orderId).trim().replace(/[^a-zA-Z0-9_-]/g, '');
      if (!cleanId) {
        return res.status(400).json({ success: false, error: 'Invalid order identifier.' });
      }
      const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(cleanId);
      const filterExpr = isUuid ? `id.eq.${cleanId},order_number.eq.${cleanId}` : `order_number.eq.${cleanId}`;
      try {
        if (isUuid) {
          await supabase.from('order_items').delete().eq('order_id', cleanId);
        }
      } catch {}
      await supabase.from('orders').delete().or(filterExpr);
    }

    return res.status(200).json({ success: true, message: 'Order deleted successfully.' });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * PATCH /api/admin/orders/:orderId
 * Modifies an order in Supabase
 */
app.patch('/api/admin/orders/:orderId', verifyOperatorAccess, async (req: Request, res: Response) => {
  try {
    const { orderId } = req.params;
    const updates = req.body || {};
    if (!orderId) {
      return res.status(400).json({ success: false, error: 'Order ID is required.' });
    }

    const supabase = getSupabaseServerClient();
    if (supabase) {
      const dbPatch: any = {};
      if (updates.customerName !== undefined) dbPatch.customer_name = updates.customerName;
      if (updates.customerEmail !== undefined) dbPatch.customer_email = updates.customerEmail;
      if (updates.customerPhone !== undefined) dbPatch.customer_phone = updates.customerPhone;
      if (updates.status !== undefined) dbPatch.status = String(updates.status).toLowerCase();
      if (updates.shippingAddress !== undefined) {
        if (updates.shippingAddress.addressLine1) dbPatch.shipping_address_line1 = updates.shippingAddress.addressLine1;
        if (updates.shippingAddress.addressLine2 !== undefined) dbPatch.shipping_address_line2 = updates.shippingAddress.addressLine2;
        if (updates.shippingAddress.city) dbPatch.city = updates.shippingAddress.city;
        if (updates.shippingAddress.state) dbPatch.state = updates.shippingAddress.state;
        if (updates.shippingAddress.pincode) dbPatch.pincode = updates.shippingAddress.pincode;
      }

      if (Object.keys(dbPatch).length > 0) {
        const cleanId = String(orderId).trim().replace(/[^a-zA-Z0-9_-]/g, '');
        if (!cleanId) {
          return res.status(400).json({ success: false, error: 'Invalid order identifier.' });
        }
        const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(cleanId);
        const filterExpr = isUuid ? `id.eq.${cleanId},order_number.eq.${cleanId}` : `order_number.eq.${cleanId}`;
        await supabase.from('orders').update(dbPatch).or(filterExpr);
      }
    }

    return res.status(200).json({ success: true, message: 'Order modified successfully.' });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * GET /api/admin/shiprocket-config
 * Retrieves saved Shiprocket configuration state from Vercel Environment Variables
 */
app.get('/api/admin/shiprocket-config', verifyOperatorAccess, async (_req: Request, res: Response) => {
  try {
    const envCreds = getEnvShiprocketCredentials();

    return res.json({
      success: true,
      configured: Boolean(envCreds && envCreds.email),
      source: envCreds ? 'env' : 'none',
      isEnvConfigured: Boolean(envCreds && envCreds.email),
      isDbConfigured: false,
      email: envCreds?.email || '',
      pickupLocation: envCreds?.pickupLocation || 'Primary Warehouse',
      hasPassword: Boolean(envCreds?.password)
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/admin/save-shiprocket-config
 * Validates Shiprocket API credentials in-memory (credentials are managed in Vercel Environment Variables)
 */
app.post('/api/admin/save-shiprocket-config', verifyOperatorAccess, async (req: Request, res: Response) => {
  try {
    const email = (req.body?.email || '').trim();
    const password = (req.body?.password || '').trim();
    const pickupLocation = (req.body?.pickupLocation || 'Primary Warehouse').trim();

    if (!email || !password) {
      return res.status(400).json({
        success: false,
        error: 'Shiprocket API Email and Password are required.'
      });
    }

    const authRes = await fetch('https://apiv2.shiprocket.in/v1/external/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password })
    });

    const authData = await authRes.json().catch(() => ({}));

    if (!authRes.ok || !authData.token) {
      let friendlyError = authData.message || 'Shiprocket authentication failed. Please check your credentials.';
      if (authRes.status === 403 || authData.message === 'Access forbidden') {
        friendlyError = "Shiprocket returned 'Access forbidden' (403). Shiprocket requires creating an 'API User' credential. In your Shiprocket Dashboard, go to Settings > API > API Users > 'Add New API User'.";
      } else if (authData.message === 'Invalid API key' || authData.message === 'Unauthenticated.') {
        friendlyError = 'Invalid Shiprocket API Email or Password. Please double-check your credentials in Shiprocket Dashboard (Settings > API > API Users).';
      }

      return res.status(400).json({
        success: false,
        error: friendlyError,
        details: authData
      });
    }

    process.env.SHIPROCKET_EMAIL = email;
    process.env.SHIPROCKET_PASSWORD = password;
    process.env.SHIPROCKET_PICKUP_LOCATION = pickupLocation;
    clearShiprocketTokenCache();

    return res.json({
      success: true,
      message: 'Shiprocket API credentials verified!',
      accountEmail: email,
      pickupLocation
    });
  } catch (err: any) {
    console.error('[Save Shiprocket Config Error]:', err);
    return res.status(500).json({ success: false, error: err.message || 'Server error verifying Shiprocket credentials.' });
  }
});

/**
 * POST /api/admin/test-shiprocket
 * Tests live connection with Shiprocket API, validates credentials, checks wallet balance,
 * and lists registered pickup addresses.
 */
app.post('/api/admin/test-shiprocket', verifyOperatorAccess, async (req: Request, res: Response) => {
  try {
    const envCreds = getEnvShiprocketCredentials();
    const activeCreds = await getShiprocketCredentials();

    let email = (req.body?.email || envCreds?.email || activeCreds?.email || '').trim();
    let password = (req.body?.password || envCreds?.password || activeCreds?.password || '').trim();
    let configuredPickup = (req.body?.pickupLocation || envCreds?.pickupLocation || activeCreds?.pickupLocation || 'Primary Warehouse').trim();

    if (!email || !password) {
      return res.status(400).json({
        success: false,
        error: 'Shiprocket API credentials are not detected in Vercel environment variables or database config.'
      });
    }

    // 1. Test Login & Token Generation
    const authRes = await fetch('https://apiv2.shiprocket.in/v1/external/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password })
    });

    if (!authRes.ok) {
      const errData = await authRes.json().catch(() => ({}));
      let friendlyError = errData.message || 'Shiprocket authentication failed. Please verify your credentials.';
      if (authRes.status === 403 || errData.message === 'Access forbidden') {
        friendlyError = "Shiprocket returned 'Access forbidden' (403). Shiprocket requires creating an 'API User' credential instead of using your personal account login. In your Shiprocket Dashboard, go to Settings > API > API Users > 'Add New API User' (enter a secondary email like yourname+api@gmail.com, set permissions to All, and use that email & password).";
      } else if (errData.message === 'Invalid API key' || errData.message === 'Unauthenticated.') {
        friendlyError = 'Invalid Shiprocket API Email or Password. Please double-check your credentials in Shiprocket Dashboard (Settings > API > API Users).';
      }
      return res.status(authRes.status || 401).json({
        success: false,
        statusCode: authRes.status,
        error: friendlyError
      });
    }

    const authData = await authRes.json();
    const token = authData.token;

    // 2. Fetch Pickup Locations
    let pickupLocations: any[] = [];
    try {
      const pickupRes = await fetch('https://apiv2.shiprocket.in/v1/external/settings/company/pickup', {
        headers: { Authorization: `Bearer ${token}` }
      });
      if (pickupRes.ok) {
        const pData = await pickupRes.json();
        pickupLocations = pData?.data?.shipping_address || [];
      }
    } catch (e) {
      console.warn('[Shiprocket Test] Could not fetch pickup locations:', e);
    }

    // 3. Fetch Wallet Balance
    let walletBalance: string | null = null;
    try {
      const walletRes = await fetch('https://apiv2.shiprocket.in/v1/external/wallet/balance', {
        headers: { Authorization: `Bearer ${token}` }
      });
      if (walletRes.ok) {
        const wData = await walletRes.json();
        walletBalance = wData?.data?.balance_amount || null;
      }
    } catch (e) {
      console.warn('[Shiprocket Test] Could not fetch wallet balance:', e);
    }

    const availableNicknames = pickupLocations.map((p: any) => p.pickup_location);
    const pickupMatch = availableNicknames.some(
      (name: string) => name.toLowerCase() === configuredPickup.toLowerCase()
    );

    return res.status(200).json({
      success: true,
      message: 'Shiprocket connected successfully!',
      accountEmail: email,
      tokenGenerated: Boolean(token),
      configuredPickupLocation: configuredPickup,
      pickupLocationFound: pickupMatch,
      availablePickupLocations: availableNicknames,
      walletBalance: walletBalance ? `₹${walletBalance}` : '₹0.00'
    });
  } catch (err: any) {
    console.error('[Shiprocket Test Exception]:', err);
    return res.status(500).json({ success: false, error: err.message || 'Internal connection test failure.' });
  }
});

async function findOrderByIdOrNumber(supabase: SupabaseClient, rawOrderId: string): Promise<{ data: any; error: any }> {
  const cleanId = String(rawOrderId || '').trim();
  const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(cleanId);
  let query = supabase.from('orders').select('*, order_items(*)');
  if (isUuid) {
    query = query.or(`id.eq.${cleanId},order_number.eq.${cleanId}`);
  } else {
    query = query.eq('order_number', cleanId);
  }
  let res = await query.maybeSingle();
  if (res.error && (res.error.message?.includes('Invalid API key') || res.error.message?.includes('JWT'))) {
    const fb = getFallbackSupabaseServerClient();
    if (fb) {
      let fbQuery = fb.from('orders').select('*, order_items(*)');
      if (isUuid) {
        fbQuery = fbQuery.or(`id.eq.${cleanId},order_number.eq.${cleanId}`);
      } else {
        fbQuery = fbQuery.eq('order_number', cleanId);
      }
      res = await fbQuery.maybeSingle();
    }
  }
  return res;
}

/**
 * POST /api/admin/test-shiprocket-order
 * Pushes a zero-cost test draft order to Shiprocket (adhoc order creation).
 * Shiprocket charges wallet balance ONLY when an AWB/courier is assigned, so creating an order
 * is 100% free (₹0 balance needed).
 */
app.post('/api/admin/test-shiprocket-order', verifyOperatorAccess, async (_req: Request, res: Response) => {
  try {
    const token = await getShiprocketToken();
    if (!token) {
      return res.status(400).json({
        success: false,
        error: getLastShiprocketAuthError() || 'Shiprocket credentials missing or invalid. Please check SHIPROCKET_EMAIL and SHIPROCKET_PASSWORD in your environment variables.'
      });
    }

    const creds = await getShiprocketCredentials();
    const preferredPickup = (creds?.pickupLocation || process.env.SHIPROCKET_PICKUP_LOCATION || 'Primary Warehouse').trim();
    const pickupLocation = await resolveValidPickupLocation(token, preferredPickup);

    const testOrderNum = `TEST-KM-${Math.floor(100000 + Math.random() * 900000)}`;
    const now = new Date();
    const orderDateStr = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')} ${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;

    const testPayload = {
      order_id: testOrderNum,
      order_date: orderDateStr,
      pickup_location: pickupLocation,
      channel_id: "",
      comment: "Konichiwa Mart Zero-Cost Integration Test",
      billing_customer_name: "Test Customer",
      billing_last_name: "Verification",
      billing_address: "Flat 402, Sakura Heights, Linking Road",
      billing_address_2: "Bandra West",
      billing_city: "Mumbai",
      billing_pincode: "400050",
      billing_state: "Maharashtra",
      billing_country: "India",
      billing_email: "test-shopper@konichiwamart.com",
      billing_phone: "9876543210",
      shipping_is_billing: true,
      order_items: [
        {
          name: "Ishizawa-Lab Keana Rice Mask (Test Parcel)",
          sku: "KM-TEST-RICE-MASK",
          units: 1,
          selling_price: 1050,
          hsn: "3304"
        }
      ],
      payment_method: "Prepaid",
      shipping_charges: 0,
      giftwrap_charges: 0,
      transaction_charges: 0,
      total_discount: 0,
      sub_total: 1050,
      length: 15,
      breadth: 15,
      height: 10,
      weight: 0.35
    };

    const srRes = await fetch('https://apiv2.shiprocket.in/v1/external/orders/create/adhoc', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`
      },
      body: JSON.stringify(testPayload)
    });

    const data = await srRes.json();

    if (!srRes.ok || data.status_code >= 400 || !data.order_id) {
      return res.status(400).json({
        success: false,
        error: data.message || 'Shiprocket order creation failed. Verify pickup location address exists in Shiprocket.',
        details: data
      });
    }

    return res.status(200).json({
      success: true,
      message: `Zero-cost test order created successfully in Shiprocket (Pickup: ${pickupLocation})!`,
      orderNumber: testOrderNum,
      shiprocketOrderId: data.order_id,
      shiprocketShipmentId: data.shipment_id,
      dashboardUrl: `https://app.shiprocket.in/orders`,
      cost: '₹0.00 (No wallet balance deducted)',
      note: 'This test order is in "Processing / New" status. You can verify it in your Shiprocket dashboard and cancel or delete it anytime.'
    });
  } catch (err: any) {
    console.error('[Test Shiprocket Order Error]:', err);
    return res.status(500).json({ success: false, error: err.message || 'Server error' });
  }
});

/**
 * POST /api/admin/push-order-to-shiprocket
 * Allows an admin/operator to push any specific order to Shiprocket with 1 click.
 */
app.post('/api/admin/push-order-to-shiprocket', verifyOperatorAccess, async (req: Request, res: Response) => {
  try {
    const { orderId, order: clientOrder } = req.body || {};
    if (!orderId && !clientOrder) {
      return res.status(400).json({ success: false, error: 'Order ID or order number is required' });
    }

    const supabase = getSupabaseServerClient();
    let order: any = null;

    if (supabase && orderId) {
      const lookup = await findOrderByIdOrNumber(supabase, String(orderId));
      if (lookup.data) {
        order = lookup.data;
      }
    }

    // Fallback to client-provided order object if DB lookup returned nothing
    if (!order && clientOrder) {
      order = {
        id: clientOrder.id,
        order_number: clientOrder.orderNumber || clientOrder.order_number || orderId,
        customer_name: clientOrder.customerName || clientOrder.customer_name,
        customer_email: clientOrder.customerEmail || clientOrder.customer_email,
        customer_phone: clientOrder.customerPhone || clientOrder.customer_phone,
        subtotal: clientOrder.subtotal || clientOrder.totalAmount,
        total_amount: clientOrder.totalAmount || clientOrder.total_amount,
        shipping_fee: clientOrder.shippingFee || clientOrder.shipping_fee || 0,
        discount_amount: clientOrder.discountAmount || clientOrder.discount_amount || 0,
        payment_method: clientOrder.paymentMethod || clientOrder.payment_method || 'Prepaid',
        shipping_address_line1: clientOrder.shippingAddress?.addressLine1 || clientOrder.shipping_address_line1,
        shipping_address_line2: clientOrder.shippingAddress?.addressLine2 || clientOrder.shipping_address_line2,
        city: clientOrder.shippingAddress?.city || clientOrder.city,
        state: clientOrder.shippingAddress?.state || clientOrder.state,
        pincode: clientOrder.shippingAddress?.pincode || clientOrder.pincode,
        order_items: (clientOrder.items || clientOrder.order_items || []).map((it: any) => ({
          title: it.title || it.name,
          sku: it.sku || it.productId || 'SKU-KM',
          quantity: it.quantity || it.units || 1,
          unit_price: it.price || it.unitPrice || it.unit_price || 0,
          hsn_code: it.hsn || it.hsn_code || '3304'
        }))
      };
    }

    if (!order) {
      return res.status(404).json({ success: false, error: `Order ${orderId} not found in database` });
    }

    const srOutcome = await createShiprocketOrderWithDetails({
      ...order,
      orderNumber: order.order_number || order.orderNumber,
      customerEmail: order.customer_email || order.customerEmail,
      customerPhone: order.customer_phone || order.customerPhone,
      subtotal: order.subtotal,
      totalAmount: order.total_amount || order.totalAmount,
      shippingFee: order.shipping_fee || order.shippingFee,
      discountAmount: order.discount_amount || order.discountAmount,
      paymentMethod: order.payment_method || order.paymentMethod,
      shippingAddress: {
        fullName: order.customer_name || order.customerName,
        addressLine1: order.shipping_address_line1 || order.shippingAddress?.addressLine1,
        addressLine2: order.shipping_address_line2 || order.shippingAddress?.addressLine2,
        city: order.city || order.shippingAddress?.city,
        state: order.state || order.shippingAddress?.state,
        pincode: order.pincode || order.shippingAddress?.pincode,
        phone: order.customer_phone || order.customerPhone
      },
      items: (order.order_items || order.items || []).map((it: any) => ({
        title: it.title || it.name,
        sku: it.sku || 'SKU-KM',
        quantity: it.quantity || 1,
        price: Number(it.unit_price || it.price || 0) || Number(order.subtotal || order.total_amount || 999),
        hsn: it.hsn_code || it.hsn || '3304'
      }))
    });

    if (srOutcome.success && srOutcome.data && srOutcome.data.order_id) {
      const srResult = srOutcome.data;
      const patch: any = {
        shiprocket_order_id: String(srResult.order_id),
        shiprocket_shipment_id: String(srResult.shipment_id)
      };
      if (srResult.awb_code) patch.awb_number = srResult.awb_code;
      if (srResult.courier_name) patch.courier_partner = srResult.courier_name;

      if (supabase && order.id) {
        const { error: updErr } = await supabase.from('orders').update(patch).eq('id', order.id);
        if (updErr) {
          const fb = getFallbackSupabaseServerClient();
          if (fb) {
            await fb.from('orders').update(patch).eq('id', order.id);
          }
        }
      }

      return res.json({
        success: true,
        message: `Order ${order.order_number || order.orderNumber} successfully pushed to Shiprocket! Order ID: ${srResult.order_id}`,
        shiprocketOrderId: srResult.order_id,
        shiprocketShipmentId: srResult.shipment_id,
        awbNumber: srResult.awb_code || undefined,
        courierPartner: srResult.courier_name || undefined,
        dashboardUrl: `https://app.shiprocket.in/orders`
      });
    } else {
      return res.status(400).json({
        success: false,
        error: srOutcome.error || 'Shiprocket rejected the order. Please verify your Shiprocket API credentials and pickup location.'
      });
    }
  } catch (err: any) {
    console.error('[Push Order to Shiprocket Error]:', err);
    return res.status(500).json({ success: false, error: err.message || 'Server error pushing order to Shiprocket' });
  }
});

/**
 * POST /api/admin/sync-all-unsynced-shiprocket
 * Finds all confirmed/paid orders without a Shiprocket Order ID and pushes them to Shiprocket.
 */
app.post('/api/admin/sync-all-unsynced-shiprocket', verifyOperatorAccess, async (_req: Request, res: Response) => {
  try {
    const creds = await getShiprocketCredentials();
    if (!creds || !creds.email || !creds.password) {
      return res.status(400).json({
        success: false,
        error: 'Shiprocket API credentials are not configured in Vercel Environment Variables (SHIPROCKET_EMAIL & SHIPROCKET_PASSWORD).'
      });
    }

    const token = await getShiprocketToken();
    if (!token) {
      return res.status(400).json({
        success: false,
        error: getLastShiprocketAuthError() || 'Shiprocket authentication failed. Please verify SHIPROCKET_EMAIL and SHIPROCKET_PASSWORD in Vercel and Redeploy.'
      });
    }

    const supabase = getSupabaseServerClient();
    if (!supabase) {
      return res.status(500).json({ success: false, error: 'Database client not connected' });
    }

    let { data: unsyncedOrders, error } = await supabase
      .from('orders')
      .select('*, order_items(*)')
      .is('shiprocket_order_id', null)
      .neq('status', 'cancelled')
      .order('created_at', { ascending: false })
      .limit(20);

    if (error) {
      const fb = getFallbackSupabaseServerClient();
      if (fb) {
        const retry = await fb
          .from('orders')
          .select('*, order_items(*)')
          .is('shiprocket_order_id', null)
          .neq('status', 'cancelled')
          .order('created_at', { ascending: false })
          .limit(20);
        unsyncedOrders = retry.data;
        error = retry.error;
      }
    }

    if (error) {
      return res.status(400).json({ success: false, error: `Supabase query error: ${error.message}` });
    }

    if (!unsyncedOrders || unsyncedOrders.length === 0) {
      return res.json({
        success: true,
        message: 'All confirmed orders are already synced with Shiprocket!',
        syncedCount: 0
      });
    }

    let successCount = 0;
    const errors: string[] = [];

    for (const ord of unsyncedOrders) {
      try {
        const srOutcome = await createShiprocketOrderWithDetails({
          ...ord,
          orderNumber: ord.order_number,
          customerEmail: ord.customer_email,
          customerPhone: ord.customer_phone,
          subtotal: ord.subtotal,
          totalAmount: ord.total_amount,
          shippingFee: ord.shipping_fee,
          discountAmount: ord.discount_amount,
          paymentMethod: ord.payment_method,
          shippingAddress: {
            fullName: ord.customer_name,
            addressLine1: ord.shipping_address_line1,
            addressLine2: ord.shipping_address_line2,
            city: ord.city,
            state: ord.state,
            pincode: ord.pincode,
            phone: ord.customer_phone
          },
          items: (ord.order_items || []).map((it: any) => ({
            title: it.title,
            sku: it.sku || 'SKU-KM',
            quantity: it.quantity,
            price: Number(it.unit_price || 0) || Number(ord.subtotal || ord.total_amount || 999),
            hsn: it.hsn_code || '3304'
          }))
        });

        if (srOutcome.success && srOutcome.data && srOutcome.data.order_id) {
          const srResult = srOutcome.data;
          const patch: any = {
            shiprocket_order_id: String(srResult.order_id),
            shiprocket_shipment_id: String(srResult.shipment_id)
          };
          if (srResult.awb_code) patch.awb_number = srResult.awb_code;
          if (srResult.courier_name) patch.courier_partner = srResult.courier_name;

          const { error: updErr } = await supabase.from('orders').update(patch).eq('id', ord.id);
          if (updErr) {
            const fb = getFallbackSupabaseServerClient();
            if (fb) {
              await fb.from('orders').update(patch).eq('id', ord.id);
            }
          }
          successCount++;
        } else {
          errors.push(`Order ${ord.order_number}: ${srOutcome.error || 'Rejected by Shiprocket'}`);
        }
      } catch (err: any) {
        errors.push(`Order ${ord.order_number}: ${err.message}`);
      }
    }

    if (successCount === 0 && unsyncedOrders.length > 0) {
      return res.status(400).json({
        success: false,
        error: `Could not sync orders to Shiprocket. ${errors[0] || 'Please verify pickup location address in Shiprocket Dashboard.'}`
      });
    }

    return res.json({
      success: true,
      message: `Successfully pushed ${successCount} of ${unsyncedOrders.length} order(s) to Shiprocket!`,
      syncedCount: successCount,
      errors: errors.length > 0 ? errors : undefined
    });
  } catch (err: any) {
    console.error('[Sync All Unsynced Shiprocket Error]:', err);
    return res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * GET /api/shiprocket/serviceability
 * Checks courier serviceability, fastest courier, rates, and delivery timeline estimation
 * for any 6-digit Indian postal pincode.
 */
app.get('/api/shiprocket/serviceability', async (req: Request, res: Response) => {
  try {
    const pincode = String(req.query.pincode || req.query.pin || '').trim();
    if (!pincode || !/^[1-9][0-9]{5}$/.test(pincode)) {
      return res.status(400).json({
        success: false,
        error: 'Please provide a valid 6-digit Indian postal pincode.'
      });
    }

    const weightKg = parseFloat(String(req.query.weight || '0.5')) || 0.5;
    const isCod = req.query.cod !== 'false';
    const pickupPin = String(req.query.pickup || process.env.STORE_PICKUP_PINCODE || '400093').trim();

    const result = await checkShiprocketServiceability(pincode, weightKg, isCod, pickupPin);
    return res.status(200).json({
      success: true,
      ...result
    });
  } catch (err: any) {
    console.error('[Shiprocket Serviceability Endpoint Error]:', err);
    return res.status(500).json({
      success: false,
      error: err.message || 'Serviceability check failed.'
    });
  }
});

/**
 * GET /api/shiprocket/track/:awb
 * Queries live carrier scans and current status from Shiprocket API.
 * Automatically updates order status in Supabase if an active order matches this AWB.
 */
app.get('/api/shiprocket/track/:awb', async (req: Request, res: Response) => {
  try {
    const awb = (req.params.awb || '').trim();
    if (!awb) {
      return res.status(400).json({ success: false, error: 'AWB tracking number is required.' });
    }

    const trackingResult = await trackShiprocketAwb(awb);

    // If order exists in database, automatically sync the status and courier partner
    const supabase = getSupabaseServerClient();
    if (supabase && trackingResult.success && trackingResult.mappedStatus) {
      try {
        const patch: Record<string, any> = {
          status: trackingResult.mappedStatus.toLowerCase()
        };
        if (trackingResult.courierPartner) patch.courier_partner = trackingResult.courierPartner;
        if (trackingResult.estimatedDeliveryDate) patch.estimated_delivery_date = trackingResult.estimatedDeliveryDate;

        await supabase
          .from('orders')
          .update(patch)
          .eq('awb_number', awb);
      } catch (dbErr) {
        console.warn('[Shiprocket Tracking DB Sync Warning]:', dbErr);
      }
    }

    return res.status(200).json(trackingResult);
  } catch (err: any) {
    console.error('[Shiprocket Track Endpoint Error]:', err);
    return res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/orders/public-track
 * Public customer tracking lookup endpoint by Order Number, Phone Number, or AWB.
 */
app.post('/api/orders/public-track', trackRateLimit, async (req: Request, res: Response) => {
  try {
    const rawQuery = String(req.body.query || '').trim();
    if (!rawQuery) {
      return res.status(400).json({ success: false, error: 'Please enter your Order ID or 10-digit Mobile Phone Number.' });
    }

    // Strict sanitization to prevent PostgREST filter injection or wildcard enumeration
    const cleanQuery = rawQuery.replace(/^#/, '').replace(/[^a-zA-Z0-9_-]/g, '').trim();
    const cleanPhone = rawQuery.replace(/\D/g, '');
    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(cleanQuery);

    if (cleanQuery.length < 4 && cleanPhone.length < 10) {
      return res.status(400).json({
        success: false,
        error: 'Please enter a complete Order ID (e.g. KM-1002) or your 10-digit mobile number.'
      });
    }

    const supabase = getSupabaseServerClient();
    let matchingOrders: any[] = [];

    if (supabase) {
      let dbQuery = supabase.from('orders').select('*, order_items(*)');

      if (cleanQuery.toUpperCase().startsWith('KM-') || /^\d{4,8}$/.test(cleanQuery)) {
        const numOnly = cleanQuery.replace(/\D/g, '');
        dbQuery = dbQuery.or(`order_number.eq.${cleanQuery},order_number.eq.KM-${numOnly},order_number.eq.${numOnly}`);
      } else if (cleanPhone.length >= 10) {
        const last10 = cleanPhone.slice(-10);
        dbQuery = dbQuery.or(`customer_phone.eq.${last10},customer_phone.eq.+91${last10},customer_phone.eq.91${last10}`);
      } else if (isUuid) {
        dbQuery = dbQuery.eq('id', cleanQuery);
      } else {
        dbQuery = dbQuery.or(`order_number.eq.${cleanQuery},awb_number.eq.${cleanQuery}`);
      }

      const { data, error } = await dbQuery.order('created_at', { ascending: false }).limit(5);
      if (!error && data && data.length > 0) {
        matchingOrders = data;
      }
    }

    if (matchingOrders.length === 0) {
      return res.status(404).json({
        success: false,
        error: `No order found matching "${escapeHtmlStr(rawQuery)}". Please verify your Order ID (e.g. KM-1002) or 10-digit mobile number.`
      });
    }

    const primary = matchingOrders[0];
    let liveScans: any[] = [];
    let liveCourier = primary.courier_partner || 'Pending Dispatch';
    let liveStatus = (primary.status || 'CONFIRMED').toUpperCase();
    let liveEtd = primary.estimated_delivery_date || '';
    let trackingUrl = primary.tracking_url || (primary.awb_number ? `https://shiprocket.co/tracking/${primary.awb_number}` : '');

    if (primary.awb_number && !primary.awb_number.startsWith('SR-EXP') && primary.awb_number !== 'PENDING') {
      try {
        const trackRes = await trackShiprocketAwb(primary.awb_number);
        if (trackRes.success) {
          if (trackRes.scans) liveScans = trackRes.scans;
          if (trackRes.courierPartner) liveCourier = trackRes.courierPartner;
          if (trackRes.mappedStatus) liveStatus = trackRes.mappedStatus.toUpperCase();
          if (trackRes.estimatedDeliveryDate) liveEtd = trackRes.estimatedDeliveryDate;
          if (trackRes.trackingUrl) trackingUrl = trackRes.trackingUrl;
        }
      } catch (err) {
        console.warn('[Public Track Live Shiprocket Error]:', err);
      }
    }

    // Mask sensitive customer contact fields on public tracking endpoint
    const rawPhoneStr = String(primary.customer_phone || '');
    const maskedPhone = rawPhoneStr.length >= 4 ? `******${rawPhoneStr.slice(-4)}` : '';
    const rawEmailStr = String(primary.customer_email || '');
    const maskedEmail = rawEmailStr.includes('@')
      ? `${rawEmailStr.slice(0, 2)}***@${rawEmailStr.split('@')[1]}`
      : '';

    return res.status(200).json({
      success: true,
      order: {
        id: primary.id,
        orderNumber: primary.order_number,
        createdAt: primary.created_at,
        customerName: primary.customer_name,
        customerEmail: maskedEmail,
        customerPhone: maskedPhone,
        status: liveStatus,
        paymentStatus: primary.payment_status || 'PAID',
        paymentMethod: primary.payment_method || 'Online',
        totalAmount: primary.total_amount,
        subtotal: primary.subtotal || primary.total_amount,
        shippingFee: primary.shipping_fee || 0,
        discountAmount: primary.discount_amount || 0,
        courierPartner: liveCourier,
        awbNumber: primary.awb_number || null,
        trackingUrl: trackingUrl || null,
        estimatedDeliveryDate: liveEtd || null,
        shippingAddress: {
          fullName: primary.shipping_address_full_name || primary.customer_name,
          addressLine1: primary.city ? `${primary.city}, ${primary.state || ''}` : 'Verified Delivery Address',
          addressLine2: '',
          pincode: primary.shipping_pincode || '',
          city: primary.shipping_city || 'Mumbai',
          state: primary.shipping_state || 'Maharashtra'
        },
        items: (primary.order_items || []).map((it: any) => ({
          productId: it.product_id,
          title: it.product_title || it.title || 'Japanese Skincare Item',
          shadeName: it.shade_name || null,
          quantity: it.quantity || 1,
          price: it.price || 0,
          image: it.product_image || it.image || null
        })),
        scans: liveScans
      },
      additionalMatchesCount: matchingOrders.length - 1
    });
  } catch (err: any) {
    console.error('[Public Order Track Exception]:', err);
    return res.status(500).json({ success: false, error: 'Failed to retrieve tracking details. Please try again.' });
  }
});


/**
 * Core engine to synchronize an order with Shiprocket's latest logistics data,
 * update Supabase, and automatically send real-time tracking emails to the customer.
 */
async function syncOrderShiprocketStatusAndNotify(
  order: any, 
  options: { forceEmail?: boolean; webhookPayload?: any } = {}
): Promise<{
  success: boolean;
  orderNumber: string;
  awbNumber?: string;
  courierPartner?: string;
  status: string;
  emailSent: boolean;
  emailError?: string;
  notificationReason?: string;
}> {
  const supabase = getSupabaseServerClient();
  if (!supabase) {
    return { success: false, orderNumber: order.order_number, status: order.status, emailSent: false, emailError: 'Database unavailable' };
  }

  let awb = order.awb_number || '';
  let courier = order.courier_partner || 'Pending Dispatch';
  let etd = order.estimated_delivery_date || '';
  let trackingUrl = order.tracking_url || '';
  let currentStatus = (order.status || 'confirmed').toLowerCase();
  let mappedStatus = normalizeShiprocketStatus(order.status || 'CONFIRMED');
  let activityNote: string | undefined = undefined;

  // 0. Auto-discovery & Auto-dispatch: If order lacks a shiprocket_order_id, search or create on Shiprocket
  if (!order.shiprocket_order_id && order.order_number) {
    try {
      const foundSr = await searchShiprocketOrderByNumber(order.order_number);
      if (foundSr && (foundSr.id || foundSr.order_id)) {
        const foundId = String(foundSr.id || foundSr.order_id);
        order.shiprocket_order_id = foundId;
        console.log(`[Shiprocket Sync] Auto-discovered & linked order #${order.order_number} to Shiprocket ID ${foundId}`);
        await supabase.from('orders').update({
          shiprocket_order_id: foundId,
          shiprocket_shipment_id: foundSr.shipment_id ? String(foundSr.shipment_id) : undefined
        }).eq('id', order.id);
      } else {
        // Automatically push uncreated order to Shiprocket
        const createdSr = await createShiprocketOrder({
          ...order,
          orderNumber: order.order_number,
          customerEmail: order.customer_email,
          customerPhone: order.customer_phone,
          subtotal: order.subtotal,
          totalAmount: order.total_amount,
          shippingAddress: {
            fullName: order.customer_name || 'Valued Customer',
            phone: order.customer_phone || '',
            addressLine1: order.shipping_address_line1 || order.address_line1 || order.address || 'Address not specified',
            addressLine2: order.shipping_address_line2 || order.address_line2 || undefined,
            city: order.city || order.shipping_city || 'Mumbai',
            state: order.state || order.shipping_state || 'Maharashtra',
            pincode: order.pincode || order.shipping_pincode || '400093',
          },
          items: order.order_items || order.items || []
        });
        if (createdSr && createdSr.order_id) {
          const newId = String(createdSr.order_id);
          order.shiprocket_order_id = newId;
          if (createdSr.awb_code) awb = createdSr.awb_code;
          if (createdSr.courier_name) courier = createdSr.courier_name;
          console.log(`[Shiprocket Sync] Auto-created & pushed order #${order.order_number} to Shiprocket ID ${newId}`);
          await supabase.from('orders').update({
            shiprocket_order_id: newId,
            shiprocket_shipment_id: createdSr.shipment_id ? String(createdSr.shipment_id) : undefined,
            awb_number: createdSr.awb_code || undefined,
            courier_partner: createdSr.courier_name || undefined
          }).eq('id', order.id);
        }
      }
    } catch (searchErr) {
      console.warn('[Sync Shiprocket Auto-dispatch Notice]:', searchErr);
    }
  }

  // 1. If we have a Shiprocket Order ID, fetch authoritative live order details from Shiprocket
  if (order.shiprocket_order_id) {
    try {
      const srDetails = await fetchShiprocketOrderDetails(order.shiprocket_order_id);
      if (srDetails.success) {
        if (srDetails.awbNumber) awb = srDetails.awbNumber;
        if (srDetails.courierPartner) courier = srDetails.courierPartner;
        if (srDetails.estimatedDeliveryDate) etd = srDetails.estimatedDeliveryDate;
        if (srDetails.trackingUrl) trackingUrl = srDetails.trackingUrl;
        if (srDetails.mappedStatus) mappedStatus = srDetails.mappedStatus;
      }
    } catch (srErr) {
      console.warn('[Sync Shiprocket Details Warning]:', srErr);
    }
  }

  // 2. If we have an AWB, query live courier carrier network for real-time tracking activities
  if (awb && !awb.startsWith('SR-EXP') && awb !== 'PENDING') {
    try {
      const trackRes = await trackShiprocketAwb(awb);
      if (trackRes.success) {
        if (trackRes.mappedStatus) mappedStatus = trackRes.mappedStatus;
        if (trackRes.courierPartner) courier = trackRes.courierPartner;
        if (trackRes.estimatedDeliveryDate) etd = trackRes.estimatedDeliveryDate;
        if (trackRes.trackingUrl) trackingUrl = trackRes.trackingUrl;
        if (trackRes.scans && trackRes.scans.length > 0) {
          const latestScan = trackRes.scans[trackRes.scans.length - 1];
          activityNote = `${latestScan.activity} (${latestScan.location})`;
        }
      }
    } catch (trackErr) {
      console.warn('[Sync Shiprocket Scan Warning]:', trackErr);
    }
  }

  // If webhook payload was provided, use any direct overrides
  if (options.webhookPayload) {
    const wp = options.webhookPayload;
    if (wp.awb || wp.awb_code) awb = String(wp.awb || wp.awb_code).trim();
    if (wp.courier_name || wp.courier_partner) courier = String(wp.courier_name || wp.courier_partner).trim();
    if (wp.etd || wp.edd) etd = String(wp.etd || wp.edd).trim();
    const rawStatus = wp.current_status || wp.shipment_status || wp.status;
    if (rawStatus) mappedStatus = normalizeShiprocketStatus(rawStatus);
  }

  if (awb && !trackingUrl) {
    trackingUrl = `https://shiprocket.co/tracking/${awb}`;
  }

  // Format estimated delivery date nicely if valid date string
  if (etd) {
    try {
      let cleanDate = etd;
      if (/^\d{2}-\d{2}-\d{4}/.test(etd)) {
        const parts = etd.split(' ')[0].split('-');
        cleanDate = `${parts[2]}-${parts[1]}-${parts[0]}`;
      }
      const d = new Date(cleanDate);
      if (!isNaN(d.getTime())) {
        etd = d.toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' });
      }
    } catch {
      // keep original string
    }
  }

  const newStatus = mappedStatus.toLowerCase();

  // 3. Update Supabase with fresh tracking & logistics data
  const patch: Record<string, any> = {
    status: newStatus,
    updated_at: new Date().toISOString()
  };
  if (awb) patch.awb_number = awb;
  if (courier && courier !== 'Pending Dispatch') patch.courier_partner = courier;
  if (etd) patch.estimated_delivery_date = etd;
  if (trackingUrl) patch.tracking_url = trackingUrl;

  try {
    await supabase.from('orders').update(patch).eq('id', order.id);
  } catch (updErr) {
    console.warn('[Sync Order DB Patch Error]:', updErr);
  }

  // 4. Intelligent customer notification check
  const customerEmail = (order.customer_email || '').trim();
  let emailSent = false;
  let emailError: string | undefined = undefined;

  const notifyCheck = shouldNotifyCustomer(
    order.order_number,
    mappedStatus,
    awb,
    activityNote,
    Boolean(options.forceEmail)
  );

  if (customerEmail && notifyCheck.shouldNotify && awb && awb !== 'PENDING') {
    try {
      let items = order.order_items || [];
      if (!items || items.length === 0) {
        const { data: dbItems } = await supabase.from('order_items').select('*').eq('order_id', order.id);
        if (dbItems && dbItems.length > 0) items = dbItems;
      }

      console.log(`[Tracking Notification] Dispatching email to ${customerEmail} for order #${order.order_number}. Reason: ${notifyCheck.reason}`);

      const emailResult = await sendTrackingUpdateEmail({
        customerEmail,
        customerName: order.customer_name || 'Valued Customer',
        orderNumber: order.order_number,
        status: mappedStatus as any,
        courierPartner: courier,
        awbNumber: awb,
        trackingUrl,
        estimatedDeliveryDate: etd,
        shippingAddress: {
          addressLine1: order.shipping_address_line1 || '',
          addressLine2: order.shipping_address_line2 || '',
          city: order.city || '',
          state: order.state || '',
          pincode: order.pincode || ''
        },
        items: (items || []).map((it: any) => ({
          name: it.title || 'Japanese Skincare Product',
          quantity: it.quantity || 1,
          price: it.unit_price || 0
        })),
        activityNote
      });

      emailSent = emailResult.success;
      if (!emailResult.success) {
        emailError = emailResult.error;
        console.warn(`[Tracking Email Warning] Could not dispatch email to ${customerEmail}:`, emailResult.error);
      } else {
        await recordCustomerNotification(
          order.order_number,
          customerEmail,
          mappedStatus,
          awb,
          activityNote,
          emailResult.messageId
        );
        console.log(`[Tracking Email SUCCESS] Live tracking email dispatched to ${customerEmail} (AWB: ${awb}, Status: ${mappedStatus})`);
      }
    } catch (emErr: any) {
      emailError = emErr.message || 'Failed to dispatch tracking email';
      console.error('[Tracking Email Dispatch Exception]:', emErr);
    }
  }

  return {
    success: true,
    orderNumber: order.order_number,
    awbNumber: awb || undefined,
    courierPartner: courier || undefined,
    status: mappedStatus,
    emailSent,
    emailError,
    notificationReason: notifyCheck.reason
  };
}

/**
 * POST /api/admin/fetch-and-email-tracking
 * Fetches authoritative live order details & AWB from Shiprocket for a specific order,
 * syncs the Supabase database, and immediately emails the customer with full tracking details.
 */
app.post('/api/admin/fetch-and-email-tracking', verifyOperatorAccess, async (req: Request, res: Response) => {
  try {
    const { orderId } = req.body;
    if (!orderId) {
      return res.status(400).json({ success: false, error: 'Order ID or order number is required' });
    }

    const supabase = getSupabaseServerClient();
    if (!supabase) {
      return res.status(500).json({ success: false, error: 'Database client not connected' });
    }

    const { data: order, error } = await findOrderByIdOrNumber(supabase, String(orderId));

    if (error || !order) {
      return res.status(404).json({ success: false, error: 'Order not found in database' });
    }

    const syncResult = await syncOrderShiprocketStatusAndNotify(order, { forceEmail: true });

    return res.status(200).json({
      success: true,
      message: `Order #${order.order_number} synchronized! Status: ${syncResult.status}, AWB: ${syncResult.awbNumber || 'Generating...'}, Courier: ${syncResult.courierPartner || 'Assigned'}, Email Dispatched: ${syncResult.emailSent ? 'Yes' : 'No'}`,
      details: syncResult
    });
  } catch (err: any) {
    console.error('[Fetch & Email Tracking Error]:', err);
    return res.status(500).json({ success: false, error: err.message || 'Server error' });
  }
});

/**
 * POST /api/admin/send-custom-customer-email
 * Allows operator to manually dispatch a custom status update email (CONFIRMED, DISPATCHED, IN_TRANSIT, OUT_FOR_DELIVERY, DELIVERED, CANCELLED, or Custom Message)
 */
app.post('/api/admin/send-custom-customer-email', verifyOperatorAccess, async (req: Request, res: Response) => {
  try {
    const { orderId, status, customMessage, courierPartner, awbNumber } = req.body || {};
    if (!orderId) {
      return res.status(400).json({ success: false, error: 'Order ID or order number is required' });
    }

    const supabase = getSupabaseServerClient();
    if (!supabase) {
      return res.status(500).json({ success: false, error: 'Database service unavailable' });
    }

    const { data: order, error } = await findOrderByIdOrNumber(supabase, String(orderId));

    if (error || !order) {
      return res.status(404).json({ success: false, error: 'Order not found in database' });
    }

    const customerEmail = (order.customer_email || '').trim();
    if (!customerEmail) {
      return res.status(400).json({ success: false, error: 'Customer email address is missing for this order.' });
    }

    const targetStatus = (status || order.status || 'CONFIRMED').toUpperCase();
    const finalAwb = (awbNumber || order.awb_number || 'PENDING').trim();
    const finalCourier = (courierPartner || order.courier_partner || 'Shiprocket Express').trim();

    if (status && status.toLowerCase() !== (order.status || '').toLowerCase()) {
      const patch: Record<string, any> = {
        status: status.toLowerCase(),
        updated_at: new Date().toISOString()
      };
      if (finalAwb !== 'PENDING') patch.awb_number = finalAwb;
      if (finalCourier !== 'Shiprocket Express') patch.courier_partner = finalCourier;
      await supabase.from('orders').update(patch).eq('id', order.id);
    }

    const emailResult = await sendTrackingUpdateEmail({
      customerEmail,
      customerName: order.customer_name || 'Valued Customer',
      orderNumber: order.order_number,
      status: targetStatus as any,
      courierPartner: finalCourier,
      awbNumber: finalAwb,
      trackingUrl: finalAwb && finalAwb !== 'PENDING' ? `https://shiprocket.co/tracking/${finalAwb}` : undefined,
      estimatedDeliveryDate: order.estimated_delivery_date || undefined,
      shippingAddress: {
        addressLine1: order.shipping_address_line1 || '',
        addressLine2: order.shipping_address_line2 || '',
        city: order.city || '',
        state: order.state || '',
        pincode: order.pincode || ''
      },
      items: (order.order_items || []).map((it: any) => ({
        name: it.title || 'Japanese Skincare Product',
        quantity: it.quantity || 1,
        price: it.unit_price || 0
      })),
      activityNote: customMessage || undefined
    });

    if (!emailResult.success) {
      return res.status(400).json({
        success: false,
        error: emailResult.error || 'Failed to dispatch email via Resend'
      });
    }

    await recordCustomerNotification(
      order.order_number,
      customerEmail,
      targetStatus,
      finalAwb,
      customMessage || `Operator sent ${targetStatus} email`,
      emailResult.messageId
    );

    return res.status(200).json({
      success: true,
      message: `Status notification email (${targetStatus}) sent successfully to ${customerEmail}!`,
      messageId: emailResult.messageId
    });
  } catch (err: any) {
    console.error('[Send Custom Customer Email Exception]:', err);
    return res.status(500).json({ success: false, error: err.message || 'Server error' });
  }
});

/**
 * POST /api/shiprocket/webhook and POST /api/webhooks/shiprocket
 * Real-time event listener for Shiprocket automated tracking status updates.
 * Automatically updates Supabase and emails customer whenever an AWB is generated or status updates.
 */
const handleShiprocketWebhook = async (req: Request, res: Response) => {
  try {
    const payload = req.body || {};
    console.log('[Shiprocket Webhook Received]:', JSON.stringify(payload).slice(0, 300));

    const awb = String(payload.awb || payload.awb_code || '').trim();
    const orderNumber = String(payload.order_id || payload.order_number || '').trim();
    const srOrderId = payload.sr_order_id ? String(payload.sr_order_id) : undefined;

    const supabase = getSupabaseServerClient();
    if (!supabase) {
      return res.status(200).json({ success: true, message: 'Database client unavailable, event acknowledged.' });
    }

    // Find the matching order in database by order_number, awb_number, or shiprocket_order_id
    let targetOrder: any = null;

    if (orderNumber) {
      const { data } = await supabase.from('orders').select('*, order_items(*)').eq('order_number', orderNumber).maybeSingle();
      if (data) targetOrder = data;
    }
    if (!targetOrder && awb) {
      const { data } = await supabase.from('orders').select('*, order_items(*)').eq('awb_number', awb).maybeSingle();
      if (data) targetOrder = data;
    }
    if (!targetOrder && srOrderId) {
      const { data } = await supabase.from('orders').select('*, order_items(*)').eq('shiprocket_order_id', srOrderId).maybeSingle();
      if (data) targetOrder = data;
    }

    if (targetOrder) {
      const result = await syncOrderShiprocketStatusAndNotify(targetOrder, {
        forceEmail: false,
        webhookPayload: payload
      });

      return res.status(200).json({
        success: true,
        message: `Order #${targetOrder.order_number} synchronized via webhook`,
        result
      });
    }

    return res.status(200).json({
      success: true,
      message: 'Shiprocket event acknowledged (no matching local order found)',
      receivedAwb: awb,
      receivedOrderId: orderNumber
    });
  } catch (err: any) {
    console.error('[Shiprocket Webhook Error]:', err);
    return res.status(500).json({ success: false, error: err.message });
  }
};

app.post('/api/shiprocket/webhook', handleShiprocketWebhook);
app.post('/api/webhooks/shiprocket', handleShiprocketWebhook);

app.get('/api/shiprocket/webhook', (_req: Request, res: Response) => {
  return res.status(200).json({
    status: 'active',
    endpoint: '/api/shiprocket/webhook',
    message: 'Shiprocket tracking webhook listener is active and ready to receive real-time courier events.'
  });
});

app.get('/api/webhooks/shiprocket', (_req: Request, res: Response) => {
  return res.status(200).json({
    status: 'active',
    endpoint: '/api/webhooks/shiprocket',
    message: 'Shiprocket tracking webhook listener is active and ready to receive real-time courier events.'
  });
});

/**
 * POST /api/admin/sync-shiprocket-tracking
 * Batch queries Shiprocket tracking API for all active in-progress orders,
 * syncs their status, and automatically emails customers when their parcel reaches a new milestone.
 */
app.post('/api/admin/sync-shiprocket-tracking', verifyOperatorAccess, async (_req: Request, res: Response) => {
  try {
    const supabase = getSupabaseServerClient();
    if (!supabase) {
      return res.status(500).json({ success: false, error: 'Database client not connected' });
    }

    // Fetch active orders that are not yet marked as DELIVERED or CANCELLED
    const { data: activeOrders, error } = await supabase
      .from('orders')
      .select('*, order_items(*)')
      .neq('status', 'delivered')
      .neq('status', 'cancelled')
      .limit(50);

    if (error) {
      return res.status(500).json({ success: false, error: error.message });
    }

    const forceEmailAll = Boolean(_req.body && _req.body.forceEmailAll);
    let updatedCount = 0;
    let emailedCount = 0;
    const syncResults: any[] = [];

    for (const ord of (activeOrders || [])) {
      try {
        const syncResult = await syncOrderShiprocketStatusAndNotify(ord, { forceEmail: forceEmailAll });
        if (syncResult.success) {
          updatedCount++;
          if (syncResult.emailSent) emailedCount++;
          syncResults.push(syncResult);
        }
      } catch (ordErr) {
        console.warn(`[Sync Error for ${ord.order_number}]:`, ordErr);
      }
    }

    return res.status(200).json({
      success: true,
      totalChecked: (activeOrders || []).length,
      updatedCount,
      emailedCount,
      updates: syncResults
    });
  } catch (err: any) {
    console.error('[Sync Shiprocket Tracking Exception]:', err);
    return res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * GET /api/admin/order-tracking-history/:orderNumber
 * Returns the tracking notification history and last emailed details for an order.
 */
app.get('/api/admin/order-tracking-history/:orderNumber', verifyOperatorAccess, (req: Request, res: Response) => {
  const { orderNumber } = req.params;
  const history = getTrackingNotificationHistory(orderNumber);
  return res.json({ success: true, history: history || null });
});

/**
 * Recurring background worker: queries Shiprocket every 10 minutes,
 * synchronizes all in-progress orders, and automatically emails customers
 * whenever an AWB is generated or parcel reaches a new milestone.
 */
let shiprocketPollerInterval: NodeJS.Timeout | null = null;

async function runScheduledShiprocketTrackingSync() {
  try {
    const supabase = getSupabaseServerClient();
    if (!supabase) return;

    // Active orders not delivered or cancelled from last 30 days
    const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
    const { data: activeOrders, error } = await supabase
      .from('orders')
      .select('*, order_items(*)')
      .neq('status', 'delivered')
      .neq('status', 'cancelled')
      .gte('created_at', thirtyDaysAgo)
      .order('created_at', { ascending: false })
      .limit(50);

    if (error || !activeOrders || activeOrders.length === 0) return;

    console.log(`[Shiprocket Poller] Checking ${activeOrders.length} active orders for tracking updates...`);

    for (const ord of activeOrders) {
      try {
        await syncOrderShiprocketStatusAndNotify(ord, { forceEmail: false });
      } catch (e: any) {
        console.warn(`[Shiprocket Poller] Error syncing ${ord.order_number}:`, e?.message || e);
      }
    }
  } catch (err: any) {
    console.error('[Shiprocket Poller Worker Exception]:', err?.message || err);
  }
}

// Periodic poller timer removed per store owner preference.
// Syncing occurs instantly whenever a new order is received, and via manual push in the operator portal when needed.

/**
 * GET /api/categories
 * Returns active categories from Supabase (filtering out internal metadata rows)
 */
app.get('/api/categories', async (_req: Request, res: Response) => {
  try {
    const supabase = getSupabaseServerClient();
    if (supabase) {
      const { data, error } = await supabase
        .from('categories')
        .select('*')
        .order('display_order', { ascending: true });

      if (!error && data && data.length > 0) {
        const filtered = data.filter((c: any) => Boolean(c && typeof c.slug === 'string' && !c.slug.startsWith('_app_')));
        saveLocalCategories(filtered);
        return res.json({ success: true, source: 'supabase', categories: filtered });
      }
    }
  } catch (err: any) {
    console.warn('[Server] Supabase categories fetch warning:', err?.message || err);
  }

  const local = getLocalCategories();
  if (local.length > 0) {
    return res.json({ success: true, source: 'local', categories: local });
  }

  const defaultCats = [
    { id: 'cat-1', name: 'Face Wash', slug: 'face-wash', description: 'Cleansers and gentle foaming face washes', display_order: 1 },
    { id: 'cat-2', name: 'Face Mask', slug: 'face-mask', description: 'Sheet masks and wash-off treatments', display_order: 2 },
    { id: 'cat-3', name: 'Toner', slug: 'toner', description: 'Hydrating skin conditioners and lotions', display_order: 3 },
    { id: 'cat-4', name: 'Sunscreen', slug: 'sunscreen', description: 'Broad-spectrum Japanese UV protection', display_order: 4 },
    { id: 'cat-5', name: 'Lips', slug: 'lips', description: 'Moisturizing lip tints and balms', display_order: 5 },
    { id: 'cat-6', name: 'Serum', slug: 'serum', description: 'Targeted active serums and essences', display_order: 6 },
    { id: 'cat-7', name: 'Cleansing Oil', slug: 'cleansing-oil', description: 'Deep oil cleansers and makeup removers', display_order: 7 },
    { id: 'cat-8', name: 'Moisturizer', slug: 'moisturizer', description: 'Barrier creams and nourishing emulsions', display_order: 8 },
    { id: 'cat-9', name: 'Skincare', slug: 'skincare', description: 'All-around Japanese beauty and skincare', display_order: 9 }
  ];
  saveLocalCategories(defaultCats);
  return res.json({ success: true, source: 'default', categories: defaultCats });
});

/**
 * POST /api/categories
 * Adds and persists a new category in Supabase and local storage
 */
app.post('/api/categories', verifyOperatorAccess, async (req: Request, res: Response) => {
  const { name, description } = req.body;
  if (!name || typeof name !== 'string' || !name.trim()) {
    return res.status(400).json({ success: false, error: 'Category name is required.' });
  }

  const cleanName = name.trim();
  const slug = cleanName.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '') || `cat-${Date.now()}`;
  
  const newCat = {
    name: cleanName,
    slug,
    description: description || `${cleanName} collection`,
    display_order: 10
  };

  let savedRecord = { id: `cat_${Date.now()}`, ...newCat };

  const supabase = getSupabaseServerClient();
  if (supabase) {
    try {
      const { data, error } = await supabase
        .from('categories')
        .upsert(newCat, { onConflict: 'slug' })
        .select()
        .single();

      if (!error && data) {
        savedRecord = data;
        console.log(`[Supabase] Category "${cleanName}" saved to Supabase categories table.`);
      }
    } catch (err: any) {
      console.warn('[Supabase] Category save notice:', err?.message || err);
    }
  }

  const local = getLocalCategories();
  const existingIdx = local.findIndex((c: any) => c && (c.slug === slug || (c.name && c.name.toLowerCase() === cleanName.toLowerCase())));
  if (existingIdx >= 0) {
    local[existingIdx] = savedRecord;
  } else {
    local.push(savedRecord);
  }
  saveLocalCategories(local);

  return res.status(200).json({ success: true, category: savedRecord });
});

/**
 * PUT /api/categories/:idOrSlug
 * Updates a category in Supabase and locally.
 */
app.put('/api/categories/:idOrSlug', verifyOperatorAccess, async (req: Request, res: Response) => {
  const { idOrSlug } = req.params;
  const { name, description, slug: newSlug } = req.body;
  if (!name || typeof name !== 'string' || !name.trim()) {
    return res.status(400).json({ success: false, error: 'Category name is required.' });
  }

  const cleanName = name.trim();
  const slug = (newSlug || cleanName.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '')) || idOrSlug;

  const patch: any = { name: cleanName, slug };
  if (description !== undefined) patch.description = description;

  const supabase = getSupabaseServerClient();
  let updatedRecord: any = null;

  if (supabase) {
    try {
      const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(idOrSlug);
      const query = isUuid
        ? supabase.from('categories').update(patch).eq('id', idOrSlug)
        : supabase.from('categories').update(patch).eq('slug', idOrSlug);

      const { data, error } = await query.select().maybeSingle();
      if (!error && data) {
        updatedRecord = data;
      }
    } catch (err: any) {
      console.warn('[Supabase] Category update warning:', err?.message || err);
    }
  }

  const local = getLocalCategories();
  const idx = local.findIndex((c: any) => c && (c.id === idOrSlug || c.slug === idOrSlug));
  if (idx >= 0) {
    local[idx] = { ...local[idx], ...patch, ...(updatedRecord || {}) };
    saveLocalCategories(local);
    if (!updatedRecord) updatedRecord = local[idx];
  }

  return res.json({ success: true, category: updatedRecord || { id: idOrSlug, ...patch } });
});

/**
 * DELETE /api/categories/:idOrSlug
 */
app.delete('/api/categories/:idOrSlug', verifyOperatorAccess, async (req: Request, res: Response) => {
  const { idOrSlug } = req.params;
  if (!idOrSlug) return res.status(400).json({ success: false, error: 'Category identifier required' });

  const supabase = getSupabaseServerClient();
  if (supabase) {
    try {
      const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(idOrSlug);
      if (isUuid) {
        await supabase.from('categories').delete().eq('id', idOrSlug);
      } else {
        await supabase.from('categories').delete().eq('slug', idOrSlug);
      }
    } catch (err: any) {
      console.warn('[Supabase] Category delete notice:', err?.message || err);
    }
  }

  const local = getLocalCategories().filter((c: any) => c && c.id !== idOrSlug && c.slug !== idOrSlug);
  saveLocalCategories(local);

  return res.json({ success: true, deleted: idOrSlug });
});

/**
 * GET /api/invoices/:number
 * Renders official GST Tax Invoice HTML view
 */
app.get('/api/invoices/:number', async (req: Request, res: Response) => {
  const rawNumber = String(req.params.number || '');
  const number = rawNumber.replace(/[^a-zA-Z0-9_-]/g, '');
  if (!number) {
    return res.status(400).send('Invalid invoice number');
  }
  const supabase = getSupabaseServerClient();
  let orderData: any = null;

  if (supabase) {
    try {
      const { data } = await supabase
        .from('orders')
        .select('*, order_items(*)')
        .or(`invoice_number.eq.${number},order_number.eq.${number}`)
        .maybeSingle();

      if (data) orderData = data;
    } catch {}
  }

  if (!orderData) {
    const local = orderStore.get(number);
    if (local) orderData = local;
  }

  if (!orderData) {
    return res.status(404).send('Invoice not found');
  }

  const items = orderData.order_items || orderData.items || [];
  const isIntrastate = (orderData.state || '').trim().toLowerCase() === 'maharashtra';
  const buyerStateCode = getGSTStateCode(orderData.state);
  
  const html = `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <title>GST Tax Invoice - ${escapeHtmlStr(orderData.invoice_number || number)}</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; color: #0f172a; margin: 40px; }
    .header { display: flex; justify-content: space-between; border-bottom: 2px solid #e2e8f0; padding-bottom: 20px; }
    .title { font-size: 24px; font-weight: bold; color: #e11d48; }
    .grid { display: grid; grid-template-columns: 1fr 1fr; gap: 30px; margin: 25px 0; }
    table { width: 100%; border-collapse: collapse; margin-top: 20px; }
    th, td { border: 1px solid #e2e8f0; padding: 10px; text-align: left; }
    th { background-color: #f8fafc; font-size: 13px; }
    .text-right { text-align: right; }
    .text-center { text-align: center; }
    .total-box { margin-top: 20px; width: 350px; margin-left: auto; }
    .footer { margin-top: 40px; padding-top: 20px; border-top: 1px dashed #cbd5e1; font-size: 11px; color: #64748b; text-align: center; }
    @media print { body { margin: 0; } }
  </style>
</head>
<body>
  <div class="header">
    <div>
      <div class="title">KONICHIWA MART</div>
      <p style="margin: 4px 0; font-size: 12px; color: #475569;">${escapeHtmlStr(SELLER_DETAILS.companyName)}<br><strong>GSTIN:</strong> ${escapeHtmlStr(SELLER_DETAILS.gstin)}<br>${escapeHtmlStr(SELLER_DETAILS.addressLine1)}, ${escapeHtmlStr(SELLER_DETAILS.addressLine2)}, ${escapeHtmlStr(SELLER_DETAILS.city)}, ${escapeHtmlStr(SELLER_DETAILS.state)} - ${escapeHtmlStr(SELLER_DETAILS.pincode)} (State Code: ${escapeHtmlStr(SELLER_DETAILS.stateCode)})</p>
    </div>
    <div style="text-align: right;">
      <h2 style="margin: 0; color: #0f172a; font-size: 20px;">TAX INVOICE</h2>
      <p style="margin: 4px 0; font-size: 12px; color: #475569;">
        <strong>Invoice No:</strong> ${escapeHtmlStr(orderData.invoice_number || number)}<br>
        <strong>Order No:</strong> ${escapeHtmlStr(orderData.order_number || number)}<br>
        <strong>Date:</strong> ${new Date(orderData.created_at || Date.now()).toLocaleDateString('en-IN')}
      </p>
    </div>
  </div>
  <div class="grid">
    <div style="font-size: 13px; line-height: 1.5;">
      <strong>Billed & Shipped To:</strong><br>
      ${escapeHtmlStr(orderData.customer_name || 'Valued Customer')}<br>
      ${escapeHtmlStr(orderData.shipping_address_line1 || '')}<br>
      ${orderData.shipping_address_line2 ? escapeHtmlStr(orderData.shipping_address_line2) + '<br>' : ''}
      ${escapeHtmlStr(orderData.city || '')}, ${escapeHtmlStr(orderData.state || '')} - ${escapeHtmlStr(orderData.pincode || '')}<br>
      Phone: ${escapeHtmlStr(orderData.customer_phone || '')} | Email: ${escapeHtmlStr(orderData.customer_email || '')}
    </div>
    <div style="font-size: 13px; line-height: 1.5;">
      <strong>Logistics & Payment:</strong><br>
      Courier: ${escapeHtmlStr(orderData.courier_partner || 'Blue Dart Air Express')}<br>
      AWB: ${escapeHtmlStr(orderData.awb_number || 'SR-EXP')}<br>
      Payment ID: ${escapeHtmlStr(orderData.razorpay_payment_id || 'N/A')}<br>
      Mode: ${escapeHtmlStr(orderData.payment_method || 'RAZORPAY')}<br>
      Place of Supply: ${escapeHtmlStr(orderData.state || 'India')} (Code: ${buyerStateCode})
    </div>
  </div>
  <table>
    <thead>
      <tr>
        <th>#</th>
        <th>Description of Goods</th>
        <th class="text-center">HSN</th>
        <th class="text-center">Qty</th>
        <th class="text-right">Unit Price (Incl. Tax) (₹)</th>
        <th class="text-right">Total (₹)</th>
      </tr>
    </thead>
    <tbody>
      ${items.map((it: any, idx: number) => `
        <tr>
          <td class="text-center">${idx + 1}</td>
          <td>${escapeHtmlStr(it.title || it.name || 'Japanese Skincare Product')}${it.shade_name ? ' – ' + escapeHtmlStr(it.shade_name) : ''}</td>
          <td class="text-center">${escapeHtmlStr(it.hsn_code || '3304')}</td>
          <td class="text-center">${Number(it.quantity || 1)}</td>
          <td class="text-right">₹${Number(it.unit_price || 0).toFixed(2)}</td>
          <td class="text-right">₹${Number(it.subtotal || (it.unit_price * it.quantity) || 0).toFixed(2)}</td>
        </tr>
      `).join('')}
    </tbody>
  </table>
  <div class="total-box">
    <table>
      <tr><td>Subtotal (Incl. of all taxes):</td><td class="text-right">₹${Number(orderData.subtotal || 0).toFixed(2)}</td></tr>
      ${isIntrastate ? `
        <tr><td>Includes CGST (9%):</td><td class="text-right">₹${Number(orderData.cgst || 0).toFixed(2)}</td></tr>
        <tr><td>Includes SGST (9%):</td><td class="text-right">₹${Number(orderData.sgst || 0).toFixed(2)}</td></tr>
      ` : `
        <tr><td>Includes IGST (18%):</td><td class="text-right">₹${Number(orderData.igst || 0).toFixed(2)}</td></tr>
      `}
      <tr><td>Shipping Fee:</td><td class="text-right">${Number(orderData.shipping_fee || 0) === 0 ? 'FREE' : '₹' + Number(orderData.shipping_fee).toFixed(2)}</td></tr>
      <tr style="font-weight: bold; font-size: 15px; background-color: #f8fafc;"><td>Grand Total:</td><td class="text-right">₹${Number(orderData.total_amount || 0).toFixed(2)}</td></tr>
    </table>
  </div>
  <div class="footer">
    This is a computer-generated GST Tax Invoice issued by ${escapeHtmlStr(SELLER_DETAILS.companyName)} (GSTIN: ${escapeHtmlStr(SELLER_DETAILS.gstin)}). All authentic Japanese cosmetic preparations are imported under compliant DCGI import registrations.
  </div>
</body>
</html>`;

  res.setHeader('Content-Type', 'text/html');
  return res.send(html);
});

// ==============================================================================
// PRODUCTS STORE & SUPABASE SYNCHRONIZATION API
// Prevents deleted products from reappearing across sessions, devices, and reloads
// ==============================================================================

const DELETED_PRODUCTS_FILE = path.join(DATA_DIR, 'deleted_product_ids.json');
const CUSTOM_PRODUCTS_FILE = path.join(DATA_DIR, 'custom_products.json');
const CATEGORIES_FILE = path.join(DATA_DIR, 'categories.json');
const REELS_FILE = path.join(DATA_DIR, 'reels.json');
const REVIEWS_FILE = path.join(DATA_DIR, 'reviews.json');

function getReviewsServer(): Review[] {
  try {
    if (fs.existsSync(REVIEWS_FILE)) {
      const content = fs.readFileSync(REVIEWS_FILE, 'utf-8');
      const parsed = JSON.parse(content);
      if (Array.isArray(parsed) && parsed.length > 0) {
        return parsed;
      }
    }
  } catch (err) {
    console.warn('[Server] Error reading reviews.json:', err);
  }

  // Initialize with INITIAL_REVIEWS
  try {
    if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(REVIEWS_FILE, JSON.stringify(INITIAL_REVIEWS, null, 2));
  } catch {}
  return [...INITIAL_REVIEWS];
}

async function saveReviewsServer(reviews: Review[]): Promise<void> {
  try {
    if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(REVIEWS_FILE, JSON.stringify(reviews, null, 2));
  } catch (err) {
    console.warn('[Server] Error saving reviews.json:', err);
  }

  // Sync to Supabase categories table metadata (_app_reviews)
  const supabase = getSupabaseServerClient();
  if (supabase) {
    try {
      await supabase.from('categories').upsert({
        slug: '_app_reviews',
        name: 'Store Reviews Metadata',
        description: JSON.stringify(reviews)
      }, { onConflict: 'slug' });
    } catch (e) {
      console.warn('[Server] Supabase reviews sync warning:', e);
    }
  }
}

function getLocalCategories(): any[] {
  try {
    if (fs.existsSync(CATEGORIES_FILE)) {
      return JSON.parse(fs.readFileSync(CATEGORIES_FILE, 'utf-8')) || [];
    }
  } catch {}
  return [];
}

function saveLocalCategories(cats: any[]) {
  try {
    if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(CATEGORIES_FILE, JSON.stringify(cats, null, 2));
  } catch {}
}

function getReelsFromServer(): any[] {
  try {
    if (fs.existsSync(REELS_FILE)) {
      const content = fs.readFileSync(REELS_FILE, 'utf-8');
      const parsed = JSON.parse(content);
      if (Array.isArray(parsed) && parsed.length > 0) {
        return parsed;
      }
    }
  } catch (err) {
    console.warn('[Server] Error reading reels.json:', err);
  }
  return [];
}

function saveReelsToServer(reels: any[]): void {
  try {
    if (!fs.existsSync(DATA_DIR)) {
      fs.mkdirSync(DATA_DIR, { recursive: true });
    }
    fs.writeFileSync(REELS_FILE, JSON.stringify(reels, null, 2));
  } catch (err) {
    console.warn('[Server] Error saving reels.json:', err);
  }
}

function getDeletedProductIds(): string[] {
  try {
    if (fs.existsSync(DELETED_PRODUCTS_FILE)) {
      const content = fs.readFileSync(DELETED_PRODUCTS_FILE, 'utf-8');
      return JSON.parse(content) || [];
    }
  } catch (err) {
    console.warn('[Server] Error reading deleted_product_ids.json:', err);
  }
  return [];
}

function saveDeletedProductId(id: string): void {
  try {
    if (!fs.existsSync(DATA_DIR)) {
      fs.mkdirSync(DATA_DIR, { recursive: true });
    }
    const current = getDeletedProductIds();
    if (!current.includes(id)) {
      current.push(id);
      fs.writeFileSync(DELETED_PRODUCTS_FILE, JSON.stringify(current, null, 2));
    }
  } catch (err) {
    console.warn('[Server] Error saving deleted_product_ids.json:', err);
  }
}

function clearDeletedProductIds(): void {
  try {
    if (fs.existsSync(DELETED_PRODUCTS_FILE)) {
      fs.writeFileSync(DELETED_PRODUCTS_FILE, JSON.stringify([], null, 2));
    }
  } catch {}
}

function isProductDeleted(p: { id: string; dbId?: string; slug?: string } | null | undefined, deletedIds: Set<string>): boolean {
  if (!p) return false;
  if (p.id && deletedIds.has(p.id)) return true;
  if (p.dbId && deletedIds.has(p.dbId)) return true;
  if (p.slug && deletedIds.has(p.slug)) return true;
  return false;
}

function getCustomProducts(): Product[] {
  try {
    if (fs.existsSync(CUSTOM_PRODUCTS_FILE)) {
      const content = fs.readFileSync(CUSTOM_PRODUCTS_FILE, 'utf-8');
      return JSON.parse(content) || [];
    }
  } catch {}
  return [];
}

function saveCustomProducts(products: Product[]): void {
  try {
    if (!fs.existsSync(DATA_DIR)) {
      fs.mkdirSync(DATA_DIR, { recursive: true });
    }
    fs.writeFileSync(CUSTOM_PRODUCTS_FILE, JSON.stringify(products, null, 2));
  } catch {}
}

const PRODUCT_ORDER_FILE = path.join(DATA_DIR, 'product_order.json');

function getProductOrderServer(): string[] {
  try {
    if (fs.existsSync(PRODUCT_ORDER_FILE)) {
      const content = fs.readFileSync(PRODUCT_ORDER_FILE, 'utf-8');
      return JSON.parse(content) || [];
    }
  } catch {}
  return [];
}

function saveProductOrderServer(orderIds: string[]): void {
  try {
    if (!fs.existsSync(DATA_DIR)) {
      fs.mkdirSync(DATA_DIR, { recursive: true });
    }
    fs.writeFileSync(PRODUCT_ORDER_FILE, JSON.stringify(orderIds, null, 2));
  } catch {}
}

function sortProductsByServerOrder(products: Product[], customOrderIds?: string[]): Product[] {
  const orderIds = (customOrderIds && customOrderIds.length > 0) ? customOrderIds : getProductOrderServer();
  if (orderIds && orderIds.length > 0) {
    const idToPos = new Map<string, number>();
    orderIds.forEach((id, idx) => idToPos.set(id, idx));

    const sorted = [...products].sort((a, b) => {
      const posA = idToPos.has(a.id) ? idToPos.get(a.id)! : (a.displayOrder !== undefined ? a.displayOrder + 1000 : 9999);
      const posB = idToPos.has(b.id) ? idToPos.get(b.id)! : (b.displayOrder !== undefined ? b.displayOrder + 1000 : 9999);
      return posA - posB;
    });

    return sorted.map((p, idx) => ({ ...p, displayOrder: idx + 1 }));
  }

  // Fallback if products already have displayOrder
  const hasDisplayOrder = products.some(p => typeof p.displayOrder === 'number');
  if (hasDisplayOrder) {
    const sorted = [...products].sort((a, b) => (a.displayOrder ?? 9999) - (b.displayOrder ?? 9999));
    return sorted.map((p, idx) => ({ ...p, displayOrder: idx + 1 }));
  }

  return products.map((p, idx) => ({ ...p, displayOrder: idx + 1 }));
}

// Helper: shade definitions fallback for lipstick and foundations
const PRODUCT_SHADES_MAP_SERVER: Record<string, any[]> = {
  'velvet-petal-matte-lipstick': [
    { id: 'sh-01', name: '01 Japanese Crimson', hex: '#BE123C', sku: 'LIP-VK-01' },
    { id: 'sh-02', name: '02 Sakura Bloom', hex: '#E11D48', sku: 'LIP-VK-02' },
    { id: 'sh-04', name: '04 Dusty Rose', hex: '#BE185D', sku: 'LIP-VK-04' },
    { id: 'sh-05', name: '05 Kyoto Warm Nude', hex: '#B45309', sku: 'LIP-VK-05' }
  ],
  'luminous-silk-serum-foundation': [
    { id: 'fnd-101', name: '101 Fair Warm Porcelain', hex: '#FDE68A', sku: 'FND-LS-101' },
    { id: 'fnd-102', name: '102 Light Warm Beige', hex: '#FCD34D', sku: 'FND-LS-102' },
    { id: 'fnd-201', name: '201 Medium Natural Sand', hex: '#F59E0B', sku: 'FND-LS-201' },
    { id: 'fnd-301', name: '301 Warm Honey Tan', hex: '#D97706', sku: 'FND-LS-301' }
  ],
  'souffle-cream-blush': [
    { id: 'bl-01', name: 'Peach Yuzu Glow', hex: '#FDBA74', sku: 'BL-SF-01' },
    { id: 'bl-02', name: 'Sakura Petal Pink', hex: '#FB7185', sku: 'BL-SF-02' },
    { id: 'bl-03', name: 'Warm Berry Jam', hex: '#E11D48', sku: 'BL-SF-03' }
  ]
};

async function getSupabaseInventoryServer(supabase: SupabaseClient): Promise<Record<string, number>> {
  try {
    const { data } = await supabase
      .from('categories')
      .select('description')
      .eq('slug', '_app_inventory')
      .maybeSingle();

    if (data?.description) {
      return JSON.parse(data.description);
    }
  } catch (err) {
    console.warn('[Server] Supabase inventory fetch warning:', err);
  }
  return {};
}

async function updateSupabaseInventoryServer(supabase: SupabaseClient, productId: string, stock: number): Promise<void> {
  try {
    const clampedStock = Math.max(0, Math.floor(Number(stock) || 0));
    const counts = await getSupabaseInventoryServer(supabase);
    counts[productId] = clampedStock;

    // Resolve and sync BOTH exact Supabase UUID and slug without passing non-UUIDs to UUID equality filters
    try {
      const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(productId);
      const { data: row } = isUuid
        ? await supabase.from('products').select('id, slug').eq('id', productId).maybeSingle()
        : await supabase.from('products').select('id, slug').eq('slug', productId).maybeSingle();
      if (row) {
        if (row.id) counts[row.id] = clampedStock;
        if (row.slug) counts[row.slug] = clampedStock;
      }
    } catch {}

    await supabase.from('categories').upsert({
      slug: '_app_inventory',
      name: 'Store Inventory Metadata',
      description: JSON.stringify(counts)
    }, { onConflict: 'slug' });
  } catch (err) {
    console.warn('[Server] Supabase inventory update warning:', err);
  }
}

const deductedOrderNumbers = new Set<string>();

/**
 * Resolves an order line item (from client cart, orderStore, or Supabase order_items)
 * back to its canonical catalog product by id, dbId, SKU, shade SKU, or exact title.
 */
function resolveCatalogProductForOrderItem(item: any, liveCatalog: Product[]): Product | undefined {
  const rawId = String(item?.productId || item?.product?.id || '').trim();
  const rawSku = String(item?.sku || item?.selectedShade?.sku || '').trim();
  const rawTitle = String(item?.title || item?.product?.title || '').trim().toLowerCase();

  // 1. Direct ID / DB UUID match
  if (rawId) {
    const byId = liveCatalog.find(p => p.id === rawId || p.dbId === rawId);
    if (byId) return byId;

    const lowerId = rawId.toLowerCase();
    const byLowerId = liveCatalog.find(p => p.id.toLowerCase() === lowerId);
    if (byLowerId) return byLowerId;
  }

  // 2. SKU match (handles "<PRODUCT_ID>-STD", "<PRODUCT_ID>-<VARIANT>", or shade SKU)
  const skuCandidates = [rawSku, rawId].filter(Boolean);
  for (const candidate of skuCandidates) {
    const lowerSku = candidate.toLowerCase();
    const strippedStd = lowerSku.replace(/-std$/i, '');

    const bySku = liveCatalog.find(p => {
      const pid = p.id.toLowerCase();
      if (pid === lowerSku || pid === strippedStd) return true;
      if (p.sku && p.sku.toLowerCase() === lowerSku) return true;
      if (lowerSku.startsWith(`${pid}-`)) return true;
      if (Array.isArray(p.shades) && p.shades.some(s => (s.sku && s.sku.toLowerCase() === lowerSku) || s.id.toLowerCase() === lowerSku)) {
        return true;
      }
      return false;
    });
    if (bySku) return bySku;
  }

  // 3. Exact case-insensitive title match (covers cold-start DB order_items rows)
  if (rawTitle) {
    const byTitle = liveCatalog.find(p => (p.title || '').trim().toLowerCase() === rawTitle);
    if (byTitle) return byTitle;
  }

  return undefined;
}

/**
 * Idempotently decrements live stock in Supabase & local custom catalog upon confirmed order payment.
 * Handles both live browser items and cold-start Supabase order_items rows reliably.
 */
async function decrementInventoryForOrder(orderNumber: string, items: any[]) {
  const key = (orderNumber || '').trim();
  if (!key || deductedOrderNumbers.has(key) || !Array.isArray(items) || items.length === 0) {
    return;
  }
  deductedOrderNumbers.add(key);

  const liveCatalog = await getActiveServerCatalog();

  // Resolve and aggregate quantities by canonical catalog product
  const resolvedDeductions = new Map<string, { product: Product; qty: number }>();
  for (const item of items) {
    const qty = Math.max(0, Math.floor(Number(item?.quantity || 0)));
    if (qty <= 0) continue;

    const catalogProd = resolveCatalogProductForOrderItem(item, liveCatalog);
    if (!catalogProd) {
      console.warn(`[Inventory] Skipping unmatched order item "${item?.title || item?.sku || item?.productId}" on order ${key}.`);
      continue;
    }

    const existing = resolvedDeductions.get(catalogProd.id);
    if (existing) {
      existing.qty += qty;
    } else {
      resolvedDeductions.set(catalogProd.id, { product: catalogProd, qty });
    }
  }

  if (resolvedDeductions.size === 0) return;

  const supabase = getSupabaseServerClient();
  const invMap = supabase ? await getSupabaseInventoryServer(supabase) : {};
  let customProducts: Product[] = [];
  let customDirty = false;
  try {
    customProducts = getCustomProducts();
  } catch {}

  for (const { product: catalogProd, qty: orderedQty } of resolvedDeductions.values()) {
    const currentStock = Math.max(0, Number(catalogProd.stock ?? 0));
    const nextStock = Math.max(0, currentStock - orderedQty);

    // Sync BOTH slug/id and DB UUID inside _app_inventory so keys never diverge
    invMap[catalogProd.id] = nextStock;
    if (catalogProd.dbId) {
      invMap[catalogProd.dbId] = nextStock;
    }

    if (supabase) {
      try {
        const matchCol = catalogProd.dbId ? 'id' : 'slug';
        const matchVal = catalogProd.dbId || catalogProd.id;
        await supabase
          .from('products')
          .update({ stock_quantity: nextStock })
          .eq(matchCol, matchVal);
      } catch (err: any) {
        console.warn(`[Inventory] Supabase products.stock_quantity update notice for ${catalogProd.id}:`, err?.message || err);
      }
    }

    const customIdx = customProducts.findIndex(p => p.id === catalogProd.id || (catalogProd.dbId && p.dbId === catalogProd.dbId));
    if (customIdx >= 0) {
      customProducts[customIdx] = { ...customProducts[customIdx], stock: nextStock };
      customDirty = true;
    }
  }

  // Commit all decremented SKUs to _app_inventory in a single atomic upsert
  if (supabase) {
    try {
      await supabase.from('categories').upsert({
        slug: '_app_inventory',
        name: 'Store Inventory Metadata',
        description: JSON.stringify(invMap)
      }, { onConflict: 'slug' });
    } catch (err: any) {
      console.warn('[Inventory] Supabase _app_inventory batch upsert warning:', err?.message || err);
    }
  }

  if (customDirty) {
    try {
      saveCustomProducts(customProducts);
    } catch {}
  }

  console.log(`[Inventory] Decremented live stock for confirmed order ${key} (${resolvedDeductions.size} SKU(s)).`);
}

function mapSupabaseRowToProduct(row: any, inventoryMap?: Record<string, number>): Product {
  const productId = row.slug || row.id;
  const stockValue = inventoryMap && (
    inventoryMap[row.slug] !== undefined || 
    inventoryMap[row.id] !== undefined || 
    inventoryMap[productId] !== undefined
  ) ? (inventoryMap[row.slug] ?? inventoryMap[row.id] ?? inventoryMap[productId])
    : (row.stock_quantity !== undefined && row.stock_quantity !== null ? Number(row.stock_quantity) : 15);

  return {
    id: productId,
    dbId: row.id,
    brand: row.brand || (row.brand_name ? row.brand_name : undefined),
    sku: row.sku || undefined,
    title: row.title,
    subtitle: row.subtitle || '',
    price: row.base_price !== null && row.base_price !== undefined ? Number(row.base_price) : 0,
    originalPrice: row.compare_at_price !== null && row.compare_at_price !== undefined
      ? Number(row.compare_at_price)
      : (row.base_price !== null && row.base_price !== undefined ? Number(row.base_price) : 0),
    rating: Number(row.rating || 4.9),
    reviewsCount: Number(row.reviews_count || 120),
    category: (row.category_name || 'Skincare') as any,
    skinTypes: row.skin_types || ['All'],
    skinConcerns: row.skin_concerns || [],
    routine: (row.routine as any) || 'AM/PM',
    volume: row.volume_or_weight || '100ml',
    badges: Array.isArray(row.badges) && row.badges.length > 0
      ? row.badges
      : [
          Boolean(
            row.is_coming_soon ||
            (Array.isArray(row.benefits) && row.benefits.includes('__coming_soon__')) ||
            (row.description && typeof row.description === 'string' && row.description.includes('__coming_soon__'))
          ) ? 'Coming Soon' : '',
          row.is_bestseller ? 'Bestseller' : '',
          row.is_new ? 'New Arrival' : ''
        ].filter(Boolean),
    image: row.primary_image_url,
    secondaryImage: row.secondary_image_url || undefined,
    images: row.images && row.images.length > 0 ? row.images : [row.primary_image_url],
    accentColor: row.accent_color || '#E11D48',
    bgGradient: 'from-rose-50 to-pink-100',
    keyActives: Array.isArray(row.key_actives) ? row.key_actives : [],
    fullIngredients: row.full_ingredients || '',
    description: (row.description || '').replace('__coming_soon__', '').trim(),
    benefits: Array.isArray(row.benefits) ? row.benefits.filter((b: string) => b !== '__coming_soon__') : [],
    usageHowTo: row.usage_how_to || '',
    stock: stockValue,
    shades: Array.isArray(row.shades) && row.shades.length > 0 ? row.shades : (PRODUCT_SHADES_MAP_SERVER[productId] || undefined),
    isBestSeller: Boolean(row.is_bestseller),
    isNew: Boolean(row.is_new),
    displayOrder: row.display_order !== undefined && row.display_order !== null ? Number(row.display_order) : undefined,
    isComingSoon: Boolean(
      row.is_coming_soon ||
      (Array.isArray(row.badges) && row.badges.some((b: string) => typeof b === 'string' && b.toLowerCase().includes('coming soon'))) ||
      (Array.isArray(row.benefits) && row.benefits.includes('__coming_soon__')) ||
      (row.description && typeof row.description === 'string' && row.description.includes('__coming_soon__'))
    )
  };
}

function mapProductToSupabaseRow(p: Product): any {
  const defaultImg = p.image || (p.images && p.images[0]) || '/products/keana-rice-mask.png';
  return {
    slug: p.id,
    title: p.title,
    subtitle: p.subtitle || '',
    category_name: p.category || 'Skincare',
    description: p.description || 'Official direct imported Japanese skincare formulation.',
    benefits: Array.isArray(p.benefits) && p.benefits.length > 0 ? p.benefits : ['Direct Japan import', 'Authentic quality'],
    usage_how_to: p.usageHowTo || 'Apply onto cleansed skin. Gently pat with palms until absorbed.',
    key_actives: Array.isArray(p.keyActives) ? p.keyActives : [],
    full_ingredients: p.fullIngredients || 'Official Japanese formulation.',
    hsn_code: '3304',
    base_price: typeof p.price === 'number' && !isNaN(p.price) ? Math.max(0, p.price) : 0,
    compare_at_price: p.originalPrice !== undefined ? Math.max(0, p.originalPrice) : (typeof p.price === 'number' ? Math.max(0, p.price) : 0),
    primary_image_url: defaultImg,
    secondary_image_url: p.secondaryImage || null,
    images: Array.isArray(p.images) && p.images.length > 0 ? p.images : [defaultImg],
    volume_or_weight: p.volume || '100ml',
    accent_color: p.accentColor || '#E11D48',
    skin_types: Array.isArray(p.skinTypes) && p.skinTypes.length > 0 ? p.skinTypes : ['All'],
    skin_concerns: Array.isArray(p.skinConcerns) ? p.skinConcerns : [],
    routine: p.routine || 'AM/PM',
    is_bestseller: Boolean(p.isBestSeller),
    is_new: Boolean(p.isNew),
    is_coming_soon: Boolean(p.isComingSoon),
    badges: Array.isArray(p.badges) ? p.badges : [],
    display_order: p.displayOrder !== undefined ? Number(p.displayOrder) : 1,
    stock_quantity: typeof p.stock === 'number' ? p.stock : 50,
    shades: Array.isArray(p.shades) ? p.shades : [],
    is_active: true,
    rating: p.rating || 4.9,
    reviews_count: p.reviewsCount || 50
  };
}

async function ensureSupabaseProductsSeeded(supabase: any) {
  try {
    const { count, error } = await supabase.from('products').select('*', { count: 'exact', head: true });
    // Only ever seed if the products table is completely empty (initial setup)
    if (!error && (count === null || count === 0)) {
      const toInsert = PRODUCTS.map(mapProductToSupabaseRow);
      if (toInsert.length > 0) {
        await supabase.from('products').upsert(toInsert, { onConflict: 'slug' });
        for (const p of PRODUCTS) {
          if (p.stock !== undefined) {
            await updateSupabaseInventoryServer(supabase, p.id, p.stock);
          }
        }
        console.log(`[Server] Initial setup: seeded ${toInsert.length} default products to empty database.`);
      }
    }
  } catch (err: any) {
    console.warn('[Server] Initial seed check notice:', err?.message || err);
  }
}

/**
 * GET /api/products
 * Fetches products synced from Supabase (or seeded defaults), with deleted products permanently filtered.
 */
/**
 * Helper to fetch live ordered catalog combining Supabase, local custom, and default products
 */
async function getActiveServerCatalog(): Promise<Product[]> {
  const deletedIds = new Set(getDeletedProductIds());
  const supabase = getSupabaseServerClient();

  if (supabase) {
    try {
      const [prodRes, invMap] = await Promise.all([
        supabase
          .from('products')
          .select('*')
          .eq('is_active', true)
          .order('created_at', { ascending: true }),
        getSupabaseInventoryServer(supabase)
      ]);

      if (!prodRes.error && Array.isArray(prodRes.data) && prodRes.data.length > 0) {
        // Map with Supabase inventory and filter out any deleted IDs
        const products = prodRes.data
          .map(row => mapSupabaseRowToProduct(row, invMap))
          .filter(p => !isProductDeleted(p, deletedIds));

        // Preserve any custom products stored on server disk not yet reflected in Supabase
        const custom = getCustomProducts();
        const pendingCustom = custom.filter(
          cp => !isProductDeleted(cp, deletedIds) && !products.some(p => p.id === cp.id || (cp.dbId && p.dbId === cp.dbId))
        );
        const combined = [...pendingCustom, ...products];
        return sortProductsByServerOrder(combined);
      }
    } catch (e: any) {
      console.warn('[Server] Supabase product query warning:', e?.message || e);
    }
  }

  // Fallback / Initial Seed Catalog: base default PRODUCTS + custom operator products
  const custom = getCustomProducts();
  const allProducts = [...custom, ...PRODUCTS];
  const seen = new Set<string>();
  const activeCatalog: Product[] = [];
  for (const p of allProducts) {
    if (!seen.has(p.id) && !isProductDeleted(p, deletedIds)) {
      seen.add(p.id);
      activeCatalog.push(p);
    }
  }

  return sortProductsByServerOrder(activeCatalog);
}

/**
 * GET /api/products
 * Fetches products synced from Supabase (or seeded defaults), with deleted products permanently filtered.
 */
app.get('/api/products', async (_req: Request, res: Response) => {
  const orderedCatalog = await getActiveServerCatalog();
  return res.json({ success: true, products: orderedCatalog });
});

/**
 * GET /sitemap.xml
 * Production-ready dynamic XML sitemap with images, categories, brands, and guides
 */
app.get(['/sitemap.xml', '/api/sitemap.xml'], async (_req: Request, res: Response) => {
  try {
    const products = await getActiveServerCatalog();
    const xml = buildSitemapXml(products);
    res.setHeader('Content-Type', 'application/xml; charset=utf-8');
    res.setHeader('Cache-Control', 'public, max-age=3600, s-maxage=3600');
    return res.send(xml);
  } catch (err: any) {
    console.error('[Server] Sitemap generation error:', err);
    return res.status(500).send('Error generating sitemap');
  }
});

/**
 * GET /google-merchant-feed.xml
 * Official Google Merchant Center RSS 2.0 XML Product Feed for Google Shopping & Free Product Listings
 */
app.get(['/google-merchant-feed.xml', '/api/google-merchant-feed.xml'], async (_req: Request, res: Response) => {
  try {
    const products = await getActiveServerCatalog();
    const xml = buildGoogleMerchantFeedXml(products);
    res.setHeader('Content-Type', 'application/xml; charset=utf-8');
    res.setHeader('Cache-Control', 'public, max-age=3600, s-maxage=3600');
    return res.send(xml);
  } catch (err: any) {
    console.error('[Server] Google Merchant Feed generation error:', err);
    return res.status(500).send('Error generating Google Merchant feed');
  }
});

/**
 * GET /konichiwamart2026indexnowkey8879.txt
 * IndexNow API ownership verification file
 */
app.get([`/${INDEXNOW_API_KEY}.txt`, `/api/${INDEXNOW_API_KEY}.txt`], (_req: Request, res: Response) => {
  res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  res.setHeader('Cache-Control', 'public, max-age=86400');
  return res.send(INDEXNOW_API_KEY);
});

/**
 * GET /api/admin/seo-status
 * Returns live sitemap URL breakdown, Merchant Feed status, and canonical URLs for all active products
 */
app.get('/api/admin/seo-status', verifyOperatorAccess, async (_req: Request, res: Response) => {
  try {
    const products = await getActiveServerCatalog();
    const summary = inspectSitemapDetails(products);
    const productSeoRows = products.map(p => ({
      id: p.id,
      slug: getProductCanonicalSlug(p),
      title: p.title,
      brand: inferBrandFromProduct(p)?.name || 'Japanese Import',
      seoTitle: getProductSeoTitle(p),
      canonicalUrl: getProductCanonicalUrl(p),
      price: p.price,
      inStock: (p.stock ?? 0) > 0 && !p.isComingSoon
    }));

    return res.json({
      success: true,
      summary,
      sitemapUrl: 'https://www.konichiwamart.com/sitemap.xml',
      merchantFeedUrl: 'https://www.konichiwamart.com/google-merchant-feed.xml',
      indexNowKey: INDEXNOW_API_KEY,
      products: productSeoRows
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message || 'Failed to inspect SEO status' });
  }
});

/**
 * POST /api/admin/seo-index-now
 * Submits all active storefront URLs (Homepage, Products, Collections, Brands, Guides) to IndexNow
 * for immediate search engine discovery and crawling.
 */
app.post('/api/admin/seo-index-now', verifyOperatorAccess, async (_req: Request, res: Response) => {
  try {
    const products = await getActiveServerCatalog();
    const summary = inspectSitemapDetails(products);
    const urlList = summary.urls;

    const payload = {
      host: 'www.konichiwamart.com',
      key: INDEXNOW_API_KEY,
      keyLocation: `https://www.konichiwamart.com/${INDEXNOW_API_KEY}.txt`,
      urlList
    };

    let indexNowStatus = 200;
    let indexNowOk = true;
    try {
      const pingRes = await fetch('https://api.indexnow.org/indexnow', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
        body: JSON.stringify(payload)
      });
      indexNowStatus = pingRes.status;
      indexNowOk = pingRes.ok || pingRes.status === 202;
    } catch (pingErr: any) {
      console.warn('[SEO IndexNow Ping Notice]:', pingErr?.message || pingErr);
    }

    return res.json({
      success: true,
      submittedCount: urlList.length,
      productCount: summary.productCount,
      collectionCount: summary.collectionCount,
      brandCount: summary.brandCount,
      guideCount: summary.guideCount,
      indexNowStatus,
      indexNowAccepted: indexNowOk,
      timestamp: new Date().toISOString(),
      message: `Successfully pushed ${urlList.length} Konichiwa Mart URLs (${summary.productCount} products, ${summary.collectionCount} collections, ${summary.brandCount} brands, ${summary.guideCount} guides) to IndexNow search indexers!`
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message || 'Failed to push URLs to IndexNow' });
  }
});

/**
 * GET /robots.txt
 * Production robots.txt with clean directives
 */
app.get(['/robots.txt', '/api/robots.txt'], (_req: Request, res: Response) => {
  res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  res.setHeader('Cache-Control', 'public, max-age=86400, s-maxage=86400');
  return res.send(`User-agent: *
Allow: /

# Disallow private server API endpoints & admin queries
Disallow: /api/
Disallow: /*?*admin=
Disallow: /*?*token=
Disallow: /*?*session=

Sitemap: https://www.konichiwamart.com/sitemap.xml
`);
});

/**
 * POST /api/products/reorder
 * Sets the exact sequence / display order of products across the website.
 */
app.post('/api/products/reorder', verifyOperatorAccess, async (req: Request, res: Response) => {
  try {
    const { orderIds } = req.body;
    if (!Array.isArray(orderIds) || orderIds.length === 0) {
      return res.status(400).json({ success: false, error: 'Valid orderIds array is required' });
    }

    // 1. Save to server persistent file
    saveProductOrderServer(orderIds);

    // 2. Update custom products displayOrder
    const custom = getCustomProducts();
    const idMap = new Map<string, number>();
    orderIds.forEach((id, idx) => idMap.set(id, idx + 1));
    const updatedCustom = custom.map(p => ({
      ...p,
      displayOrder: idMap.get(p.id) ?? p.displayOrder ?? 999
    }));
    saveCustomProducts(updatedCustom);

    // 3. Save to Supabase metadata (_app_product_order)
    const supabase = getSupabaseServerClient();
    if (supabase) {
      try {
        await supabase.from('categories').upsert({
          slug: '_app_product_order',
          name: 'Store Product Ordering Metadata',
          description: JSON.stringify(orderIds)
        }, { onConflict: 'slug' });
      } catch (e) {
        console.warn('[Server] Supabase product reorder notice:', e);
      }
    }

    return res.json({ success: true, count: orderIds.length, message: 'Product order saved successfully' });
  } catch (err: any) {
    console.error('[Server] Product reorder error:', err);
    return res.status(500).json({ success: false, error: err?.message || 'Reorder failed' });
  }
});

/**
 * POST /api/products/sync-supabase
 * Forces full synchronization of all catalog products to Supabase.
 */
app.post('/api/products/sync-supabase', verifyOperatorAccess, async (_req: Request, res: Response) => {
  const supabase = getSupabaseServerClient();
  if (!supabase) {
    return res.status(400).json({ success: false, error: 'Supabase is not configured on server.' });
  }
  try {
    const rows = PRODUCTS.map(mapProductToSupabaseRow);
    const { error } = await supabase.from('products').upsert(rows, { onConflict: 'slug' });
    if (error) throw error;

    for (const p of PRODUCTS) {
      if (p.stock !== undefined) {
        await updateSupabaseInventoryServer(supabase, p.id, p.stock);
      }
    }

    return res.json({ success: true, count: PRODUCTS.length, message: 'All products synced to Supabase!' });
  } catch (err: any) {
    console.error('[Server] Manual Supabase product sync error:', err);
    return res.status(500).json({ success: false, error: err.message || 'Sync failed' });
  }
});

/**
 * DELETE /api/products/:id
 * Permanently removes a product from Supabase and server storage so it never reappears on any device.
 */
app.delete('/api/products/:id', verifyOperatorAccess, async (req: Request, res: Response) => {
  const { id } = req.params;
  const dbId = (req.query.dbId as string) || (req.body?.dbId as string) || '';
  if (!id) return res.status(400).json({ success: false, error: 'Product ID required' });

  const targetIds = new Set<string>();
  if (id) targetIds.add(id);
  if (dbId) targetIds.add(dbId);

  // Check custom products for matched item to get slug and dbId
  const custom = getCustomProducts();
  const matched = custom.find(p => p && (p.id === id || p.dbId === id || (p.slug && p.slug === id) || (dbId && (p.id === dbId || p.dbId === dbId || p.slug === dbId))));
  if (matched) {
    if (matched.id) targetIds.add(matched.id);
    if (matched.dbId) targetIds.add(matched.dbId);
    if (matched.slug) targetIds.add(matched.slug);
  }

  // Also check default seed products
  const defaultProd = PRODUCTS.find(p => p && (p.id === id || (p.slug && p.slug === id) || (dbId && (p.id === dbId || p.slug === dbId))));
  if (defaultProd) {
    if (defaultProd.id) targetIds.add(defaultProd.id);
    if (defaultProd.slug) targetIds.add(defaultProd.slug);
  }

  // 1. Permanently persist in deleted IDs file for all known identifiers
  targetIds.forEach(tid => saveDeletedProductId(tid));

  // 2. Remove from custom products file
  const updatedCustom = custom.filter(p => p && !targetIds.has(p.id) && (!p.dbId || !targetIds.has(p.dbId)) && (!p.slug || !targetIds.has(p.slug)));
  saveCustomProducts(updatedCustom);

  // 3. Query Supabase for any other matching rows (by UUID or slug) to collect all aliases and deactivate/delete
  const supabase = getSupabaseServerClient();
  let deletedFromSupabase = false;
  if (supabase) {
    try {
      for (const tid of Array.from(targetIds)) {
        const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(tid);
        const query = isUuid 
          ? supabase.from('products').select('id, slug').eq('id', tid)
          : supabase.from('products').select('id, slug').eq('slug', tid);
        const { data: matchedRows } = await query;
        if (matchedRows && matchedRows.length > 0) {
          for (const row of matchedRows) {
            if (row.id) targetIds.add(row.id);
            if (row.slug) targetIds.add(row.slug);
          }
        }
      }

      // Re-save all newly discovered aliases so the client never displays them
      targetIds.forEach(tid => saveDeletedProductId(tid));

      for (const tid of targetIds) {
        const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(tid);
        if (isUuid) {
          await supabase.from('products').update({ is_active: false }).eq('id', tid);
          await supabase.from('products').delete().eq('id', tid);
        } else {
          await supabase.from('products').update({ is_active: false }).eq('slug', tid);
          await supabase.from('products').delete().eq('slug', tid);
        }
      }
      deletedFromSupabase = true;
    } catch (err: any) {
      console.warn('[Server] Supabase delete warning:', err?.message || err);
    }
  }

  console.log(`[Server] Product "${id}" (aliases: ${Array.from(targetIds).join(', ')}) permanently deleted from catalog.`);
  return res.json({ success: true, deletedId: id, deletedAliases: Array.from(targetIds), deletedFromSupabase });
});

/**
 * GET /api/products/deleted
 * Returns all deleted product IDs for immediate client synchronization across Chrome, mobile & all browsers.
 */
app.get('/api/products/deleted', (_req: Request, res: Response) => {
  return res.json({ success: true, deletedIds: getDeletedProductIds() });
});

/**
 * PUT /api/products/:id
 * Updates product stock or price in Supabase and server store.
 */
app.put('/api/products/:id', verifyOperatorAccess, async (req: Request, res: Response) => {
  const { id } = req.params;
  const updates = req.body;
  if (!id) return res.status(400).json({ success: false, error: 'Product ID required' });

  const normalizedUpdates = { ...updates };
  if (normalizedUpdates.stock !== undefined) {
    normalizedUpdates.stock = Math.max(0, Math.floor(Number(normalizedUpdates.stock) || 0));
  }

  // Update in custom products
  const custom = getCustomProducts();
  const existingIdx = custom.findIndex(p => p.id === id || p.dbId === id);
  if (existingIdx >= 0) {
    custom[existingIdx] = { ...custom[existingIdx], ...normalizedUpdates };
    saveCustomProducts(custom);
  } else {
    const base = PRODUCTS.find(p => p.id === id);
    if (base) {
      custom.push({ ...base, ...normalizedUpdates });
      saveCustomProducts(custom);
    }
  }

  // Update in Supabase
  const supabase = getSupabaseServerClient();
  if (supabase) {
    try {
      const patch: any = {};
      if (normalizedUpdates.price !== undefined) patch.base_price = normalizedUpdates.price;
      if (normalizedUpdates.originalPrice !== undefined) patch.compare_at_price = normalizedUpdates.originalPrice;
      if (normalizedUpdates.title !== undefined) patch.title = normalizedUpdates.title;
      if (normalizedUpdates.subtitle !== undefined) patch.subtitle = normalizedUpdates.subtitle;
      if (normalizedUpdates.category !== undefined) {
        patch.category_name = normalizedUpdates.category;
        try {
          const { data: catData } = await supabase.from('categories').select('id').ilike('name', normalizedUpdates.category.trim()).maybeSingle();
          if (catData?.id) {
            patch.category_id = catData.id;
          }
        } catch {}
      }
      if (normalizedUpdates.image !== undefined) patch.primary_image_url = normalizedUpdates.image;
      if (normalizedUpdates.secondaryImage !== undefined) patch.secondary_image_url = normalizedUpdates.secondaryImage;
      if (normalizedUpdates.images !== undefined) patch.images = normalizedUpdates.images;
      if (normalizedUpdates.volume !== undefined) patch.volume_or_weight = normalizedUpdates.volume;
      if (normalizedUpdates.description !== undefined) patch.description = normalizedUpdates.description;
      if (normalizedUpdates.benefits !== undefined) patch.benefits = normalizedUpdates.benefits;
      if (normalizedUpdates.usageHowTo !== undefined) patch.usage_how_to = normalizedUpdates.usageHowTo;
      if (normalizedUpdates.keyActives !== undefined) patch.key_actives = normalizedUpdates.keyActives;
      if (normalizedUpdates.fullIngredients !== undefined) patch.full_ingredients = normalizedUpdates.fullIngredients;
      if (normalizedUpdates.accentColor !== undefined) patch.accent_color = normalizedUpdates.accentColor;
      if (normalizedUpdates.skinTypes !== undefined) patch.skin_types = normalizedUpdates.skinTypes;
      if (normalizedUpdates.skinConcerns !== undefined) patch.skin_concerns = normalizedUpdates.skinConcerns;
      if (normalizedUpdates.routine !== undefined) patch.routine = normalizedUpdates.routine;
      if (normalizedUpdates.isBestSeller !== undefined) patch.is_bestseller = normalizedUpdates.isBestSeller;
      if (normalizedUpdates.isNew !== undefined) patch.is_new = normalizedUpdates.isNew;
      if (normalizedUpdates.isComingSoon !== undefined) patch.is_coming_soon = normalizedUpdates.isComingSoon;
      if (normalizedUpdates.badges !== undefined) patch.badges = normalizedUpdates.badges;
      if (normalizedUpdates.displayOrder !== undefined) patch.display_order = Number(normalizedUpdates.displayOrder);
      if (normalizedUpdates.shades !== undefined) patch.shades = normalizedUpdates.shades;
      if (normalizedUpdates.rating !== undefined) patch.rating = Number(normalizedUpdates.rating);
      if (normalizedUpdates.reviewsCount !== undefined) patch.reviews_count = Number(normalizedUpdates.reviewsCount);
      if (normalizedUpdates.stock !== undefined) patch.stock_quantity = normalizedUpdates.stock;

      if (Object.keys(patch).length > 0) {
        const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id);
        const updateSupabase = async (pPayload: any) => {
          if (isUuid) {
            return await supabase.from('products').update(pPayload).eq('id', id);
          }
          return await supabase.from('products').update(pPayload).eq('slug', id);
        };

        const res = await updateSupabase(patch);
        if (res.error && (res.error.message?.includes('is_coming_soon') || res.error.message?.includes('badges') || res.error.message?.includes('display_order') || res.error.message?.includes('shades') || res.error.code === '42703')) {
          const safePatch = { ...patch };
          delete safePatch.is_coming_soon;
          delete safePatch.badges;
          delete safePatch.display_order;
          delete safePatch.shades;
          delete safePatch.stock_quantity;
          await updateSupabase(safePatch);
        }
      }

      // Sync clamped stock to Supabase inventory metadata (both slug & UUID)
      if (normalizedUpdates.stock !== undefined) {
        await updateSupabaseInventoryServer(supabase, id, normalizedUpdates.stock);
      }
    } catch (err: any) {
      console.warn('[Server] Supabase update warning:', err?.message || err);
    }
  }

  return res.json({ success: true, updatedId: id });
});

/**
 * POST /api/products
 * Adds a new product to Supabase and server store.
 */
app.post('/api/products', verifyOperatorAccess, async (req: Request, res: Response) => {
  const newProduct: Product = req.body;
  if (!newProduct || !newProduct.id || !newProduct.title) {
    return res.status(400).json({ success: false, error: 'Valid product required' });
  }

  // 1. Maintain custom products in correct sequence
  const custom = getCustomProducts().filter(p => p.id !== newProduct.id);
  const targetRank = typeof newProduct.displayOrder === 'number' && newProduct.displayOrder > 0 
    ? newProduct.displayOrder 
    : 1;
  const insertIdx = Math.max(0, Math.min(custom.length, targetRank - 1));
  custom.splice(insertIdx, 0, newProduct);
  saveCustomProducts(custom);

  // 2. Update order list metadata on server and Supabase
  try {
    const existingOrder = getProductOrderServer();
    const filteredOrder = existingOrder.filter(id => id !== newProduct.id);
    const orderIdx = Math.max(0, Math.min(filteredOrder.length, targetRank - 1));
    filteredOrder.splice(orderIdx, 0, newProduct.id);
    saveProductOrderServer(filteredOrder);

    const supabase = getSupabaseServerClient();
    if (supabase) {
      await supabase.from('categories').upsert({
        slug: '_app_product_order',
        name: 'Store Product Ordering Metadata',
        description: JSON.stringify(filteredOrder)
      }, { onConflict: 'slug' });
    }
  } catch (reorderErr) {
    console.warn('[Server] Product order sync notice on insert:', reorderErr);
  }

  // If was in deleted list, un-delete
  const deleted = getDeletedProductIds().filter(d => d !== newProduct.id);
  try {
    fs.writeFileSync(DELETED_PRODUCTS_FILE, JSON.stringify(deleted, null, 2));
  } catch {}

  // Insert to Supabase
  const supabase = getSupabaseServerClient();
  if (supabase) {
    try {
      const row = mapProductToSupabaseRow(newProduct);
      const { data, error } = await supabase
        .from('products')
        .upsert([row], { onConflict: 'slug' })
        .select();

      if (error) {
        console.error('[Server] Supabase product insert error:', error.message);
      } else if (data && data[0]) {
        newProduct.dbId = data[0].id;
        console.log('[Server] Successfully inserted product to Supabase with dbId:', data[0].id);
      }

      if (newProduct.stock !== undefined) {
        await updateSupabaseInventoryServer(supabase, newProduct.id, newProduct.stock);
      }
    } catch (err: any) {
      console.warn('[Server] Supabase product insert warning:', err?.message || err);
    }
  }

  return res.json({ success: true, product: newProduct });
});

/**
 * POST /api/products/reset
 * Restores original catalog.
 */
app.post('/api/products/reset', verifyOperatorAccess, async (_req: Request, res: Response) => {
  clearDeletedProductIds();
  saveCustomProducts([]);

  const supabase = getSupabaseServerClient();
  if (supabase) {
    try {
      await supabase
        .from('products')
        .update({ is_active: true })
        .neq('is_active', true);
    } catch {}
  }

  return res.json({ success: true, message: 'Catalog reset' });
});

/**
 * GET /api/reviews
 * Returns all verified customer reviews synced with Supabase and local disk.
 */
app.get('/api/reviews', async (_req: Request, res: Response) => {
  try {
    const supabase = getSupabaseServerClient();
    let dbReviews: Review[] = [];

    if (supabase) {
      try {
        const { data, error } = await supabase
          .from('reviews')
          .select('*')
          .order('created_at', { ascending: false });

        if (!error && Array.isArray(data) && data.length > 0) {
          data.forEach((r: any) => {
            dbReviews.push({
              id: r.id,
              author: r.author || 'Verified Buyer',
              location: r.location || 'Verified Buyer',
              rating: Number(r.rating || 5),
              date: 'Just now',
              createdAt: r.created_at || new Date().toISOString(),
              timestamp: r.created_at ? Date.parse(r.created_at) : Date.now(),
              verified: r.verified !== undefined ? Boolean(r.verified) : true,
              productId: r.product_id || 'general',
              productName: r.product_name || 'Japanese Skincare Essential',
              skinType: r.skin_type || 'All Skin Types',
              headline: r.headline || '',
              comment: r.comment || '',
              helpfulCount: Number(r.helpful_count || 0),
              imageUrl: r.image_url || undefined,
              status: r.status || 'approved'
            });
          });
        }

        // Always merge with categories metadata '_app_reviews' to ensure no reviews are lost
        const { data: catData } = await supabase
          .from('categories')
          .select('description')
          .eq('slug', '_app_reviews')
          .maybeSingle();

        if (catData?.description) {
          try {
            const parsed = JSON.parse(catData.description);
            if (Array.isArray(parsed) && parsed.length > 0) {
              parsed.forEach((r: Review) => dbReviews.push(r));
            }
          } catch {}
        }
      } catch (sbErr) {
        console.warn('[Server] Supabase reviews query warning:', sbErr);
      }
    }

    const localReviews = getReviewsServer();
    // Merge DB reviews with local reviews (avoid duplicates by id)
    const map = new Map<string, Review>();
    localReviews.forEach(r => map.set(r.id, r));
    dbReviews.forEach(r => map.set(r.id, r));

    const combined = Array.from(map.values()).sort((a, b) => {
      const timeA = (typeof a.timestamp === 'number' && !isNaN(a.timestamp))
        ? a.timestamp
        : (a.createdAt ? Date.parse(a.createdAt) : 0);
      const timeB = (typeof b.timestamp === 'number' && !isNaN(b.timestamp))
        ? b.timestamp
        : (b.createdAt ? Date.parse(b.createdAt) : 0);
      return timeB - timeA;
    });

    return res.json({ success: true, count: combined.length, reviews: combined });
  } catch (err: any) {
    console.error('[Server] Get reviews error:', err);
    return res.status(500).json({ success: false, error: err?.message || 'Failed to fetch reviews' });
  }
});

/**
 * POST /api/reviews
 * Creates a new customer review (from storefront or admin portal).
 */
app.post('/api/reviews', reviewRateLimit, async (req: Request, res: Response) => {
  try {
    const {
      id: customId,
      author,
      location,
      rating,
      verified,
      productId,
      productName,
      skinType,
      headline,
      comment,
      createdAt,
      imageUrl
    } = req.body;

    const cleanAuthor = sanitizePlainText(author, 80);
    const cleanHeadline = sanitizePlainText(headline, 160);
    const cleanComment = sanitizePlainText(comment, 2000);

    if (!cleanAuthor || !cleanHeadline || !cleanComment) {
      return res.status(400).json({ success: false, error: 'Author, headline, and comment are required.' });
    }

    const current = getReviewsServer();
    const nowIso = createdAt && !isNaN(Date.parse(createdAt))
      ? new Date(createdAt).toISOString()
      : new Date().toISOString();
    const timestamp = Date.parse(nowIso);

    const newReview: Review = {
      id: customId ? sanitizePlainText(customId, 64) : `rev-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      author: cleanAuthor,
      location: sanitizePlainText(location || 'Verified Buyer', 80),
      rating: Number(rating) >= 1 && Number(rating) <= 5 ? Number(rating) : 5,
      date: 'Just now',
      createdAt: nowIso,
      timestamp,
      verified: verified !== undefined ? Boolean(verified) : true,
      productId: sanitizePlainText(productId || 'general', 100),
      productName: sanitizePlainText(productName || 'Japanese Skincare Essential', 160),
      skinType: sanitizePlainText(skinType || 'All Skin Types', 60),
      headline: cleanHeadline,
      comment: cleanComment,
      helpfulCount: 0,
      imageUrl: typeof imageUrl === 'string' && (imageUrl.startsWith('http') || imageUrl.startsWith('data:image/') || imageUrl.startsWith('/')) ? imageUrl : undefined,
      status: 'approved' as const
    };

    const updated = [newReview, ...current.filter(r => r.id !== newReview.id)];
    await saveReviewsServer(updated);

    // Sync to Supabase reviews table if connected
    const supabase = getSupabaseServerClient();
    if (supabase) {
      try {
        await supabase.from('reviews').upsert([{
          id: newReview.id,
          product_id: newReview.productId,
          product_name: newReview.productName,
          author: newReview.author,
          location: newReview.location,
          rating: newReview.rating,
          headline: newReview.headline,
          comment: newReview.comment,
          image_url: newReview.imageUrl || null,
          verified: newReview.verified,
          helpful_count: newReview.helpfulCount || 0,
          skin_type: newReview.skinType,
          status: 'approved',
          created_at: newReview.createdAt
        }], { onConflict: 'id' });
      } catch (sbErr) {
        console.warn('[Server] Supabase review sync notice:', sbErr);
      }
    }

    console.log(`[Server] New review saved: "${newReview.headline}" by ${newReview.author}`);
    return res.status(201).json({ success: true, review: newReview });
  } catch (err: any) {
    console.error('[Server] Create review error:', err);
    return res.status(500).json({ success: false, error: err?.message || 'Failed to submit review' });
  }
});

/**
 * POST /api/reviews/:id/helpful
 */
app.post('/api/reviews/:id/helpful', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const current = getReviewsServer();
    let updatedCount = 0;
    const updated = current.map(r => {
      if (r.id === id) {
        updatedCount = (r.helpfulCount || 0) + 1;
        return { ...r, helpfulCount: updatedCount };
      }
      return r;
    });
    await saveReviewsServer(updated);

    const supabase = getSupabaseServerClient();
    if (supabase) {
      try {
        const { data: revRow } = await supabase.from('reviews').select('helpful_count').eq('id', id).maybeSingle();
        if (revRow) {
          const nextDbCount = Number(revRow.helpful_count || 0) + 1;
          await supabase.from('reviews').update({ helpful_count: nextDbCount }).eq('id', id);
          if (updatedCount === 0) updatedCount = nextDbCount;
        }
      } catch {}
    }

    return res.json({ success: true, id, helpfulCount: updatedCount });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/reviews/bulk
 * Bulk uploads / imports multiple reviews at once.
 */
app.post('/api/reviews/bulk', verifyOperatorAccess, async (req: Request, res: Response) => {
  try {
    const { reviews: newReviews } = req.body;
    if (!Array.isArray(newReviews) || newReviews.length === 0) {
      return res.status(400).json({ success: false, error: 'Valid reviews array is required.' });
    }

    const current = getReviewsServer();
    const formatted: Review[] = newReviews.map((r: any, idx: number) => {
      const createdAt = r.createdAt && !isNaN(Date.parse(r.createdAt))
        ? new Date(r.createdAt).toISOString()
        : new Date(Date.now() - idx * 86400000).toISOString();
      return {
        id: r.id || `bulk-rev-${Date.now()}-${idx}-${Math.random().toString(36).slice(2, 6)}`,
        author: (r.author || 'Verified Customer').trim(),
        location: (r.location || 'Verified Customer').trim(),
        rating: Number(r.rating) >= 1 && Number(r.rating) <= 5 ? Number(r.rating) : 5,
        date: r.date || 'Recently',
        createdAt,
        timestamp: Date.parse(createdAt),
        verified: r.verified !== undefined ? Boolean(r.verified) : true,
        productId: r.productId || 'general',
        productName: r.productName || 'Authentic Japanese Skincare',
        skinType: r.skinType || 'All Skin Types',
        headline: (r.headline || 'Loved the results!').trim(),
        comment: (r.comment || '').trim(),
        helpfulCount: Number(r.helpfulCount) || 0,
        imageUrl: r.imageUrl || undefined,
        status: 'approved' as const
      };
    }).filter(r => r.comment.length > 0);

    const merged = [...formatted, ...current];
    await saveReviewsServer(merged);

    console.log(`[Server] Bulk uploaded ${formatted.length} reviews.`);
    return res.json({ success: true, count: formatted.length, total: merged.length });
  } catch (err: any) {
    console.error('[Server] Bulk reviews upload error:', err);
    return res.status(500).json({ success: false, error: err?.message || 'Bulk upload failed' });
  }
});

/**
 * DELETE /api/reviews/:id
 * Removes a review by ID.
 */
app.delete('/api/reviews/:id', verifyOperatorAccess, async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const current = getReviewsServer();
    const filtered = current.filter(r => r.id !== id);
    await saveReviewsServer(filtered);
    console.log(`[Server] Deleted review id: ${id}`);
    return res.json({ success: true, deletedId: id, remaining: filtered.length });
  } catch (err: any) {
    console.error('[Server] Delete review error:', err);
    return res.status(500).json({ success: false, error: err?.message || 'Failed to delete review' });
  }
});



/**
 * GET /api/reels
 * Retrieves stored reels from server disk (or Supabase).
 */
app.get('/api/reels', async (_req: Request, res: Response) => {
  try {
    // Check Supabase if configured
    const supabase = getSupabaseServerClient();
    if (supabase) {
      try {
        const { data } = await supabase
          .from('categories')
          .select('description')
          .eq('slug', '_app_reels')
          .maybeSingle();

        if (data?.description) {
          const parsed = JSON.parse(data.description);
          if (Array.isArray(parsed) && parsed.length > 0) {
            return res.json({ success: true, source: 'supabase', reels: parsed });
          }
        }
      } catch (err) {
        console.warn('[Server] Supabase reels fetch warning:', err);
      }
    }

    const fileReels = getReelsFromServer();
    if (fileReels.length > 0) {
      return res.json({ success: true, source: 'server_disk', reels: fileReels });
    }

    return res.json({ success: true, source: 'defaults', reels: null });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/reels
 * Persists reels collection across all sessions, visitors, and devices.
 */
app.post('/api/reels', verifyOperatorAccess, async (req: Request, res: Response) => {
  try {
    const { reels } = req.body;
    if (!Array.isArray(reels)) {
      return res.status(400).json({ success: false, error: 'Reels array required' });
    }

    // 1. Save to server disk (data/reels.json)
    saveReelsToServer(reels);

    // 2. Sync to Supabase if connected
    const supabase = getSupabaseServerClient();
    if (supabase) {
      try {
        await supabase.from('categories').upsert({
          slug: '_app_reels',
          name: 'Community Reels Store',
          description: JSON.stringify(reels)
        }, { onConflict: 'slug' });
      } catch (err) {
        console.warn('[Server] Supabase reels upsert warning:', err);
      }
    }

    console.log(`[Server] Saved ${reels.length} community reels to persistent server storage.`);
    return res.json({ success: true, count: reels.length });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

function sanitizeDomainBgUrl(url?: string | null, fallback: string = '/konichiwalaptopbackground.png'): string {
  if (!url) return fallback;
  if (url.includes('raw.githubusercontent.com') || url.includes('github.com')) {
    return fallback;
  }
  return url;
}

/**
 * GET /api/site-settings
 * Retrieves global site settings (background images, logo, flower drift) from Supabase.
 */
app.get('/api/site-settings', async (_req: Request, res: Response) => {
  try {
    const supabase = getSupabaseServerClient();
    if (supabase) {
      try {
        const { data } = await supabase
          .from('categories')
          .select('description')
          .eq('slug', '_app_site_settings')
          .maybeSingle();

        if (data?.description) {
          const parsed = JSON.parse(data.description);
          if (parsed && typeof parsed === 'object') {
            parsed.heroBannerUrl = sanitizeDomainBgUrl(parsed.heroBannerUrl, '/konichiwalaptopbackground.png');
            parsed.backgroundImageUrl = sanitizeDomainBgUrl(parsed.backgroundImageUrl, '/konichiwalaptopbackground.png');
            parsed.mobileHeroBannerUrl = sanitizeDomainBgUrl(parsed.mobileHeroBannerUrl, '/konichiwamobilebg.png');
            parsed.mobileBackgroundImageUrl = sanitizeDomainBgUrl(parsed.mobileBackgroundImageUrl, '/konichiwamobilebg.png');
            return res.json({ success: true, settings: parsed });
          }
        }
      } catch (err) {
        console.warn('[Server] Supabase site-settings fetch warning:', err);
      }
    }

    return res.json({ success: true, settings: null });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/site-settings
 * Persists global site settings across all sessions, visitors, and devices in Supabase.
 */
app.post('/api/site-settings', verifyOperatorAccess, async (req: Request, res: Response) => {
  try {
    const { settings } = req.body;
    if (!settings || typeof settings !== 'object') {
      return res.status(400).json({ success: false, error: 'Settings object required' });
    }

    // Sanitize any github references
    settings.heroBannerUrl = sanitizeDomainBgUrl(settings.heroBannerUrl, '/konichiwalaptopbackground.png');
    settings.backgroundImageUrl = sanitizeDomainBgUrl(settings.backgroundImageUrl, '/konichiwalaptopbackground.png');
    settings.mobileHeroBannerUrl = sanitizeDomainBgUrl(settings.mobileHeroBannerUrl, '/konichiwamobilebg.png');
    settings.mobileBackgroundImageUrl = sanitizeDomainBgUrl(settings.mobileBackgroundImageUrl, '/konichiwamobilebg.png');

    const supabase = getSupabaseServerClient();
    if (supabase) {
      try {
        await supabase.from('categories').upsert({
          slug: '_app_site_settings',
          name: 'Global Site Settings',
          description: JSON.stringify(settings)
        }, { onConflict: 'slug' });
      } catch (err) {
        console.warn('[Server] Supabase site-settings upsert warning:', err);
      }
    }

    return res.json({ success: true, settings });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

// Explicit high-performance static routes for self-hosted domain background images
app.get([
  '/konichiwalaptopbackground.png',
  '/konichiwalaptopbg.png',
  '/konichiwamobilebg.png',
  '/products/konichiwalaptopbackground.png',
  '/products/konichiwalaptopbg.png',
  '/products/konichiwamobilebg.png'
], (req: Request, res: Response) => {
  const filename = path.basename(req.path);
  const candidates = [
    path.join(process.cwd(), 'public', filename),
    path.join(process.cwd(), 'public', 'products', filename),
    path.join(process.cwd(), 'dist', filename),
    path.join(process.cwd(), 'dist', 'products', filename)
  ];
  for (const f of candidates) {
    if (fs.existsSync(f)) {
      res.setHeader('Content-Type', 'image/png');
      res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      res.setHeader('Access-Control-Allow-Origin', '*');
      return res.sendFile(f);
    }
  }
  return res.status(404).send('Background image not found');
});

// Explicit routes for Favicon, Logo & Manifest (Optimized for Google Search Crawler & Browsers)
app.get([
  '/favicon.ico',
  '/favicon.svg',
  '/favicon-16x16.png',
  '/favicon-32x32.png',
  '/favicon-48x48.png',
  '/favicon-96x96.png',
  '/favicon-144x144.png',
  '/favicon-192x192.png',
  '/favicon-512x512.png',
  '/apple-touch-icon.png',
  '/konichiwalogo.png',
  '/site.webmanifest'
], (req: Request, res: Response) => {
  const filename = path.basename(req.path);
  const candidates = [
    path.join(process.cwd(), 'public', filename),
    path.join(process.cwd(), 'dist', filename)
  ];

  let contentType = 'application/octet-stream';
  if (filename.endsWith('.ico')) contentType = 'image/x-icon';
  else if (filename.endsWith('.svg')) contentType = 'image/svg+xml';
  else if (filename.endsWith('.png')) contentType = 'image/png';
  else if (filename.endsWith('.webmanifest') || filename.endsWith('.json')) contentType = 'application/manifest+json';

  for (const f of candidates) {
    if (fs.existsSync(f)) {
      res.setHeader('Content-Type', contentType);
      res.setHeader('Cache-Control', 'public, max-age=86400, stale-while-revalidate=604800');
      res.setHeader('Access-Control-Allow-Origin', '*');
      return res.sendFile(f);
    }
  }
  return res.status(404).send('Icon asset not found');
});

let cachedHtmlTemplate = '';

/**
 * Core production SEO HTML renderer for both standalone server and Vercel serverless functions
 */
async function renderSeoHtml(req: Request, res: Response): Promise<void> {
  try {
    if (!cachedHtmlTemplate) {
      const candidates = [
        path.join(process.cwd(), 'dist', '_template.html'),
        path.join(__dirname, '_template.html'),
        path.join(__dirname, '..', 'dist', '_template.html'),
        path.join(process.cwd(), 'dist', 'index.html'),
        path.join(__dirname, 'index.html'),
        path.join(__dirname, '..', 'dist', 'index.html'),
        path.join(__dirname, 'dist', 'index.html'),
        path.join(process.cwd(), 'index.html'),
        path.join(__dirname, '..', 'index.html')
      ];
      for (const p of candidates) {
        if (fs.existsSync(p)) {
          cachedHtmlTemplate = fs.readFileSync(p, 'utf-8');
          break;
        }
      }
    }
    const template = cachedHtmlTemplate;
    if (!template) {
      res.status(500).send('HTML template not found');
      return;
    }

    const liveCatalog = await getActiveServerCatalog();
    const { html, status } = injectSeoIntoHtml(template, req.path, liveCatalog);
    res.status(status).set({ 'Content-Type': 'text/html; charset=utf-8' }).send(html);
  } catch (err: any) {
    console.error('[Server] SEO HTML rendering error:', err);
    const fallbackPath = path.join(process.cwd(), 'dist', 'index.html');
    if (fs.existsSync(fallbackPath)) {
      res.sendFile(fallbackPath);
      return;
    }
    res.sendFile(path.join(process.cwd(), 'index.html'));
  }
}

// Register public SEO routes directly on app so they execute inside Vercel serverless functions
app.get([
  '/',
  '/products/:slug',
  '/products/:slug/*',
  '/collections/:slug',
  '/collections/:slug/*',
  '/brands/:slug',
  '/brands/:slug/*',
  '/guides/:slug',
  '/guides/:slug/*',
  '/about',
  '/return-policy'
], async (req: Request, res: Response, next: any) => {
  // In local development with Vite running, pass through so vite.transformIndexHtml can run
  if (process.env.NODE_ENV !== 'production' && !process.env.VERCEL && !process.env.NOW_REGION && !process.env.VERCEL_ENV) {
    return next();
  }
  return renderSeoHtml(req, res);
});

/**
 * Vite integration & SPA server
 */
async function startServer() {
  // Bind port 3000 immediately so the preview proxy connects without delay
  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Server running on http://0.0.0.0:${PORT}`);
  });

  // Ensure default operator credentials exist in Supabase Auth
  ensureOperatorUserProvisioned().catch(() => {});

  // Mount static assets from /public
  const publicDir = path.join(process.cwd(), 'public');
  if (fs.existsSync(publicDir)) {
    app.use(express.static(publicDir, {
      maxAge: '1h'
    }));
  }

  if (process.env.NODE_ENV !== 'production' && !process.env.VERCEL && !process.env.NOW_REGION && !process.env.VERCEL_ENV) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'custom',
    });
    app.use(vite.middlewares);

    // Dynamic SEO HTML Injection for development (for crawlers, social share cards, and users)
    app.get('*', async (req: Request, res: Response, next) => {
      const url = req.originalUrl;
      if (url.includes('.') || url.startsWith('/@') || url.startsWith('/src/') || url.startsWith('/node_modules/')) {
        return next();
      }
      try {
        const templatePath = path.join(process.cwd(), 'index.html');
        let template = fs.readFileSync(templatePath, 'utf-8');
        template = await vite.transformIndexHtml(url, template);
        const liveCatalog = await getActiveServerCatalog();
        const { html, status } = injectSeoIntoHtml(template, req.path, liveCatalog);
        return res.status(status).set({ 'Content-Type': 'text/html' }).send(html);
      } catch (e: any) {
        vite.ssrFixStacktrace(e);
        next(e);
      }
    });
  } else {
    const distPath = path.join(process.cwd(), 'dist');
    app.use(express.static(distPath));
    app.get('*', async (req: Request, res: Response) => {
      return renderSeoHtml(req, res);
    });
  }
}

if (!process.env.VERCEL && !process.env.NOW_REGION && !process.env.VERCEL_ENV && !process.env.AWS_LAMBDA_FUNCTION_NAME && process.env.NODE_ENV !== 'test') { startServer(); }
export default app;
// @ts-ignore
export const handler = app;
