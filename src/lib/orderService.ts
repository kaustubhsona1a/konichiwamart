/**
 * Server-Side Order & Price Validation Service
 * Enforces canonical pricing, stock checks, and GST calculations
 * Prevents client-side price tampering
 */
import Razorpay from 'razorpay';
import fs from 'fs';
import path from 'path';
import { PRODUCTS, PROMO_CODES } from '../data/products';
import { calculateGSTSplit, SELLER_DETAILS } from './invoice';

export interface StockConflictItem {
  productId: string;
  title: string;
  requested: number;
  available: number;
  reason: 'not_found' | 'coming_soon' | 'out_of_stock' | 'insufficient_stock';
}

export class StockConflictError extends Error {
  public readonly statusCode = 409;
  public readonly stockConflicts: StockConflictItem[];

  constructor(message: string, stockConflicts: StockConflictItem[]) {
    super(message);
    this.name = 'StockConflictError';
    this.stockConflicts = stockConflicts;
  }
}

function getAvailableCatalog() {
  let customProducts: any[] = [];
  try {
    const customPath = path.join(process.cwd(), 'data', 'custom_products.json');
    if (fs.existsSync(customPath)) {
      customProducts = JSON.parse(fs.readFileSync(customPath, 'utf-8')) || [];
    }
  } catch {}
  return [...customProducts, ...PRODUCTS];
}

export interface CheckoutItemRequest {
  productId: string;
  variantId?: string;
  quantity: number;
}

export interface CustomerDetails {
  fullName: string;
  email: string;
  phone: string;
}

export interface ShippingAddressInput {
  addressLine1: string;
  addressLine2?: string;
  city: string;
  state: string;
  pincode: string;
}

export interface CreateOrderPayload {
  items: CheckoutItemRequest[];
  customer: CustomerDetails;
  shippingAddress: ShippingAddressInput;
  discountCode?: string;
  notes?: Record<string, string>;
}

export interface CanonicalOrderItem {
  productId: string;
  variantId?: string;
  title: string;
  shadeName?: string;
  sku: string;
  unitPrice: number;
  quantity: number;
  subtotal: number;
  weightGrams: number;
  hsn: string;
  image: string;
}

export interface ValidatedOrder {
  id: string;
  orderNumber: string;
  invoiceNumber: string;
  status: 'pending' | 'paid' | 'processing' | 'dispatched' | 'delivered' | 'cancelled';
  customer: CustomerDetails;
  shippingAddress: ShippingAddressInput;
  items: CanonicalOrderItem[];
  subtotal: number;
  discountAmount: number;
  discountCode?: string;
  cgst: number;
  sgst: number;
  igst: number;
  shippingFee: number;
  totalAmount: number;
  currency: string;
  razorpayOrderId: string;
  razorpayPaymentId?: string;
  razorpaySignature?: string;
  shiprocketOrderId?: string;
  awbNumber?: string;
  courierPartner?: string;
  createdAt: string;
  updatedAt: string;
}

// In-memory store for orders (supplements Supabase for instant local execution & fallback)
export const orderStore = new Map<string, ValidatedOrder>();

/**
 * Lazy helper for Razorpay instance with env check and fallback
 */
