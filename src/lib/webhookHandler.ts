/**
 * Razorpay Webhook Handler with HMAC-SHA256 Verification, Database-First Persistence & Idempotency
 * Prevents lost paid orders on mobile UPI drop-offs / serverless cold starts,
 * and prevents duplicate orders, duplicate shipments, and double-charges.
 */
import crypto from 'crypto';
import { orderStore, ValidatedOrder } from './orderService';
import { createShiprocketOrder, getValidSupabaseServerClient } from './shiprocketServer';
import { sendOrderInvoiceEmail, sendNewOrderOwnerNotification } from './email';
import { InvoiceData, calculateGSTSplit, getGSTStateCode } from './invoice';

export interface WebhookProcessingResult {
  statusCode: number;
  message: string;
  orderNumber?: string;
  isDuplicate?: boolean;
  items?: Array<{
    productId?: string;
    sku?: string;
    title?: string;
    quantity: number;
  }>;
}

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

function getSupabase(): any {
  return getValidSupabaseServerClient();
}

/**
 * Validates Razorpay Webhook Signature:
 * HMAC-SHA256 of raw body string using RAZORPAY_WEBHOOK_SECRET
 */
export function verifyWebhookSignature(rawBody: string, signatureHeader: string | undefined): boolean {
  const webhookSecret = (
    process.env.RAZORPAY_WEBHOOK_SECRET ||
    process.env.VITE_RAZORPAY_WEBHOOK_SECRET ||
    process.env.RAZORPAY_WEBHOOK_SECRE ||
    process.env.WEBHOOK_SECRET ||
    ''
  ).replace(/['"\s]/g, '').trim();

  if (!webhookSecret) {
    console.error('[Webhook Security Alert] RAZORPAY_WEBHOOK_SECRET is not configured on server. Rejecting unverified webhook request.');
    return false;
  }

  if (!signatureHeader) {
    return false;
  }

  try {
    const expectedSignature = crypto
      .createHmac('sha256', webhookSecret)
      .update(rawBody)
      .digest('hex');

    const expectedBuf = Buffer.from(expectedSignature, 'utf8');
    const signatureBuf = Buffer.from(signatureHeader.trim(), 'utf8');

    if (expectedBuf.length !== signatureBuf.length) {
      return false;
    }

    return crypto.timingSafeEqual(expectedBuf, signatureBuf);
  } catch (err) {
    console.error('[Webhook Signature Verification Error]:', err);
    return false;
  }
}

/**
 * Helper: map Supabase order_items rows to canonical ValidatedOrder items
 */
function mapDbOrderItems(dbItems: any[]): ValidatedOrder['items'] {
  if (!Array.isArray(dbItems)) return [];
  return dbItems.map((it: any) => {
    const qty = Number(it.quantity || 1);
    const unitPrice = Number(it.unit_price ?? it.price ?? 0);
    return {
      productId: it.sku || it.product_id || 'SKU-KM',
      title: it.title || 'Japanese Skincare Product',
      shadeName: it.shade_name || undefined,
      sku: it.sku || 'SKU-KM',
      unitPrice,
      quantity: qty,
      subtotal: Number(it.subtotal ?? unitPrice * qty),
      weightGrams: Number(it.weight_grams || 150 * qty),
      hsn: it.hsn_code || '3304',
      image: it.image_url || '/products/keana-rice-mask.png'
    };
  });
}

/**
 * Main Webhook Event Processor with Database-First Persistence & Atomic Paid Claim
 */
export async function processRazorpayWebhook(
  rawBody: string,
  signatureHeader: string | undefined
): Promise<WebhookProcessingResult> {
  // 1. VERIFY SIGNATURE
  const isValidSignature = verifyWebhookSignature(rawBody, signatureHeader);
  if (!isValidSignature) {
    return {
      statusCode: 400,
      message: 'Invalid webhook signature.'
    };
  }

  let event: any;
  try {
    event = JSON.parse(rawBody);
  } catch {
    return { statusCode: 400, message: 'Invalid JSON payload.' };
  }

  // Handle 'order.paid' or 'payment.captured'
  const eventType = event.event;
  if (eventType !== 'order.paid' && eventType !== 'payment.captured') {
    return {
      statusCode: 200,
      message: `Ignored unhandled event type: ${eventType}`
    };
  }

  // Extract payment and order entities
  const paymentEntity = event.payload?.payment?.entity;
  const orderEntity = event.payload?.order?.entity;

  const razorpayOrderId = paymentEntity?.order_id || orderEntity?.id;
  const razorpayPaymentId = paymentEntity?.id;
  const receipt = String(orderEntity?.receipt || paymentEntity?.notes?.orderNumber || '').trim();

  if (!razorpayOrderId && !receipt) {
    return { statusCode: 400, message: 'Missing order_id in webhook payload.' };
  }

  // 2. LOOK UP EXISTING ORDER IN MEMORY AND SUPABASE (WITH ORDER_ITEMS!)
  let existingOrder = (razorpayOrderId ? orderStore.get(razorpayOrderId) : undefined) ||
                      (receipt ? orderStore.get(receipt) : undefined);

  const supabase = getSupabase();
  let supabaseOrder: any = null;
  if (supabase) {
    try {
      const sanitizeFilterVal = (val: string) => val.replace(/[^a-zA-Z0-9_-]/g, '');
      const filters: string[] = [];
      if (razorpayOrderId) {
        const safeOrderId = sanitizeFilterVal(razorpayOrderId);
        if (safeOrderId) filters.push(`razorpay_order_id.eq.${safeOrderId}`);
      }
      if (receipt) {
        const safeReceipt = sanitizeFilterVal(receipt);
        if (safeReceipt) filters.push(`order_number.eq.${safeReceipt}`);
      }
      if (razorpayPaymentId) {
        const safePaymentId = sanitizeFilterVal(razorpayPaymentId);
        if (safePaymentId) filters.push(`razorpay_payment_id.eq.${safePaymentId}`);
      }

      if (filters.length > 0) {
        const { data } = await supabase
          .from('orders')
          .select('*, order_items(*)')
          .or(filters.join(','))
          .order('created_at', { ascending: false })
          .limit(1)
          .maybeSingle();
        supabaseOrder = data;
      }
    } catch (e) {
      console.warn('[Webhook] Supabase order query notice:', e);
    }
  }

  // 3. IDEMPOTENCY CHECK: If already paid/confirmed/processing/dispatched in DB, skip duplicate fulfillment
  const dbStatus = String(supabaseOrder?.status || '').toLowerCase();
  if (supabaseOrder && ALREADY_PAID_STATUSES.has(dbStatus)) {
    const orderNum = supabaseOrder.order_number || existingOrder?.orderNumber || razorpayOrderId;
    console.log(`[Webhook Idempotency] Order ${orderNum} is already marked as '${dbStatus}' in Supabase. Skipping duplicate triggers.`);
    return {
      statusCode: 200,
      message: 'Order already processed (Idempotent replay).',
      orderNumber: orderNum,
      isDuplicate: true
    };
  }

  // Also check RAM only when Supabase isn't configured at all
  if (!supabase && existingOrder && ALREADY_PAID_STATUSES.has(String(existingOrder.status || '').toLowerCase())) {
    return {
      statusCode: 200,
      message: 'Order already processed in memory (Idempotent replay).',
      orderNumber: existingOrder.orderNumber,
      isDuplicate: true
    };
  }

  // 4. DATABASE-FIRST ATOMIC PERSISTENCE (NEVER SEND EMAILS OR SHIPROCKET WITHOUT SAVING TO DB FIRST!)
  let supabaseOrderId: string | null = supabaseOrder?.id || null;

  if (supabaseOrder && supabase) {
    // Case A: Pre-saved 'pending' order exists in Supabase -> atomically claim 'pending' -> 'paid'
    const { data: claimedOrder, error: claimErr } = await supabase
      .from('orders')
      .update({
        status: 'paid',
        razorpay_order_id: razorpayOrderId || supabaseOrder.razorpay_order_id || null,
        razorpay_payment_id: razorpayPaymentId || supabaseOrder.razorpay_payment_id || null,
        payment_method: 'Razorpay Prepaid',
        updated_at: new Date().toISOString()
      })
      .eq('id', supabaseOrder.id)
      .eq('status', 'pending')
      .select('*, order_items(*)')
      .maybeSingle();

    if (claimErr) {
      console.error('[Webhook] Failed to claim pending order in Supabase:', claimErr.message);
      return {
        statusCode: 500,
        message: `Database error claiming order: ${claimErr.message}`,
        orderNumber: supabaseOrder.order_number
      };
    }

    if (!claimedOrder) {
      // Another concurrent process (/api/save-order or parallel webhook) already promoted it from pending -> paid
      console.log(`[Webhook Atomic Guard] Order ${supabaseOrder.order_number} was already claimed concurrently. Skipping duplicate fulfillment.`);
      return {
        statusCode: 200,
        message: 'Order already processed concurrently (Atomic guard).',
        orderNumber: supabaseOrder.order_number,
        isDuplicate: true
      };
    }

    supabaseOrder = claimedOrder;
    supabaseOrderId = claimedOrder.id;
    console.log(`[Webhook DB Commit] Atomically promoted pending order ${claimedOrder.order_number} -> PAID in Supabase.`);
  } else if (!supabaseOrder && existingOrder && supabase) {
    // Case B: Order exists in RAM (orderStore) but was missing in Supabase -> INSERT FULL ORDER & ITEMS NOW!
    const cleanEmail = (existingOrder.customer.email || paymentEntity?.email || '').trim().toLowerCase();
    const isInterstate = (existingOrder.shippingAddress.state || '').trim().toLowerCase() !== 'maharashtra';
    const buyerStateCode = getGSTStateCode(existingOrder.shippingAddress.state);
    const totalGst = Number(existingOrder.cgst || 0) + Number(existingOrder.sgst || 0) + Number(existingOrder.igst || 0);
    const deliveryDateFormatted = new Date(Date.now() + 5 * 24 * 60 * 60 * 1000).toISOString().split('T')[0];

    let resolvedCustomerId: string | null = null;
    if (cleanEmail) {
      try {
        const { data: prof } = await supabase
          .from('customer_profiles')
          .select('id')
          .ilike('email', cleanEmail)
          .maybeSingle();
        if (prof?.id) resolvedCustomerId = prof.id;
      } catch {}
    }

    const { data: insertedOrder, error: insertErr } = await supabase
      .from('orders')
      .insert({
        order_number: existingOrder.orderNumber,
        invoice_number: existingOrder.invoiceNumber,
        customer_id: resolvedCustomerId,
        customer_name: existingOrder.customer.fullName || 'Valued Customer',
        customer_email: cleanEmail,
        customer_phone: existingOrder.customer.phone || paymentEntity?.contact || '',
        shipping_address_line1: existingOrder.shippingAddress.addressLine1 || '',
        shipping_address_line2: existingOrder.shippingAddress.addressLine2 || '',
        city: existingOrder.shippingAddress.city || '',
        state: existingOrder.shippingAddress.state || '',
        state_code: buyerStateCode,
        pincode: existingOrder.shippingAddress.pincode || '',
        country: 'India',
        currency: existingOrder.currency || 'INR',
        subtotal: Number(existingOrder.subtotal || 0),
        cgst: isInterstate ? 0 : Number(existingOrder.cgst || 0),
        sgst: isInterstate ? 0 : Number(existingOrder.sgst || 0),
        igst: isInterstate ? totalGst : Number(existingOrder.igst || 0),
        shipping_fee: Number(existingOrder.shippingFee || 0),
        discount_amount: Number(existingOrder.discountAmount || 0),
        discount_code: existingOrder.discountCode || null,
        total_amount: Number(existingOrder.totalAmount || 0),
        status: 'paid',
        payment_method: 'Razorpay Prepaid',
        razorpay_order_id: razorpayOrderId || existingOrder.razorpayOrderId || null,
        razorpay_payment_id: razorpayPaymentId || null,
        courier_partner: 'Pending Dispatch',
        estimated_delivery_date: deliveryDateFormatted
      })
      .select()
      .maybeSingle();

    if (insertErr) {
      // Check if a concurrent /api/save-order inserted it right before us
      const { data: raced } = await supabase
        .from('orders')
        .select('id, order_number, status')
        .eq('order_number', existingOrder.orderNumber)
        .maybeSingle();

      if (raced && ALREADY_PAID_STATUSES.has(String(raced.status || '').toLowerCase())) {
        console.log(`[Webhook Race Resolved] Order ${existingOrder.orderNumber} already saved by browser callback.`);
        return {
          statusCode: 200,
          message: 'Order already saved concurrently.',
          orderNumber: existingOrder.orderNumber,
          isDuplicate: true
        };
      }

      console.error('[Webhook DB Insert Error]:', insertErr.message);
      return {
        statusCode: 500,
        message: `Failed to persist paid order to database: ${insertErr.message}`,
        orderNumber: existingOrder.orderNumber
      };
    }

    supabaseOrder = insertedOrder;
    supabaseOrderId = insertedOrder?.id || null;

    if (supabaseOrderId && existingOrder.items.length > 0) {
      const itemRows = existingOrder.items.map((it) => ({
        order_id: supabaseOrderId,
        title: it.title,
        shade_name: it.shadeName || null,
        sku: it.sku || it.productId || 'SKU-KM',
        hsn_code: it.hsn || '3304',
        unit_price: Number(it.unitPrice || 0),
        quantity: Number(it.quantity || 1),
        subtotal: Number(it.subtotal || 0),
        weight_grams: Number(it.weightGrams || 150 * it.quantity),
        image_url: it.image || null
      }));
      const { error: itemsErr } = await supabase.from('order_items').insert(itemRows);
      if (itemsErr) {
        console.warn('[Webhook] Order items insert notice:', itemsErr.message);
      }
    }
    console.log(`[Webhook DB Commit] Inserted paid order ${existingOrder.orderNumber} + ${existingOrder.items.length} items into Supabase.`);
  } else if (!supabaseOrder && !existingOrder) {
    // Case C: Cold serverless instance where neither RAM nor DB had the order.
    // Check if this is a REAL customer payment vs a synthetic Razorpay dashboard test webhook.
    const notes = { ...(orderEntity?.notes || {}), ...(paymentEntity?.notes || {}) };
    const paidAmountInr = Math.round(Number(paymentEntity?.amount || orderEntity?.amount || 0)) / 100;
    const customerEmail = String(paymentEntity?.email || notes.customerEmail || '').trim().toLowerCase();
    const customerPhone = String(paymentEntity?.contact || notes.customerPhone || '').replace(/\D/g, '').slice(-10);
    const hasRealOrderSignals = Boolean(
      (receipt && /^KM-/i.test(receipt)) ||
      notes.orderNumber ||
      (paidAmountInr > 0 && (customerEmail || customerPhone))
    );

    if (!hasRealOrderSignals) {
      console.log(`[Webhook] Event acknowledged for order ID: ${razorpayOrderId} (Dashboard Test Event).`);
      return {
        statusCode: 200,
        message: `Webhook event ${eventType} acknowledged successfully.`,
        orderNumber: razorpayOrderId
      };
    }

    // Reconstruct and persist the real paid order directly from Razorpay's payload so ZERO paid orders are ever lost!
    const fallbackOrderNum = receipt || notes.orderNumber || `KM-ORD-RZP-${String(razorpayPaymentId || Date.now()).slice(-6)}`;
    const fallbackInvoiceNum = notes.invoiceNumber || fallbackOrderNum.replace('KM-ORD-', 'KM-INV-');
    const customerName = String(notes.customerName || 'Valued Customer').trim();
    const stateName = String(notes.state || 'Maharashtra').trim();
    const addressSummary = String(notes.address || 'Check Razorpay payment details').trim();
    const gstSplit = calculateGSTSplit(paidAmountInr, stateName);
    const buyerStateCode = getGSTStateCode(stateName);
    const deliveryDateFormatted = new Date(Date.now() + 5 * 24 * 60 * 60 * 1000).toISOString().split('T')[0];

    existingOrder = {
      id: `ord_${Date.now()}`,
      orderNumber: fallbackOrderNum,
      invoiceNumber: fallbackInvoiceNum,
      status: 'paid',
      customer: {
        fullName: customerName,
        email: customerEmail,
        phone: customerPhone
      },
      shippingAddress: {
        addressLine1: addressSummary,
        city: '',
        state: stateName,
        pincode: ''
      },
      items: [
        {
          productId: 'RZP-RECOVERED',
          title: 'Konichiwa Mart Prepaid Order (Synced via Razorpay Webhook)',
          sku: 'KM-PREPAID',
          unitPrice: paidAmountInr,
          quantity: 1,
          subtotal: paidAmountInr,
          weightGrams: 250,
          hsn: '3304',
          image: '/products/keana-rice-mask.png'
        }
      ],
      subtotal: paidAmountInr,
      discountAmount: 0,
      cgst: gstSplit.cgst,
      sgst: gstSplit.sgst,
      igst: gstSplit.igst,
      shippingFee: 0,
      totalAmount: paidAmountInr,
      currency: 'INR',
      razorpayOrderId: razorpayOrderId || '',
      razorpayPaymentId: razorpayPaymentId || undefined,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };

    if (supabase) {
      const { data: insertedFallback, error: fallbackErr } = await supabase
        .from('orders')
        .insert({
          order_number: fallbackOrderNum,
          invoice_number: fallbackInvoiceNum,
          customer_name: customerName,
          customer_email: customerEmail,
          customer_phone: customerPhone,
          shipping_address_line1: addressSummary,
          city: '',
          state: stateName,
          state_code: buyerStateCode,
          pincode: '',
          country: 'India',
          currency: 'INR',
          subtotal: paidAmountInr,
          cgst: gstSplit.cgst,
          sgst: gstSplit.sgst,
          igst: gstSplit.igst,
          shipping_fee: 0,
          discount_amount: 0,
          total_amount: paidAmountInr,
          status: 'paid',
          payment_method: 'Razorpay Prepaid',
          razorpay_order_id: razorpayOrderId || null,
          razorpay_payment_id: razorpayPaymentId || null,
          courier_partner: 'Pending Dispatch',
          estimated_delivery_date: deliveryDateFormatted
        })
        .select()
        .maybeSingle();

      if (fallbackErr) {
        console.error('[Webhook Cold-Start Insert Error]:', fallbackErr.message);
        return {
          statusCode: 500,
          message: `Failed to save cold-start paid order: ${fallbackErr.message}`,
          orderNumber: fallbackOrderNum
        };
      }

      supabaseOrder = insertedFallback;
      supabaseOrderId = insertedFallback?.id || null;

      if (supabaseOrderId) {
        await supabase.from('order_items').insert({
          order_id: supabaseOrderId,
          title: existingOrder.items[0].title,
          sku: 'KM-PREPAID',
          hsn_code: '3304',
          unit_price: paidAmountInr,
          quantity: 1,
          subtotal: paidAmountInr,
          weight_grams: 250,
          image_url: '/products/keana-rice-mask.png'
        });
      }
      console.log(`[Webhook Cold-Start Recovery] Saved paid order ${fallbackOrderNum} directly from Razorpay webhook payload!`);
    }
  }

  // 5. HYDRATE COMPLETE ORDER + ITEMS FOR FULFILLMENT (DB items take priority on cold starts)
  if (existingOrder) {
    existingOrder.status = 'paid';
    existingOrder.razorpayPaymentId = razorpayPaymentId || existingOrder.razorpayPaymentId;
    existingOrder.updatedAt = new Date().toISOString();
    if ((!existingOrder.items || existingOrder.items.length === 0) && Array.isArray(supabaseOrder?.order_items)) {
      existingOrder.items = mapDbOrderItems(supabaseOrder.order_items);
    }
    orderStore.set(existingOrder.orderNumber, existingOrder);
    if (razorpayOrderId) orderStore.set(razorpayOrderId, existingOrder);
  } else if (supabaseOrder) {
    const dbItems = mapDbOrderItems(supabaseOrder.order_items || []);
    existingOrder = {
      id: supabaseOrder.id,
      orderNumber: supabaseOrder.order_number,
      invoiceNumber: supabaseOrder.invoice_number || `KM-INV-${supabaseOrder.order_number}`,
      currency: supabaseOrder.currency || 'INR',
      razorpayOrderId: supabaseOrder.razorpay_order_id || razorpayOrderId || '',
      razorpayPaymentId: razorpayPaymentId || supabaseOrder.razorpay_payment_id || undefined,
      customer: {
        fullName: supabaseOrder.customer_name || 'Valued Customer',
        email: supabaseOrder.customer_email || paymentEntity?.email || '',
        phone: supabaseOrder.customer_phone || paymentEntity?.contact || ''
      },
      shippingAddress: {
        addressLine1: supabaseOrder.shipping_address_line1 || '',
        addressLine2: supabaseOrder.shipping_address_line2 || '',
        city: supabaseOrder.city || '',
        state: supabaseOrder.state || '',
        pincode: supabaseOrder.pincode || ''
      },
      items: dbItems,
      subtotal: Number(supabaseOrder.subtotal || 0),
      cgst: Number(supabaseOrder.cgst || 0),
      sgst: Number(supabaseOrder.sgst || 0),
      igst: Number(supabaseOrder.igst || 0),
      shippingFee: Number(supabaseOrder.shipping_fee || 0),
      discountAmount: Number(supabaseOrder.discount_amount || 0),
      totalAmount: Number(supabaseOrder.total_amount || 0),
      status: 'paid',
      createdAt: supabaseOrder.created_at || new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };
  }

  if (!existingOrder) {
    return {
      statusCode: 200,
      message: `Webhook event ${eventType} acknowledged.`,
      orderNumber: razorpayOrderId
    };
  }

  // 6. POST-PERSISTENCE SHIPROCKET DISPATCH (Non-blocking — order is already safely in Supabase!)
  try {
    if (existingOrder.shippingAddress.pincode && existingOrder.items.length > 0) {
      const srResult = await createShiprocketOrder({
        orderNumber: existingOrder.orderNumber,
        customerName: existingOrder.customer.fullName,
        customerEmail: existingOrder.customer.email,
        customerPhone: existingOrder.customer.phone,
        shippingAddress: {
          fullName: existingOrder.customer.fullName,
          addressLine1: existingOrder.shippingAddress.addressLine1,
          addressLine2: existingOrder.shippingAddress.addressLine2,
          city: existingOrder.shippingAddress.city,
          state: existingOrder.shippingAddress.state,
          pincode: existingOrder.shippingAddress.pincode,
          phone: existingOrder.customer.phone
        },
        items: existingOrder.items.map(it => ({
          title: it.title + (it.shadeName ? ` (${it.shadeName})` : ''),
          sku: it.sku,
          quantity: it.quantity,
          price: it.unitPrice,
          hsn: it.hsn
        })),
        subtotal: existingOrder.subtotal,
        totalAmount: existingOrder.totalAmount,
        paymentMethod: 'Prepaid'
      });

      if (srResult && srResult.order_id) {
        existingOrder.shiprocketOrderId = String(srResult.order_id);
        existingOrder.awbNumber = srResult.awb_code || undefined;
        existingOrder.courierPartner = srResult.courier_name || undefined;
        if (supabase && supabaseOrderId) {
          const patch: any = {
            shiprocket_order_id: String(srResult.order_id),
            shiprocket_shipment_id: srResult.shipment_id ? String(srResult.shipment_id) : null
          };
          if (srResult.awb_code) {
            patch.awb_number = srResult.awb_code;
            patch.tracking_url = `https://shiprocket.co/tracking/${srResult.awb_code}`;
          }
          if (srResult.courier_name) patch.courier_partner = srResult.courier_name;
          await supabase.from('orders').update(patch).eq('id', supabaseOrderId);
        }
        console.log(`[Shiprocket Dispatch] Created shipment for ${existingOrder.orderNumber}: Order ID ${srResult.order_id}`);
      }
    }
  } catch (shiprocketErr) {
    console.error('[Shiprocket Dispatch Error] Non-blocking logistics failure:', shiprocketErr);
  }

  // 7. POST-PERSISTENCE EMAIL DISPATCH (Awaited so serverless runtime does not terminate early)
  try {
    const invoiceData: InvoiceData = {
      invoiceNumber: existingOrder.invoiceNumber,
      orderNumber: existingOrder.orderNumber,
      date: new Date().toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' }),
      customerName: existingOrder.customer.fullName,
      customerEmail: existingOrder.customer.email,
      customerPhone: existingOrder.customer.phone,
      addressLine1: existingOrder.shippingAddress.addressLine1,
      addressLine2: existingOrder.shippingAddress.addressLine2,
      city: existingOrder.shippingAddress.city,
      state: existingOrder.shippingAddress.state,
      pincode: existingOrder.shippingAddress.pincode,
      items: existingOrder.items.map(it => ({
        name: it.title + (it.shadeName ? ` - ${it.shadeName}` : ''),
        sku: it.sku,
        hsn: it.hsn,
        quantity: it.quantity,
        unitPrice: it.unitPrice,
        totalPrice: it.subtotal
      })),
      subtotal: existingOrder.subtotal,
      cgst: existingOrder.cgst,
      sgst: existingOrder.sgst,
      igst: existingOrder.igst,
      shippingFee: existingOrder.shippingFee,
      discountAmount: existingOrder.discountAmount,
      totalAmount: existingOrder.totalAmount,
      paymentMethod: 'Razorpay Prepaid',
      paymentId: razorpayPaymentId || 'Prepaid',
      awbNumber: existingOrder.awbNumber,
      courierPartner: existingOrder.courierPartner
    };

    await Promise.allSettled([
      existingOrder.customer.email
        ? sendOrderInvoiceEmail(invoiceData).catch(err => console.error('[Webhook] Customer invoice email error:', err))
        : Promise.resolve(),
      sendNewOrderOwnerNotification(invoiceData).catch(err => console.error('[Webhook] Owner alert email error:', err))
    ]);
  } catch (emailErr) {
    console.error('[Email Dispatch Error] Non-blocking email notifications failure:', emailErr);
  }

  return {
    statusCode: 200,
    message: 'Webhook processed and order persisted successfully.',
    orderNumber: existingOrder.orderNumber,
    isDuplicate: false,
    items: existingOrder.items.map(it => ({
      productId: it.productId,
      sku: it.sku,
      title: it.title,
      quantity: it.quantity
    }))
  };
}