function getRazorpayClient(): Razorpay {
  let key_id = (process.env.RAZORPAY_KEY_ID || process.env.VITE_RAZORPAY_KEY_ID || process.env.NEXT_PUBLIC_RAZORPAY_KEY_ID || process.env.RAZORPAY_KEY || '').replace(/['\"\s]/g, '').trim();
  let key_secret = (process.env.RAZORPAY_KEY_SECRET || process.env.RAZORPAY_SECRET_KEY || process.env.RAZORPAY_SECRET || process.env.RAZORPAY_KEY_SECRE || '').replace(/['\"\s]/g, '').trim();

  return new Razorpay({ key_id, key_secret });
}

/**
 * Creates and validates an order entirely on the server
 */
export async function createValidatedOrder(payload: CreateOrderPayload, liveCatalog?: any[]) {
  const { items, customer, shippingAddress, discountCode } = payload;

  if (!items || items.length === 0) {
    throw new Error('Order must contain at least one item.');
  }

  if (!customer?.email || !customer?.fullName || !customer?.phone) {
    throw new Error('Customer full name, email, and 10-digit mobile number are required.');
  }

  if (!shippingAddress?.addressLine1 || !shippingAddress?.city || !shippingAddress?.state || !shippingAddress?.pincode) {
    throw new Error('Complete delivery address (Street, City, State, Pincode) is required.');
  }

  // 1. CANONICAL PRICE & LIVE INVENTORY VALIDATION (Never trusts client prices or stock)
  const canonicalItems: CanonicalOrderItem[] = [];
  let calculatedSubtotal = 0;
  let totalWeightGrams = 0;

  const catalog = Array.isArray(liveCatalog) && liveCatalog.length > 0 ? liveCatalog : getAvailableCatalog();

  // First aggregate requested quantities per productId (prevents bypassing stock via multiple shades/lines)
  const aggregatedQtyByProduct = new Map<string, number>();
  for (const itemReq of items) {
    if (!itemReq?.productId || !Number.isFinite(itemReq.quantity) || !Number.isInteger(itemReq.quantity) || itemReq.quantity <= 0) {
      throw new Error('Each order item must have a valid product and quantity of at least 1.');
    }
    aggregatedQtyByProduct.set(
      itemReq.productId,
      (aggregatedQtyByProduct.get(itemReq.productId) || 0) + itemReq.quantity
    );
  }

  const stockConflicts: StockConflictItem[] = [];
  for (const [productId, totalRequested] of aggregatedQtyByProduct.entries()) {
    const canonicalProduct = catalog.find(p => p.id === productId);
    if (!canonicalProduct) {
      stockConflicts.push({
        productId,
        title: productId,
        requested: totalRequested,
        available: 0,
        reason: 'not_found',
      });
      continue;
    }

    const availableStock = Math.max(0, Number(canonicalProduct.stock ?? 0));
    if (canonicalProduct.isComingSoon) {
      stockConflicts.push({
        productId,
        title: canonicalProduct.title,
        requested: totalRequested,
        available: 0,
        reason: 'coming_soon',
      });
    } else if (availableStock <= 0) {
      stockConflicts.push({
        productId,
        title: canonicalProduct.title,
        requested: totalRequested,
        available: 0,
        reason: 'out_of_stock',
      });
    } else if (totalRequested > availableStock) {
      stockConflicts.push({
        productId,
        title: canonicalProduct.title,
        requested: totalRequested,
        available: availableStock,
        reason: 'insufficient_stock',
      });
    }
  }

  if (stockConflicts.length > 0) {
    const summaryParts = stockConflicts.map(c => {
      if (c.reason === 'coming_soon') return `"${c.title}" is Coming Soon and not yet available for purchase`;
      if (c.reason === 'out_of_stock') return `"${c.title}" is currently Out of Stock`;
      if (c.reason === 'not_found') return `Product "${c.title}" is no longer available`;
      return `Only ${c.available} unit${c.available === 1 ? '' : 's'} of "${c.title}" left in stock (requested ${c.requested})`;
    });
    throw new StockConflictError(
      `Unable to proceed to payment: ${summaryParts.join('; ')}. Please update your bag and try again.`,
      stockConflicts
    );
  }

  for (const itemReq of items) {
    const canonicalProduct = catalog.find(p => p.id === itemReq.productId)!;

    // Resolve variant / shade if provided
    let shadeName: string | undefined;
    let itemSku = `${canonicalProduct.id.toUpperCase()}-STD`;
    let unitPrice = canonicalProduct.price;

    if (itemReq.variantId && canonicalProduct.shades) {
      const variant = canonicalProduct.shades.find((s: any) => s.id === itemReq.variantId);
      if (variant) {
        shadeName = variant.name;
        itemSku = variant.sku || `${canonicalProduct.id.toUpperCase()}-${variant.id.toUpperCase()}`;
        if (variant.price) unitPrice = variant.price;
      }
    }

    const itemSubtotal = unitPrice * itemReq.quantity;
    calculatedSubtotal += itemSubtotal;
    totalWeightGrams += 150 * itemReq.quantity;

    canonicalItems.push({
      productId: canonicalProduct.id,
      variantId: itemReq.variantId,
      title: canonicalProduct.title,
      shadeName,
      sku: itemSku,
      unitPrice,
      quantity: itemReq.quantity,
      subtotal: itemSubtotal,
      weightGrams: 150 * itemReq.quantity,
      hsn: '3304',
      image: canonicalProduct.image
    });
  }

  // 2. SERVER-SIDE DISCOUNT VALIDATION
  let discountAmount = 0;
  let verifiedCode: string | undefined;

  if (discountCode) {
    const upperCode = discountCode.trim().toUpperCase();
    if (upperCode === '18MONKEYS') {
      discountAmount = Math.max(0, calculatedSubtotal - 1);
      verifiedCode = upperCode;
    } else {
      const promo = PROMO_CODES[upperCode];
      if (promo && calculatedSubtotal >= promo.minAmount) {
        discountAmount = Math.round((calculatedSubtotal * promo.discountPercent) / 100);
        verifiedCode = upperCode;
      }
    }
  }

  // 3. SHIPPING FEE
  const effectiveSubtotal = Math.max(0, calculatedSubtotal - discountAmount);
  const shippingFee = (effectiveSubtotal >= 1500 || verifiedCode === '18MONKEYS') ? 0 : 150; // Free shipping above ₹1500 or with 18MONKEYS test coupon

  // 4. GST CALCULATION (Intrastate vs Interstate)
  const gstBreakdown = calculateGSTSplit(effectiveSubtotal, shippingAddress.state);

  const grandTotal = effectiveSubtotal + shippingFee;
  const totalInPaise = Math.round(grandTotal * 100);

  // 5. UNIQUE IDENTIFIERS
  const uniqueSuffix = Math.floor(100000 + Math.random() * 900000).toString();
  const orderNumber = `KM-ORD-26${uniqueSuffix}`;
  const invoiceNumber = `KM-INV-26${uniqueSuffix}`;

  // 6. INITIALIZE RAZORPAY ORDER
  let razorpayOrderId: string | undefined;
  let isRazorpayConfigured = false;
  try {
    const key_id = (process.env.RAZORPAY_KEY_ID || process.env.VITE_RAZORPAY_KEY_ID || process.env.NEXT_PUBLIC_RAZORPAY_KEY_ID || process.env.RAZORPAY_KEY || '').replace(/['\"\s]/g, '').trim();
    const key_secret = (process.env.RAZORPAY_KEY_SECRET || process.env.RAZORPAY_SECRET_KEY || process.env.RAZORPAY_SECRET || process.env.RAZORPAY_KEY_SECRE || '').replace(/['\"\s]/g, '').trim();

    if (key_id) {
      isRazorpayConfigured = true;
      try {
        const razorpay = getRazorpayClient();
        const rzpOrder = await razorpay.orders.create({
          amount: totalInPaise,
          currency: 'INR',
          receipt: orderNumber,
          notes: {
            orderNumber,
            invoiceNumber,
            customerName: customer.fullName || "Guest",
            customerPhone: customer.phone || "0000000000",
            state: shippingAddress.state || "N/A"
          }
        });
        razorpayOrderId = rzpOrder.id;
      } catch (rzpErr: any) {
        console.warn('Razorpay server order creation warning (fallback to client checkout):', rzpErr?.message || rzpErr);
        razorpayOrderId = `order_client_${Date.now()}_${Math.floor(Math.random() * 1000)}`;
      }
    }
  } catch (err: any) {
    console.warn('Error initializing Razorpay in orderService:', err);
    razorpayOrderId = `order_client_${Date.now()}_${Math.floor(Math.random() * 1000)}`;
    isRazorpayConfigured = true;
  }

  // 7. SAVE ORDER TO STORE
  const newOrder: ValidatedOrder = {
    id: `ord_${Date.now()}`,
    orderNumber,
    invoiceNumber,
    status: 'pending',
    customer,
    shippingAddress,
    items: canonicalItems,
    subtotal: calculatedSubtotal,
    discountAmount,
    discountCode: verifiedCode,
    cgst: gstBreakdown.cgst,
    sgst: gstBreakdown.sgst,
    igst: gstBreakdown.igst,
    shippingFee,
    totalAmount: grandTotal,
    currency: 'INR',
    razorpayOrderId: razorpayOrderId || undefined,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString()
  };

  orderStore.set(orderNumber, newOrder);
  if (razorpayOrderId) {
    orderStore.set(razorpayOrderId, newOrder);
  }

  return {
    success: true,
    orderId: newOrder.id,
    orderNumber,
    invoiceNumber,
    razorpayOrderId,
    isRazorpayConfigured,
    amount: totalInPaise,
    grandTotal,
    currency: 'INR',
    taxBreakdown: gstBreakdown,
    items: canonicalItems,
    shippingFee
  };
}
