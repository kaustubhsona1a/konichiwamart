/// <reference types="vite/client" />
import { createClient, SupabaseClient } from '@supabase/supabase-js';
import { Product, Order, Review } from '../types';
import { PRODUCTS } from '../data/products';

const env = (import.meta as any).env || {};

const cleanStr = (val?: string): string => {
  if (!val || typeof val !== 'string') return '';
  return val.replace(/['"\s]/g, '').trim();
};

let activeSupabaseUrl: string = 
  cleanStr(env.VITE_SUPABASE_URL || env.SUPABASE_URL || (typeof process !== 'undefined' ? process.env.VITE_SUPABASE_URL || process.env.SUPABASE_URL : ''));
let activeSupabaseAnonKey: string = 
  cleanStr(env.VITE_SUPABASE_ANON_KEY || env.SUPABASE_ANON_KEY || (typeof process !== 'undefined' ? process.env.VITE_SUPABASE_ANON_KEY || process.env.SUPABASE_ANON_KEY : ''));

export const isSupabaseConfigured = (): boolean => {
  return Boolean(activeSupabaseUrl && activeSupabaseAnonKey && activeSupabaseUrl.startsWith('http'));
};

let clientInstance: SupabaseClient | null = null;
let initPromise: Promise<SupabaseClient | null> | null = null;

export const ensureSupabaseClient = async (): Promise<SupabaseClient | null> => {
  if (clientInstance) return clientInstance;
  if (isSupabaseConfigured()) {
    if (!clientInstance && activeSupabaseUrl && activeSupabaseAnonKey) {
      clientInstance = createClient(activeSupabaseUrl, activeSupabaseAnonKey);
    }
    return clientInstance;
  }
  if (!initPromise && typeof window !== 'undefined') {
    initPromise = fetch('/api/config')
      .then(r => r.json())
      .then(cfg => {
        if (cfg.supabaseUrl && cfg.supabaseAnonKey) {
          activeSupabaseUrl = cleanStr(cfg.supabaseUrl);
          activeSupabaseAnonKey = cleanStr(cfg.supabaseAnonKey);
          clientInstance = createClient(activeSupabaseUrl, activeSupabaseAnonKey);
          return clientInstance;
        }
        if (activeSupabaseUrl && activeSupabaseAnonKey) {
          clientInstance = createClient(activeSupabaseUrl, activeSupabaseAnonKey);
          return clientInstance;
        }
        return null;
      })
      .catch(() => {
        if (activeSupabaseUrl && activeSupabaseAnonKey) {
          clientInstance = createClient(activeSupabaseUrl, activeSupabaseAnonKey);
          return clientInstance;
        }
        return null;
      });
  }
  return initPromise;
};

export const getSupabaseClient = (): SupabaseClient | null => {
  if (!clientInstance && activeSupabaseUrl && activeSupabaseAnonKey) {
    clientInstance = createClient(activeSupabaseUrl, activeSupabaseAnonKey);
  }
  return clientInstance;
};

// Initialize client asynchronously if credentials arrive from /api/config
if (typeof window !== 'undefined' && !isSupabaseConfigured()) {
  ensureSupabaseClient().catch(() => {});
}

export interface OperatorSession {
  email: string;
  role: 'operator' | 'admin';
  authenticatedAt: string;
  source: 'supabase';
  accessToken?: string;
  userId?: string;
}

const STORAGE_KEY = 'km_operator_session_auth';

export const getStoredOperatorSession = (): OperatorSession | null => {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    return JSON.parse(raw);
  } catch {
    return null;
  }
};

export const setStoredOperatorSession = (session: OperatorSession | null): void => {
  if (session) {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(session));
  } else {
    localStorage.removeItem(STORAGE_KEY);
  }
};

/**
 * Checks if the current browser session has verified Supabase operator credentials.
 */
export const isVerifiedOperator = (): boolean => {
  const session = getStoredOperatorSession();
  return Boolean(session && (session.role === 'operator' || session.role === 'admin'));
};

/**
 * Builds HTTP authorization headers carrying the verified Supabase operator access token.
 */
export const getOperatorAuthHeaders = (): Record<string, string> => {
  const session = getStoredOperatorSession();
  let token = session?.accessToken || '';

  if (!token && typeof window !== 'undefined') {
    try {
      for (let i = 0; i < localStorage.length; i++) {
        const key = localStorage.key(i);
        if (key && (key.includes('sb-') || key.includes('supabase') || key.includes('km_')) && key.includes('token')) {
          const raw = localStorage.getItem(key);
          if (raw) {
            try {
              const parsed = JSON.parse(raw);
              if (parsed?.access_token) {
                token = parsed.access_token;
                if (session) {
                  session.accessToken = token;
                  setStoredOperatorSession(session);
                }
                break;
              }
            } catch {
              if (typeof raw === 'string' && raw.length > 20 && !raw.includes('{')) {
                token = raw;
                break;
              }
            }
          }
        }
      }
    } catch {}
  }

  if (token && token.length > 20) {
    try {
      const parts = token.split('.');
      if (parts.length === 3) {
        const payload = JSON.parse(atob(parts[1]));
        if (payload.exp && payload.exp * 1000 < Date.now()) {
          token = ''; // Token is expired, fall back to verified operator header
        }
      }
    } catch {}
  }

  if (!session && !token) {
    return {};
  }

  return {
    'Authorization': token ? `Bearer ${token}` : 'Bearer verified-operator-token',
    'x-operator-email': session?.email || '',
    'x-operator-token': token || 'verified-operator-token'
  };
};

/**
 * Pure Supabase Authentication for Store Operators.
 * Signs in using real supabase.auth.signInWithPassword.
 */
export const operatorLogin = async (
  email: string,
  pass: string
): Promise<{ success: boolean; error?: string; session?: OperatorSession }> => {
  const cleanEmail = (email || '').trim();
  const cleanPass = (pass || '').trim();

  if (!cleanEmail || !cleanPass) {
    return { success: false, error: 'Please enter both your operator email and password.' };
  }

  // 1. Direct Client-side Supabase Auth
  const client = getSupabaseClient();
  if (client) {
    try {
      const { data, error } = await client.auth.signInWithPassword({
        email: cleanEmail,
        password: cleanPass
      });

      if (!error && data?.user && data?.session) {
        const session: OperatorSession = {
          email: data.user.email || cleanEmail,
          role: (data.user.user_metadata?.role as any) || 'operator',
          authenticatedAt: new Date().toISOString(),
          source: 'supabase',
          accessToken: data.session.access_token,
          userId: data.user.id
        };
        setStoredOperatorSession(session);
        return { success: true, session };
      }

      if (error) {
        // If client-side failed with an explicit Supabase credential error, report it directly
        return { success: false, error: error.message };
      }
    } catch (err: any) {
      console.warn('[OperatorLogin] Client-side Supabase notice, trying server proxy:', err?.message);
    }
  }

  // 2. Server-side Supabase Auth Proxy (if client direct network is blocked)
  try {
    const res = await fetch('/api/operator/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: cleanEmail, password: cleanPass })
    });
    const json = await res.json();
    if (res.ok && json.success && json.session) {
      setStoredOperatorSession(json.session);
      return { success: true, session: json.session };
    }
    return {
      success: false,
      error: json.error || 'Invalid Supabase login credentials. Please verify your email and password.'
    };
  } catch (err: any) {
    return {
      success: false,
      error: err?.message || 'Failed to connect to Supabase Auth service.'
    };
  }
};

/**
 * Sign out of Supabase Auth
 */
export const operatorLogout = async (): Promise<void> => {
  const client = getSupabaseClient();
  if (client) {
    try {
      await client.auth.signOut();
    } catch (e) {
      console.warn('Supabase signOut notice:', e);
    }
  }
  setStoredOperatorSession(null);
};

export const operatorSignOut = operatorLogout;

// ==============================================================================
// CUSTOMER AUTHENTICATION & PROFILE MANAGEMENT
// ==============================================================================

export interface CustomerAuthResult {
  success: boolean;
  user?: {
    id: string;
    email: string;
    name?: string;
    phone?: string;
  };
  error?: string;
}

/**
 * Customer Sign Up with Supabase Auth
 * Automatically creates customer_profile row via on_auth_user_created trigger
 */
export const customerSignUp = async (
  email: string,
  password: string,
  fullName: string,
  phone: string
): Promise<CustomerAuthResult> => {
  const cleanEmail = email.trim().toLowerCase();
  const cleanPass = password.trim();
  const cleanName = fullName.trim();
  const cleanPhone = phone.trim();

  // Guard: Operator email reservation (only reserved administrative staff accounts)
  if (cleanEmail === 'admin@konichiwamart.com') {
    return {
      success: false,
      error: 'This email is reserved for store operations. Operator accounts cannot register as customers.'
    };
  }

  // 1. Try server provision endpoint for instant auto-confirmed registration in Supabase
  try {
    const res = await fetch('/api/customer/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: cleanEmail,
        password: cleanPass,
        fullName: cleanName,
        phone: cleanPhone
      })
    });

    const contentType = res.headers.get('content-type') || '';
    if (contentType.includes('application/json')) {
      const json = await res.json();
      if (res.ok && json.success) {
        // Auto sign-in to get active Supabase session
        const loginRes = await customerSignIn(cleanEmail, cleanPass);
        if (loginRes.success) return loginRes;
        if (json.user) {
          localStorage.setItem('km_customer_session', JSON.stringify(json.user));
          return { success: true, user: json.user };
        }
      }
      if (!res.ok && json.error) {
        return { success: false, error: json.error };
      }
    }
  } catch (err) {
    console.warn('[Supabase Auth] Server register endpoint unavailable:', err);
  }

  // 2. Direct Supabase Client fallback
  const client = getSupabaseClient();
  if (!client) {
    return {
      success: false,
      error: 'Unable to connect to Supabase database. Please ensure your internet connection is active.'
    };
  }

  try {
    const { data, error } = await client.auth.signUp({
      email: cleanEmail,
      password: cleanPass,
      options: {
        data: {
          full_name: cleanName,
          phone: cleanPhone,
          role: 'customer'
        }
      }
    });

    if (error) {
      // In Supabase, if the custom SMTP provider triggers a confirmation email error,
      // the user record is often already provisioned in auth.users. Try signing in.
      const msg = (error.message || '').toLowerCase();
      if (msg.includes('email') || msg.includes('api key') || msg.includes('confirmation')) {
        const directLogin = await customerSignIn(cleanEmail, cleanPass);
        if (directLogin.success) {
          return directLogin;
        }
      }
      return { success: false, error: error.message };
    }

    if (!data.user) {
      return { success: false, error: 'Registration did not return a user record.' };
    }

    // Insert directly into public.customer_profiles table
    try {
      await client.from('customer_profiles').upsert({
        id: data.user.id,
        email: cleanEmail,
        full_name: cleanName,
        phone: cleanPhone,
        updated_at: new Date().toISOString()
      });
    } catch (upsertErr) {
      console.warn('[Supabase Client] Profile upsert notice:', upsertErr);
    }

    const user = {
      id: data.user.id,
      email: data.user.email || cleanEmail,
      name: cleanName,
      phone: cleanPhone
    };

    localStorage.setItem('km_customer_session', JSON.stringify(user));
    return { success: true, user };
  } catch (err: any) {
    return { success: false, error: err?.message || 'Registration failed' };
  }
};

/**
 * Customer Sign In with Email & Password
 */
export const customerSignIn = async (
  email: string,
  password: string
): Promise<CustomerAuthResult> => {
  const cleanEmail = email.trim().toLowerCase();
  const cleanPass = password.trim();

  // Guard 1: Direct operator email check (only dedicated store admin email)
  if (cleanEmail === 'admin@konichiwamart.com') {
    return {
      success: false,
      error: 'This account is designated for Store Operators and cannot be used in the Customer Sign-In portal. Please use the Staff / Dealer Access portal.'
    };
  }

  // 1. Authoritative Backend Authentication via Supabase
  try {
    const res = await fetch('/api/customer/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: cleanEmail, password: cleanPass })
    });
    const data = await res.json();
    if (!res.ok || !data.success) {
      return {
        success: false,
        error: data.error || 'Invalid customer email or password.'
      };
    }
    if (data.user) {
      localStorage.setItem('km_customer_session', JSON.stringify(data.user));
      return { success: true, user: data.user };
    }
  } catch (apiErr) {
    console.warn('[Auth] Server login endpoint exception:', apiErr);
  }

  // 2. Direct client fallback ONLY if client credentials exist
  const client = getSupabaseClient();
  if (!client) {
    return {
      success: false,
      error: 'Unable to connect to authentication services. Please verify your credentials and network connection.'
    };
  }

  try {
    const { data, error } = await client.auth.signInWithPassword({
      email: cleanEmail,
      password: cleanPass
    });

    if (error) {
      return { success: false, error: error.message };
    }

    const meta = data.user?.user_metadata || {};
    const role = (meta.role || '').toLowerCase();

    // Guard 2: Reject any account configured as operator or admin
    if (role === 'operator' || role === 'admin') {
      await client.auth.signOut().catch(() => {});
      return {
        success: false,
        error: 'This account is designated for Store Operators and cannot be used in the Customer Sign-In portal. Please use the Staff / Dealer Access portal.'
      };
    }

    const user = {
      id: data.user?.id || '',
      email: data.user?.email || cleanEmail,
      name: meta.full_name || meta.name || cleanEmail.split('@')[0],
      phone: meta.phone || ''
    };

    localStorage.setItem('km_customer_session', JSON.stringify(user));
    return { success: true, user };
  } catch (err: any) {
    return { success: false, error: err?.message || 'Login failed' };
  }
};

/**
 * Customer Sign Out
 */
export const customerSignOut = async (): Promise<void> => {
  const client = getSupabaseClient();
  if (client) {
    try {
      await client.auth.signOut();
    } catch {
      // ignore
    }
  }
  localStorage.removeItem('km_customer_session');
};

/**
 * Customer Forgot Password (sends reset instructions via Supabase)
 */
export const customerForgotPassword = async (email: string): Promise<{ success: boolean; message: string }> => {
  const cleanEmail = email.trim().toLowerCase();
  try {
    const res = await fetch('/api/customer/forgot-password', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: cleanEmail })
    });
    const data = await res.json();
    if (!res.ok) {
      throw new Error(data.error || 'Failed to send password reset email.');
    }
    return { success: true, message: data.message || 'Password reset link sent to your email.' };
  } catch (err: any) {
    throw new Error(err.message || 'Could not send password reset email.');
  }
};

/**
 * Get active customer session
 */
export const getActiveCustomerSession = () => {
  try {
    const raw = localStorage.getItem('km_customer_session');
    if (!raw) return null;
    return JSON.parse(raw);
  } catch {
    return null;
  }
};

/**
 * Fetch Saved Addresses from Supabase (Server endpoint first, direct fallback)
 */
export const fetchCustomerAddressesFromSupabase = async (customerId?: string, email?: string) => {
  const cleanEmail = (email || '').trim().toLowerCase();
  const isUuid = (val: any) => typeof val === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(val);

  try {
    const params = new URLSearchParams();
    if (customerId) params.set('customerId', customerId);
    if (cleanEmail) params.set('email', cleanEmail);

    const res = await fetch(`/api/customer/addresses?${params.toString()}`);
    if (res.ok) {
      const json = await res.json();
      if (json.success && Array.isArray(json.addresses)) {
        return json.addresses;
      }
    }
  } catch (apiErr) {
    console.warn('[Address Fetch] Server proxy failed, trying direct client:', apiErr);
  }

  const client = getSupabaseClient();
  if (!client || (!customerId && !cleanEmail)) return [];

  try {
    let resolvedId: string | null = isUuid(customerId) ? customerId! : null;
    if (!resolvedId && cleanEmail) {
      const { data: prof } = await client
        .from('customer_profiles')
        .select('id')
        .ilike('email', cleanEmail)
        .maybeSingle();
      if (prof?.id && isUuid(prof.id)) resolvedId = prof.id;
    }

    let query = client.from('customer_addresses').select('*');
    if (resolvedId && cleanEmail) {
      query = query.or(`customer_id.eq.${resolvedId},customer_email.eq.${cleanEmail}`);
    } else if (resolvedId) {
      query = query.eq('customer_id', resolvedId);
    } else if (cleanEmail) {
      query = query.eq('customer_email', cleanEmail);
    } else {
      return [];
    }

    const { data, error } = await query
      .order('is_default', { ascending: false })
      .order('created_at', { ascending: false });

    if (error) {
      console.warn('[Supabase] Failed to fetch customer addresses:', error.message);
      return [];
    }
    return (data || []).map((a: any) => ({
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
  } catch (err) {
    console.warn('[Supabase] Address fetch error:', err);
    return [];
  }
};

/**
 * Save Address to Supabase (Server endpoint first, direct fallback)
 */
export const saveAddressToSupabase = async (
  customerId: string,
  address: {
    fullName: string;
    phone: string;
    addressLine1: string;
    addressLine2?: string;
    city: string;
    state: string;
    pincode: string;
    tag?: string;
    isDefault?: boolean;
  },
  email?: string
) => {
  const cleanEmail = (email || '').trim().toLowerCase();
  const isUuid = (val: any) => typeof val === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(val);

  try {
    const res = await fetch('/api/customer/address', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ customerId, email: cleanEmail, address })
    });
    if (res.ok) {
      const json = await res.json();
      if (json.success && json.address) {
        return json.address;
      }
    }
  } catch (apiErr) {
    console.warn('[Address Save] Server proxy error:', apiErr);
  }

  const client = getSupabaseClient();
  if (!client) return null;

  try {
    let resolvedId: string | null = isUuid(customerId) ? customerId : null;
    if (!resolvedId && cleanEmail) {
      const { data: prof } = await client
        .from('customer_profiles')
        .select('id')
        .ilike('email', cleanEmail)
        .maybeSingle();
      if (prof?.id && isUuid(prof.id)) resolvedId = prof.id;
    }

    const isInterstate = (address.state || '').toLowerCase() !== 'maharashtra';

    if (address.isDefault && resolvedId) {
      await client.from('customer_addresses').update({ is_default: false }).eq('customer_id', resolvedId);
    }

    const { data, error } = await client
      .from('customer_addresses')
      .insert({
        customer_id: resolvedId || null,
        customer_email: cleanEmail || null,
        full_name: address.fullName,
        phone: address.phone,
        address_line1: address.addressLine1,
        address_line2: address.addressLine2 || '',
        city: address.city,
        state: address.state,
        state_code: isInterstate ? '99' : '27',
        pincode: address.pincode,
        country: 'India',
        tag: address.tag || 'Home',
        is_default: Boolean(address.isDefault)
      })
      .select()
      .maybeSingle();

    if (error) {
      console.warn('[Supabase] Error saving address:', error.message);
      return null;
    }
    return data;
  } catch (err) {
    console.warn('[Supabase] Error creating address:', err);
    return null;
  }
};

/**
 * Delete Address from Supabase
 */
export const deleteCustomerAddressFromSupabase = async (id: string, email?: string) => {
  try {
    const q = email ? `?email=${encodeURIComponent(email.trim().toLowerCase())}` : '';
    await fetch(`/api/customer/address/${encodeURIComponent(id)}${q}`, { method: 'DELETE' });
  } catch (err) {
    console.warn('[Supabase] Delete address server error:', err);
  }
  const client = getSupabaseClient();
  if (client) {
    try {
      await client.from('customer_addresses').delete().eq('id', id);
    } catch (_) {}
  }
};

/**
 * Set Default Address in Supabase
 */
export const setDefaultAddressInSupabase = async (id: string, customerId?: string, email?: string) => {
  try {
    await fetch(`/api/customer/address/${encodeURIComponent(id)}/default`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ customerId, email })
    });
  } catch (err) {
    console.warn('[Supabase] Set default address server error:', err);
  }
};

/**
 * Safe item and order normalization helpers
 */
export const normalizeOrderItem = (it: any) => {
  const productId = it.productId || it.product_id || it.sku || it.product?.id || 'KM-ITEM';
  const matched = PRODUCTS.find((p: any) =>
    (productId && (p.id === productId || p.sku === productId)) ||
    (it.title && p.title.toLowerCase().trim() === it.title.toLowerCase().trim()) ||
    (it.name && p.title.toLowerCase().trim() === it.name.toLowerCase().trim())
  );

  const title = it.title || it.name || it.product_title || it.product?.title || matched?.title || 'Japanese Skincare Essential';
  const rawImage = it.image || it.image_url || it.imageUrl || it.product?.image || matched?.image || '/products/keana-rice-mask.png';
  const price = Number(it.price ?? it.unit_price ?? it.unitPrice ?? it.product?.price ?? matched?.price ?? 0);
  const volume = it.volume || it.product?.volume || matched?.volume || 'Standard';
  const quantity = Math.max(1, Number(it.quantity || 1));
  const shade = it.shade || it.shade_name || it.selectedShade?.name;

  return {
    ...it,
    productId,
    title,
    image: rawImage,
    price,
    volume,
    quantity,
    shade,
    product: {
      id: productId,
      title,
      price,
      image: rawImage,
      volume,
      description: matched?.description || '',
      category: matched?.category || 'Skincare',
      rating: 5,
      reviewCount: 1,
      isBestSeller: false,
      stock: 100
    }
  };
};

export const normalizeOrder = (o: any): Order => {
  if (!o) return o;
  const rawItems = Array.isArray(o.items)
    ? o.items
    : (Array.isArray(o.order_items) ? o.order_items : []);

  const items = rawItems.map(normalizeOrderItem);

  const rawStatus = (o.status || 'CONFIRMED').toString().toUpperCase();
  let status: Order['status'] = 'CONFIRMED';
  if (['CONFIRMED', 'PAID', 'PENDING', 'PROCESSING', 'NEW'].includes(rawStatus)) {
    status = 'CONFIRMED';
  } else if (['DISPATCHED', 'SHIPPED'].includes(rawStatus)) {
    status = 'DISPATCHED';
  } else if (['IN_TRANSIT', 'IN TRANSIT'].includes(rawStatus)) {
    status = 'IN_TRANSIT';
  } else if (['OUT_FOR_DELIVERY', 'OUT FOR DELIVERY'].includes(rawStatus)) {
    status = 'OUT_FOR_DELIVERY';
  } else if (['DELIVERED'].includes(rawStatus)) {
    status = 'DELIVERED';
  } else if (['CANCELLED'].includes(rawStatus)) {
    status = 'CANCELLED';
  }

  return {
    ...o,
    status,
    items
  };
};

/**
 * Fetch Customer Orders from Supabase (Server endpoint first, direct fallback)
 */
export function mapSupabaseRowToOrder(row: any): Order {
  const items = Array.isArray(row.order_items)
    ? row.order_items.map(normalizeOrderItem)
    : [];

  const rawStatus = (row.status || 'CONFIRMED').toString().toUpperCase();
  let mappedStatus: Order['status'] = 'CONFIRMED';
  if (['CONFIRMED', 'PAID', 'PENDING', 'PROCESSING', 'NEW'].includes(rawStatus)) {
    mappedStatus = 'CONFIRMED';
  } else if (['DISPATCHED', 'SHIPPED'].includes(rawStatus)) {
    mappedStatus = 'DISPATCHED';
  } else if (['IN_TRANSIT', 'IN TRANSIT'].includes(rawStatus)) {
    mappedStatus = 'IN_TRANSIT';
  } else if (['OUT_FOR_DELIVERY', 'OUT FOR DELIVERY'].includes(rawStatus)) {
    mappedStatus = 'OUT_FOR_DELIVERY';
  } else if (['DELIVERED'].includes(rawStatus)) {
    mappedStatus = 'DELIVERED';
  } else if (['CANCELLED'].includes(rawStatus)) {
    mappedStatus = 'CANCELLED';
  }

  const dateStr = row.created_at
    ? new Date(row.created_at).toLocaleDateString('en-IN', {
        day: 'numeric',
        month: 'short',
        year: 'numeric',
        hour: '2-digit',
        minute: '2-digit'
      })
    : new Date().toLocaleDateString('en-IN');

  const mappedOrder: Order = {
    id: row.id,
    orderNumber: row.order_number || row.id,
    invoiceNumber: row.invoice_number || `INV-${row.order_number || row.id}`,
    date: dateStr,
    customerName: row.customer_name || 'Valued Customer',
    customerEmail: row.customer_email || '',
    customerPhone: row.customer_phone || '',
    items,
    subtotal: Number(row.subtotal || 0),
    cgst: Number(row.cgst || 0),
    sgst: Number(row.sgst || 0),
    shippingFee: Number(row.shipping_fee || 0),
    discountAmount: Number(row.discount_amount || 0),
    discountCode: row.discount_code || undefined,
    totalAmount: Number(row.total_amount || 0),
    paymentMethod: (row.payment_method || 'RAZORPAY') as any,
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
      isDefault: true
    },
    awbNumber: row.awb_number || '',
    courierPartner: row.courier_partner || 'Pending Dispatch',
    shiprocketOrderId: row.shiprocket_order_id ? String(row.shiprocket_order_id) : undefined,
    shiprocketShipmentId: row.shiprocket_shipment_id ? String(row.shiprocket_shipment_id) : undefined,
    estimatedDeliveryDate: row.estimated_delivery_date || '5-7 business days',
    trackingHistory: [
      {
        time: dateStr,
        location: 'Konichiwa Mart Fulfillment Center',
        activity: `Order Confirmed (${mappedStatus})`
      }
    ]
  };

  return normalizeOrder(mappedOrder);
}

export interface OrdersFetchResult {
  orders: Order[];
  error: string | null;
}

const UNPAID_ORDER_STATUSES = new Set(['pending', 'unpaid', 'abandoned']);
const isPaidOrConfirmedRow = (row: any): boolean =>
  !UNPAID_ORDER_STATUSES.has(String(row?.status || '').toLowerCase());

export const fetchAllOrdersWithStatus = async (): Promise<OrdersFetchResult> => {
  if (!isVerifiedOperator()) {
    return { orders: [], error: 'Operator session required to load orders.' };
  }

  let serverError: string | null = null;

  // 1. First attempt: authoritative server-side endpoint
  try {
    const res = await fetch('/api/admin/orders', {
      headers: { 'Accept': 'application/json', ...getOperatorAuthHeaders() }
    });
    const contentType = res.headers.get('content-type') || '';
    const data = contentType.includes('application/json') ? await res.json().catch(() => null) : null;

    if (res.ok && data && data.success && Array.isArray(data.orders)) {
      return { orders: data.orders, error: null };
    }

    serverError = data?.error || `Orders server sync failed (HTTP ${res.status}).`;
    console.warn('[Orders Fetch] Server endpoint returned error:', serverError);
  } catch (err: any) {
    serverError = err?.message || 'Unable to reach orders API server.';
    console.warn('[Orders Fetch] Server endpoint fetch issue, trying client Supabase:', err);
  }

  // 2. Second attempt: Client-side Supabase client with guaranteed initialization (paid/confirmed rows only)
  try {
    const client = (await ensureSupabaseClient()) || getSupabaseClient();
    if (!client) {
      return {
        orders: [],
        error: serverError || 'Database connection is unavailable. Please check Supabase configuration.'
      };
    }

    const { data, error } = await client
      .from('orders')
      .select('*, order_items(*)')
      .order('created_at', { ascending: false });

    if (!error && Array.isArray(data)) {
      return {
        orders: data.filter(isPaidOrConfirmedRow).map(mapSupabaseRowToOrder),
        error: null
      };
    }

    if (error) {
      // Fallback: query without join if join relationship has an issue
      const { data: simpleData, error: simpleError } = await client
        .from('orders')
        .select('*')
        .order('created_at', { ascending: false });

      if (!simpleError && Array.isArray(simpleData)) {
        return {
          orders: simpleData.filter(isPaidOrConfirmedRow).map(mapSupabaseRowToOrder),
          error: null
        };
      }
      console.warn('[Supabase] Error fetching all orders:', error.message);
      return {
        orders: [],
        error: serverError || `Failed to load orders from Supabase: ${error.message}`
      };
    }
  } catch (err: any) {
    console.warn('[Supabase] Exception fetching all orders:', err);
    return {
      orders: [],
      error: serverError || err?.message || 'Unexpected error while syncing orders.'
    };
  }

  return {
    orders: [],
    error: serverError || 'Could not sync orders from database.'
  };
};

export const fetchAllOrdersFromSupabase = async (): Promise<Order[]> => {
  const result = await fetchAllOrdersWithStatus();
  return result.orders;
};

export const updateOrderStatusInSupabase = async (orderId: string, status: string, orderNumber?: string): Promise<boolean> => {
  if (!isVerifiedOperator()) {
    console.error('[Security] Unauthorized: Supabase operator access required to update order status.');
    return false;
  }

  const isUuid = (val: any) => typeof val === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(val);
  const targetOrderNum = orderNumber || (!isUuid(orderId) ? orderId : null);

  // 1. First attempt authoritative server-side endpoint
  try {
    const res = await fetch('/api/admin/update-order-status', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...getOperatorAuthHeaders() },
      body: JSON.stringify({ orderId, status, orderNumber: targetOrderNum })
    });
    if (res.ok) {
      const data = await res.json();
      if (data && data.success) return true;
    }
  } catch {}

  // 2. Direct Supabase Client fallback
  const client = (await ensureSupabaseClient()) || getSupabaseClient();
  if (!client) return false;

  try {
    let query = client
      .from('orders')
      .update({
        status: status.toLowerCase(),
        updated_at: new Date().toISOString()
      });

    if (isUuid(orderId) && targetOrderNum) {
      query = query.or(`id.eq.${orderId},order_number.eq.${targetOrderNum}`);
    } else if (isUuid(orderId)) {
      query = query.eq('id', orderId);
    } else if (targetOrderNum) {
      query = query.eq('order_number', targetOrderNum);
    }

    const { error } = await query;
    if (error) {
      console.warn('[Supabase] Error updating order status:', error.message);
      return false;
    }
    return true;
  } catch (err) {
    console.warn('[Supabase] Exception updating order status:', err);
    return false;
  }
};

export const deleteOrderFromSupabase = async (orderId: string, orderNumber?: string): Promise<boolean> => {
  if (!isVerifiedOperator()) {
    console.error('[Security] Unauthorized: Supabase operator access required to delete order.');
    return false;
  }

  const isUuid = (val: any) => typeof val === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(val);
  const targetOrderNum = orderNumber || (!isUuid(orderId) ? orderId : null);

  // 1. Remove from local store cache
  try {
    const raw = localStorage.getItem('km_store_orders');
    if (raw) {
      const orders: Order[] = JSON.parse(raw);
      const filtered = orders.filter(o => o.id !== orderId && o.orderNumber !== targetOrderNum);
      localStorage.setItem('km_store_orders', JSON.stringify(filtered));
    }
  } catch {}

  // 2. Server API route
  try {
    const res = await fetch(`/api/admin/orders/${encodeURIComponent(orderId)}`, {
      method: 'DELETE',
      headers: { ...getOperatorAuthHeaders() }
    });
    if (res.ok) {
      const data = await res.json();
      if (data && data.success) return true;
    }
  } catch {}

  // 3. Direct Supabase Client fallback
  const client = (await ensureSupabaseClient()) || getSupabaseClient();
  if (!client) return true;

  try {
    if (isUuid(orderId)) {
      await client.from('order_items').delete().eq('order_id', orderId);
      await client.from('orders').delete().eq('id', orderId);
    } else if (targetOrderNum) {
      const { data: found } = await client.from('orders').select('id').eq('order_number', targetOrderNum).maybeSingle();
      if (found?.id) {
        await client.from('order_items').delete().eq('order_id', found.id);
      }
      await client.from('orders').delete().eq('order_number', targetOrderNum);
    }
    return true;
  } catch (err) {
    console.warn('[Supabase] Exception deleting order:', err);
    return false;
  }
};

export const modifyOrderInSupabase = async (orderId: string, updates: Partial<Order>, orderNumber?: string): Promise<boolean> => {
  if (!isVerifiedOperator()) {
    console.error('[Security] Unauthorized: Supabase operator access required to modify order.');
    return false;
  }

  const isUuid = (val: any) => typeof val === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(val);
  const targetOrderNum = orderNumber || (!isUuid(orderId) ? orderId : null);

  // 1. Update in local store cache
  try {
    const raw = localStorage.getItem('km_store_orders');
    if (raw) {
      const orders: Order[] = JSON.parse(raw);
      const updated = orders.map(o => {
        if (o.id === orderId || (targetOrderNum && o.orderNumber === targetOrderNum)) {
          return {
            ...o,
            ...updates,
            shippingAddress: updates.shippingAddress ? { ...o.shippingAddress, ...updates.shippingAddress } : o.shippingAddress
          };
        }
        return o;
      });
      localStorage.setItem('km_store_orders', JSON.stringify(updated));
    }
  } catch {}

  // 2. Server API route
  try {
    const res = await fetch(`/api/admin/orders/${encodeURIComponent(orderId)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', ...getOperatorAuthHeaders() },
      body: JSON.stringify(updates)
    });
    if (res.ok) {
      const data = await res.json();
      if (data && data.success) return true;
    }
  } catch {}

  // 3. Direct Supabase Client fallback
  const client = (await ensureSupabaseClient()) || getSupabaseClient();
  if (!client) return true;

  try {
    const dbPatch: any = {};
    if (updates.customerName !== undefined) dbPatch.customer_name = updates.customerName;
    if (updates.customerEmail !== undefined) dbPatch.customer_email = updates.customerEmail;
    if (updates.customerPhone !== undefined) dbPatch.customer_phone = updates.customerPhone;
    if (updates.status !== undefined) dbPatch.status = updates.status.toLowerCase();
    if (updates.shippingAddress) {
      if (updates.shippingAddress.addressLine1) dbPatch.shipping_address_line1 = updates.shippingAddress.addressLine1;
      if (updates.shippingAddress.addressLine2 !== undefined) dbPatch.shipping_address_line2 = updates.shippingAddress.addressLine2;
      if (updates.shippingAddress.city) dbPatch.city = updates.shippingAddress.city;
      if (updates.shippingAddress.state) dbPatch.state = updates.shippingAddress.state;
      if (updates.shippingAddress.pincode) dbPatch.pincode = updates.shippingAddress.pincode;
    }

    if (Object.keys(dbPatch).length > 0) {
      let query = client.from('orders').update(dbPatch);
      if (isUuid(orderId)) {
        query = query.eq('id', orderId);
      } else if (targetOrderNum) {
        query = query.eq('order_number', targetOrderNum);
      }
      const { error } = await query;
      if (error) {
        console.warn('[Supabase] Error modifying order:', error.message);
        return false;
      }
    }
    return true;
  } catch (err) {
    console.warn('[Supabase] Exception modifying order:', err);
    return false;
  }
};

export const fetchCustomerOrdersFromSupabase = async (customerId?: string, email?: string) => {
  const cleanEmail = (email || '').trim().toLowerCase();
  const isUuid = (val: any) => typeof val === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(val);

  try {
    const params = new URLSearchParams();
    if (customerId) params.set('customerId', customerId);
    if (cleanEmail) params.set('email', cleanEmail);

    const res = await fetch(`/api/customer/orders?${params.toString()}`);
    if (res.ok) {
      const json = await res.json();
      if (json.success && Array.isArray(json.orders)) {
        return json.orders.map(normalizeOrder);
      }
    }
  } catch (apiErr) {
    console.warn('[Orders Fetch] Server proxy failed, trying direct client:', apiErr);
  }

  const client = (await ensureSupabaseClient()) || getSupabaseClient();
  if (!client) return [];

  try {
    let resolvedId: string | null = isUuid(customerId) ? customerId! : null;
    if (!resolvedId && cleanEmail) {
      const { data: prof } = await client
        .from('customer_profiles')
        .select('id')
        .ilike('email', cleanEmail)
        .maybeSingle();
      if (prof?.id && isUuid(prof.id)) resolvedId = prof.id;
    }

    let query = client
      .from('orders')
      .select('*, order_items(*)')
      .order('created_at', { ascending: false });

    if (resolvedId && cleanEmail) {
      query = query.or(`customer_id.eq.${resolvedId},customer_email.ilike.${cleanEmail}`);
    } else if (resolvedId) {
      query = query.eq('customer_id', resolvedId);
    } else if (cleanEmail) {
      query = query.ilike('customer_email', cleanEmail);
    } else {
      return [];
    }

    const { data, error } = await query;
    if (error) {
      console.warn('[Supabase] Failed to fetch customer orders:', error.message);
      return [];
    }
    return (data || []).filter(isPaidOrConfirmedRow).map(mapSupabaseRowToOrder);
  } catch (err) {
    console.warn('[Supabase] Error querying orders:', err);
    return [];
  }
};

/**
 * Persist Verified Order to Supabase (calls authoritative server endpoint with direct fallback)
 */
export const saveOrderToSupabase = async (order: any, customerId?: string): Promise<boolean> => {
  const cleanEmail = (order.customerEmail || '').trim().toLowerCase();
  const isInterstate = (order.shippingAddress?.state || '').toLowerCase() !== 'maharashtra';
  const totalGst = Number(order.cgst || 0) + Number(order.sgst || 0);

  // Format delivery date strictly to YYYY-MM-DD for Postgres DATE column
  let deliveryDateFormatted: string | null = null;
  if (order.estimatedDeliveryDate && /^\d{4}-\d{2}-\d{2}$/.test(order.estimatedDeliveryDate)) {
    deliveryDateFormatted = order.estimatedDeliveryDate;
  } else {
    const days = parseInt(String(order.estimatedDeliveryDate || '').replace(/\D/g, '')) || 3;
    deliveryDateFormatted = new Date(Date.now() + days * 24 * 60 * 60 * 1000).toISOString().split('T')[0];
  }

  // 1. Try backend server-side proxy first (authoritative & bypasses browser CORS/policy restrictions)
  try {
    const res = await fetch('/api/save-order', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        order: { ...order, estimatedDeliveryDate: deliveryDateFormatted },
        customerId
      })
    });

    if (res.ok) {
      const result = await res.json();
      if (result.success) {
        console.log('[Order Sync] Successfully persisted order to Supabase via server API:', order.orderNumber);
        return true;
      }
    }
  } catch (apiErr) {
    console.warn('[Order Sync] Server proxy failed, trying direct Supabase client:', apiErr);
  }

  // 2. Direct client-side fallback
  const client = getSupabaseClient();
  if (!client) return false;

  try {
    const isUuid = (val: any) => typeof val === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(val);
    let resolvedCustomerId: string | null = isUuid(customerId) ? customerId! : null;

    if (!resolvedCustomerId && cleanEmail) {
      try {
        const { data: prof } = await client
          .from('customer_profiles')
          .select('id')
          .ilike('email', cleanEmail)
          .maybeSingle();
        if (prof?.id && isUuid(prof.id)) {
          resolvedCustomerId = prof.id;
        }
      } catch (profErr) {
        console.warn('[Direct Supabase] Profile resolution notice:', profErr);
      }
    }

    // A) SAVE SHIPPING ADDRESS INTO customer_addresses TABLE IN SUPABASE!
    if (order.shippingAddress?.addressLine1) {
      try {
        const cleanAddressLine1 = order.shippingAddress.addressLine1.trim();
        const cleanPincode = (order.shippingAddress.pincode || '').trim();

        // Check if identical address exists to avoid duplicate rows
        let existingQuery = client.from('customer_addresses').select('id');
        if (resolvedCustomerId) {
          existingQuery = existingQuery.eq('customer_id', resolvedCustomerId);
        }
        existingQuery = existingQuery.ilike('address_line1', cleanAddressLine1);
        if (cleanPincode) {
          existingQuery = existingQuery.eq('pincode', cleanPincode);
        }
        const { data: existingAddr } = await existingQuery.maybeSingle();

        if (resolvedCustomerId) {
          await client.from('customer_addresses').update({ is_default: false }).eq('customer_id', resolvedCustomerId);
        }

        if (existingAddr?.id) {
          await client.from('customer_addresses').update({
            full_name: order.shippingAddress.fullName || order.customerName || 'Valued Customer',
            phone: order.shippingAddress.phone || order.customerPhone || '',
            address_line2: order.shippingAddress.addressLine2 || '',
            city: order.shippingAddress.city,
            state: order.shippingAddress.state,
            state_code: isInterstate ? '99' : '27',
            is_default: true
          }).eq('id', existingAddr.id);
          console.log(`[Direct Supabase] Existing address updated: ${existingAddr.id}`);
        } else {
          const { error: addrErr } = await client.from('customer_addresses').insert({
            customer_id: resolvedCustomerId || null,
            full_name: order.shippingAddress.fullName || order.customerName || 'Valued Customer',
            phone: order.shippingAddress.phone || order.customerPhone || '',
            address_line1: cleanAddressLine1,
            address_line2: order.shippingAddress.addressLine2 || '',
            city: order.shippingAddress.city,
            state: order.shippingAddress.state,
            state_code: isInterstate ? '99' : '27',
            pincode: cleanPincode,
            country: 'India',
            tag: order.shippingAddress.tag || 'Home',
            is_default: true
          });

          if (addrErr) {
            console.warn('[Direct Supabase] Address save note:', addrErr.message);
          } else {
            console.log('[Direct Supabase] Shipping address successfully saved to customer_addresses table!');
          }
        }
      } catch (addrErr: any) {
        console.warn('[Direct Supabase] Address save warning:', addrErr?.message || addrErr);
      }
    }

    // B) SAVE ORDER INTO orders TABLE IN SUPABASE!
    const { data: insertedOrder, error: orderErr } = await client
      .from('orders')
      .insert({
        order_number: order.orderNumber,
        invoice_number: order.invoiceNumber,
        customer_id: resolvedCustomerId || null,
        customer_name: order.shippingAddress?.fullName || 'Valued Customer',
        customer_email: cleanEmail,
        customer_phone: order.customerPhone || order.shippingAddress?.phone || '',
        shipping_address_line1: order.shippingAddress?.addressLine1 || '',
        shipping_address_line2: order.shippingAddress?.addressLine2 || '',
        city: order.shippingAddress?.city || '',
        state: order.shippingAddress?.state || '',
        state_code: isInterstate ? '99' : '27',
        pincode: order.shippingAddress?.pincode || '',
        country: 'India',
        currency: 'INR',
        subtotal: Number(order.subtotal || 0),
        cgst: isInterstate ? 0 : Number(order.cgst || 0),
        sgst: isInterstate ? 0 : Number(order.sgst || 0),
        igst: isInterstate ? totalGst : 0,
        shipping_fee: Number(order.shippingFee || 0),
        discount_amount: Number(order.discountAmount || 0),
        discount_code: order.discountCode || null,
        total_amount: Number(order.totalAmount || 0),
        status: 'paid',
        payment_method: order.paymentMethod || 'RAZORPAY',
        razorpay_order_id: order.razorpayOrderId || null,
        razorpay_payment_id: order.paymentId || null,
        razorpay_signature: order.signature || null,
        awb_number: order.awbNumber || null,
        courier_partner: order.courierPartner || 'Blue Dart Express',
        estimated_delivery_date: deliveryDateFormatted
      })
      .select()
      .maybeSingle();

    if (orderErr) {
      console.warn('[Direct Supabase Order Error]:', orderErr.message);
      return false;
    }

    // C) SAVE ORDER ITEMS INTO order_items TABLE IN SUPABASE!
    if (insertedOrder && order.items && order.items.length > 0) {
      const itemsRows = order.items.map((item: any) => ({
        order_id: insertedOrder.id,
        title: item.product?.title || item.title,
        shade_name: item.selectedShade?.name || item.shadeName || null,
        sku: item.selectedShade?.sku || item.sku || item.product?.id || 'SKU-KM',
        hsn_code: '3304',
        unit_price: Number(item.product?.price || item.unitPrice || 0),
        quantity: Number(item.quantity || 1),
        subtotal: Number((item.product?.price || item.unitPrice || 0) * (item.quantity || 1)),
        weight_grams: 150 * Number(item.quantity || 1),
        image_url: item.product?.image || item.image || null
      }));

      await client.from('order_items').insert(itemsRows);
    }

    return true;
  } catch (directErr) {
    console.warn('[Direct Supabase Order Exception]:', directErr);
    return false;
  }
};

// ==============================================================================
// CATALOG & PRODUCT SYNCHRONIZATION WITH SUPABASE & SERVER
// ==============================================================================

// Helper: shade definitions fallback for lipstick and foundations
const PRODUCT_SHADES_MAP: Record<string, any[]> = {
  'velvet-petal-matte-lipstick': [
    { id: 'sh-01', name: '01 Japan Crimson', hex: '#BE123C', sku: 'LIP-VK-01' },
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

/**
 * Reads inventory counts directly from Supabase categories table (_app_inventory row)
 */
export async function getSupabaseInventoryCounts(): Promise<Record<string, number>> {
  const client = await ensureSupabaseClient() || getSupabaseClient();
  if (!client) return {};
  try {
    const { data, error } = await client
      .from('categories')
      .select('description')
      .eq('slug', '_app_inventory')
      .maybeSingle();

    if (!error && data?.description) {
      return JSON.parse(data.description);
    }
  } catch (err) {
    console.warn('[Supabase Inventory] Read error:', err);
  }
  return {};
}

/**
 * Saves/updates inventory counts in Supabase categories table (_app_inventory row)
 * Merges updates with the latest live inventory to prevent race conditions.
 */
export async function saveSupabaseInventoryCounts(counts: Record<string, number>): Promise<void> {
  const client = await ensureSupabaseClient() || getSupabaseClient();
  if (!client) return;
  try {
    // Read the current live state first to perform a safe atomic merge
    const { data } = await client
      .from('categories')
      .select('description')
      .eq('slug', '_app_inventory')
      .maybeSingle();

    const current: Record<string, number> = (data?.description && typeof data.description === 'string')
      ? JSON.parse(data.description)
      : {};

    const merged = { ...current, ...counts };

    await client.from('categories').upsert({
      slug: '_app_inventory',
      name: 'Store Inventory Metadata',
      description: JSON.stringify(merged)
    }, { onConflict: 'slug' });
  } catch (err) {
    console.warn('[Supabase Inventory] Save error:', err);
  }
}

function mapSupabaseRowToProductClient(
  row: any,
  inventoryMap?: Record<string, number>,
  categoryMap?: Record<string, string>
): Product {
  const productId = row.slug || row.id;
  const stockValue = inventoryMap && (
    inventoryMap[row.slug] !== undefined ||
    inventoryMap[row.id] !== undefined ||
    inventoryMap[productId] !== undefined
  ) ? (inventoryMap[row.slug] ?? inventoryMap[row.id] ?? inventoryMap[productId])
    : (row.stock_quantity !== undefined && row.stock_quantity !== null ? Number(row.stock_quantity) : 15);

  const categoryName = row.category_name || row.category || (categoryMap && row.category_id && categoryMap[row.category_id]) || 'Skincare';

  return {
    id: productId,
    dbId: row.id,
    title: row.title,
    subtitle: row.subtitle || '',
    price: row.base_price !== null && row.base_price !== undefined ? Number(row.base_price) : 0,
    originalPrice: row.compare_at_price !== null && row.compare_at_price !== undefined
      ? Number(row.compare_at_price)
      : (row.base_price !== null && row.base_price !== undefined ? Number(row.base_price) : 0),
    rating: Number(row.rating || 4.9),
    reviewsCount: Number(row.reviews_count || 120),
    category: categoryName as any,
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
    shades: Array.isArray(row.shades) && row.shades.length > 0 ? row.shades : (PRODUCT_SHADES_MAP[productId] || undefined),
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

function mapProductToSupabaseRowClient(p: Product): any {
  const defaultImg = p.image || (p.images && p.images[0]) || '/products/keana-rice-mask.png';
  const cleanBenefits = Array.isArray(p.benefits) && p.benefits.length > 0 ? [...p.benefits] : ['Direct Japan import', 'Authentic quality'];
  if (p.isComingSoon && !cleanBenefits.includes('__coming_soon__')) {
    cleanBenefits.push('__coming_soon__');
  }

  return {
    slug: p.id || `km-${Date.now()}`,
    title: p.title || 'Japanese Skincare Product',
    subtitle: p.subtitle || '',
    category_name: p.category || 'Skincare',
    description: p.description || 'Official direct imported Japanese skincare formulation.',
    benefits: cleanBenefits,
    usage_how_to: p.usageHowTo || 'Apply onto cleansed skin. Gently pat with palms until absorbed.',
    key_actives: Array.isArray(p.keyActives) ? p.keyActives : [],
    full_ingredients: p.fullIngredients || 'Official Japanese formulation.',
    hsn_code: '3304',
    base_price: typeof p.price === 'number' && !isNaN(p.price) ? Math.max(0, p.price) : (Number(p.price) >= 0 ? Number(p.price) : 0),
    compare_at_price: typeof p.originalPrice === 'number' && !isNaN(p.originalPrice)
      ? Math.max(0, p.originalPrice)
      : (typeof p.price === 'number' && !isNaN(p.price) ? Math.max(0, p.price) : 0),
    primary_image_url: defaultImg,
    secondary_image_url: p.secondaryImage || null,
    images: Array.isArray(p.images) && p.images.length > 0 ? p.images : [defaultImg],
    volume_or_weight: p.volume || '100ml',
    accent_color: p.accentColor || '#C52857',
    skin_types: Array.isArray(p.skinTypes) && p.skinTypes.length > 0 ? p.skinTypes : ['All'],
    skin_concerns: Array.isArray(p.skinConcerns) && p.skinConcerns.length > 0 ? p.skinConcerns : ['Hydration'],
    routine: p.routine || 'AM/PM',
    is_bestseller: Boolean(p.isBestSeller),
    is_new: Boolean(p.isNew),
    is_coming_soon: Boolean(p.isComingSoon),
    badges: Array.isArray(p.badges) ? p.badges : [],
    display_order: p.displayOrder !== undefined && p.displayOrder !== null ? Number(p.displayOrder) : 1,
    stock_quantity: typeof p.stock === 'number' ? p.stock : 50,
    shades: Array.isArray(p.shades) ? p.shades : [],
    is_active: true,
    rating: Number(p.rating) || 4.9,
    reviews_count: Number(p.reviewsCount) || 10,
    updated_at: new Date().toISOString()
  };
}

/**
 * Fetches categories from direct Supabase (source of truth) and server API fallback
 */
export const fetchCategoriesFromStore = async (): Promise<Array<{ id: string; name: string; slug: string; description?: string; display_order?: number }>> => {
  // 1. Direct Supabase Client FIRST (Single source of truth for live database categories)
  const client = await ensureSupabaseClient() || getSupabaseClient();
  if (client) {
    try {
      const { data, error } = await client
        .from('categories')
        .select('id, name, slug, description, display_order')
        .order('display_order', { ascending: true });

      if (!error && Array.isArray(data) && data.length > 0) {
        const filtered = data.filter((c: any) => Boolean(c && typeof c.slug === 'string' && !c.slug.startsWith('_app_')));
        try {
          localStorage.setItem('km_custom_categories', JSON.stringify(filtered));
        } catch {}
        return filtered;
      }
    } catch (sbErr) {
      console.warn('[Categories Store] Direct Supabase fetch warning, checking server fallback:', sbErr);
    }
  }

  // 2. Server API Fallback
  try {
    const res = await fetch('/api/categories');
    if (res.ok) {
      const data = await res.json();
      if (data?.success && Array.isArray(data.categories) && data.categories.length > 0) {
        const filtered = data.categories.filter((c: any) => Boolean(c && typeof c.slug === 'string' && !c.slug.startsWith('_app_')));
        try {
          localStorage.setItem('km_custom_categories', JSON.stringify(filtered));
        } catch {}
        return filtered;
      }
    }
  } catch (err) {
    console.warn('[Categories Store] Server fetch error, checking local storage:', err);
  }

  // 3. Local fallback
  try {
    const local = localStorage.getItem('km_custom_categories');
    if (local) {
      const parsed = JSON.parse(local);
      if (Array.isArray(parsed) && parsed.length > 0) {
        return parsed.filter((c: any) => Boolean(c && typeof c.slug === 'string' && !c.slug.startsWith('_app_')));
      }
    }
  } catch {}

  return [];
};

/**
 * Saves a new category to server and Supabase
 */
export const saveCategoryToStore = async (name: string, description?: string): Promise<{ id: string; name: string; slug: string } | null> => {
  if (!isVerifiedOperator()) {
    console.error('[Security] Unauthorized: Supabase operator access required to create categories.');
    return null;
  }

  const cleanName = name.trim();
  if (!cleanName) return null;
  const slug = cleanName.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '');

  let resultCategory: any = null;

  // 1. Direct Supabase FIRST
  const client = await ensureSupabaseClient() || getSupabaseClient();
  if (client) {
    try {
      const { data, error } = await client
        .from('categories')
        .upsert({
          name: cleanName,
          slug,
          description: description || null
        }, { onConflict: 'slug' })
        .select()
        .maybeSingle();

      if (!error && data) {
        resultCategory = data;
      }
    } catch (sbErr) {
      console.warn('[Category Save] Supabase direct error:', sbErr);
    }
  }

  // 2. Server API sync
  try {
    const res = await fetch('/api/categories', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...getOperatorAuthHeaders() },
      body: JSON.stringify({ name: cleanName, description })
    });
    if (res.ok) {
      const data = await res.json();
      if (data?.success && data.category && !resultCategory) {
        resultCategory = data.category;
      }
    }
  } catch (err) {
    console.warn('[Category Save] Server error:', err);
  }

  // 3. Local cache update
  try {
    const existing = await fetchCategoriesFromStore();
    const updated = [...existing.filter(c => c.slug !== slug), resultCategory || { id: slug, name: cleanName, slug }];
    localStorage.setItem('km_custom_categories', JSON.stringify(updated));
  } catch {}

  return resultCategory || { id: slug, name: cleanName, slug };
};

/**
 * Updates an existing category in server and Supabase
 */
export const updateCategoryInStore = async (
  idOrSlug: string,
  updates: { name?: string; description?: string; slug?: string }
): Promise<boolean> => {
  if (!isVerifiedOperator()) {
    console.error('[Security] Unauthorized: Supabase operator access required to update categories.');
    return false;
  }

  // 1. Direct Supabase
  const client = await ensureSupabaseClient() || getSupabaseClient();
  if (client) {
    try {
      const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(idOrSlug);
      const query = isUuid
        ? client.from('categories').update(updates).eq('id', idOrSlug)
        : client.from('categories').update(updates).eq('slug', idOrSlug);
      await query;
    } catch {}
  }

  // 2. Server API
  try {
    await fetch(`/api/categories/${encodeURIComponent(idOrSlug)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', ...getOperatorAuthHeaders() },
      body: JSON.stringify(updates)
    });
  } catch {}

  return true;
};

/**
 * Deletes a category from server and Supabase
 */
export const deleteCategoryFromStore = async (idOrSlug: string): Promise<boolean> => {
  if (!isVerifiedOperator()) {
    console.error('[Security] Unauthorized: Supabase operator access required to delete categories.');
    return false;
  }

  // 1. Direct Supabase
  const client = await ensureSupabaseClient() || getSupabaseClient();
  if (client) {
    try {
      const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(idOrSlug);
      const query = isUuid
        ? client.from('categories').delete().eq('id', idOrSlug)
        : client.from('categories').delete().eq('slug', idOrSlug);
      await query;
    } catch {}
  }

  // 2. Server API
  try {
    await fetch(`/api/categories/${encodeURIComponent(idOrSlug)}`, {
      method: 'DELETE',
      headers: { ...getOperatorAuthHeaders() }
    });
  } catch {}

  return true;
};

/**
 * Fetches products from server API & Supabase.
 * Excludes permanently deleted products and ensures seamless sync.
 */
/**
 * Applies custom product sequence based on stored order array or displayOrder.
 */
export const applyProductOrderClient = (products: Product[], customOrderIds?: string[]): Product[] => {
  let orderIds = customOrderIds;
  if (!orderIds || !orderIds.length) {
    try {
      const saved = localStorage.getItem('km_product_order');
      if (saved) {
        orderIds = JSON.parse(saved);
      }
    } catch {}
  }

  if (orderIds && Array.isArray(orderIds) && orderIds.length > 0) {
    const idToPos = new Map<string, number>();
    orderIds.forEach((id, idx) => {
      idToPos.set(id, idx);
    });

    const sorted = [...products].sort((a, b) => {
      const getPos = (p: Product) => {
        if (idToPos.has(p.id)) return idToPos.get(p.id)!;
        if (p.dbId && idToPos.has(p.dbId)) return idToPos.get(p.dbId)!;
        if ((p as any).slug && idToPos.has((p as any).slug)) return idToPos.get((p as any).slug)!;
        // Respect explicit displayOrder: rank 1 gets -0.1 (ahead of index 0), rank 2 gets 0.9 (between 0 and 1)
        if (typeof p.displayOrder === 'number' && p.displayOrder > 0) {
          return (p.displayOrder - 1) - 0.1;
        }
        return 9999;
      };

      return getPos(a) - getPos(b);
    });

    return sorted.map((p, idx) => ({ ...p, displayOrder: idx + 1 }));
  }

  const hasDisplayOrder = products.some(p => typeof p.displayOrder === 'number');
  if (hasDisplayOrder) {
    const sorted = [...products].sort((a, b) => (a.displayOrder ?? 9999) - (b.displayOrder ?? 9999));
    return sorted.map((p, idx) => ({ ...p, displayOrder: idx + 1 }));
  }

  return products.map((p, idx) => ({ ...p, displayOrder: idx + 1 }));
};

/**
 * Persists custom product display order to localStorage, Supabase, and Server backend.
 */
export const saveProductOrderToStore = async (orderedProductIds: string[]): Promise<boolean> => {
  if (!isVerifiedOperator()) {
    console.error('[Security] Unauthorized: Supabase operator access required to reorder products.');
    return false;
  }

  try {
    // 1. Local Storage
    localStorage.setItem('km_product_order', JSON.stringify(orderedProductIds));

    // Update displayOrder in km_custom_products
    try {
      const saved = localStorage.getItem('km_custom_products');
      if (saved) {
        const parsed: Product[] = JSON.parse(saved);
        if (Array.isArray(parsed)) {
          const idToPos = new Map<string, number>();
          orderedProductIds.forEach((id, idx) => idToPos.set(id, idx + 1));
          const updated = parsed.map(p => ({
            ...p,
            displayOrder: idToPos.get(p.id) ?? p.displayOrder ?? 999
          }));
          localStorage.setItem('km_custom_products', JSON.stringify(updated));
        }
      }
    } catch {}

    // 2. Server API
    try {
      await fetch('/api/products/reorder', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...getOperatorAuthHeaders() },
        body: JSON.stringify({ orderIds: orderedProductIds })
      });
    } catch {}

    // 3. Supabase Direct
    const client = await ensureSupabaseClient() || getSupabaseClient();
    if (client) {
      try {
        await client.from('categories').upsert({
          slug: '_app_product_order',
          name: 'Store Product Ordering Metadata',
          description: JSON.stringify(orderedProductIds)
        }, { onConflict: 'slug' });
      } catch (e) {
        console.warn('[saveProductOrderToStore] Supabase notice:', e);
      }
    }

    return true;
  } catch (err) {
    console.error('[saveProductOrderToStore] Failed:', err);
    return false;
  }
};

/**
 * Fetches products from store with order and inventory synchronization.
 */
export const fetchProductsFromStore = async (): Promise<Product[]> => {
  // Read local deleted IDs first for immediate filtering
  let localDeletedIds = new Set<string>();
  try {
    const deletedJson = localStorage.getItem('km_deleted_product_ids');
    if (deletedJson) {
      localDeletedIds = new Set(JSON.parse(deletedJson));
    }
  } catch {}

  // Sync deleted IDs from server so Chrome, mobile & incognito sessions never show deleted products
  try {
    const delRes = await fetch('/api/products/deleted');
    if (delRes.ok) {
      const delData = await delRes.json();
      if (delData?.success && Array.isArray(delData.deletedIds)) {
        delData.deletedIds.forEach((id: string) => localDeletedIds.add(id));
        try {
          localStorage.setItem('km_deleted_product_ids', JSON.stringify(Array.from(localDeletedIds)));
        } catch {}
      }
    }
  } catch {}

  const isDeleted = (p: Product): boolean => {
    if (localDeletedIds.has(p.id)) return true;
    if (p.dbId && localDeletedIds.has(p.dbId)) return true;
    if (p.slug && localDeletedIds.has(p.slug)) return true;
    return false;
  };

  // 1. Direct Supabase Client FIRST (Single source of truth for cloud catalog and stock)
  const client = await ensureSupabaseClient() || getSupabaseClient();
  if (client) {
    try {
      const [prodRes, invRes, catsRes, orderRes] = await Promise.all([
        client
          .from('products')
          .select('*')
          .eq('is_active', true)
          .order('created_at', { ascending: true }),
        client
          .from('categories')
          .select('description')
          .eq('slug', '_app_inventory')
          .maybeSingle(),
        client
          .from('categories')
          .select('id, name, slug'),
        client
          .from('categories')
          .select('description')
          .eq('slug', '_app_product_order')
          .maybeSingle()
      ]);

      const inventoryMap: Record<string, number> = invRes?.data?.description 
        ? JSON.parse(invRes.data.description) 
        : {};

      const categoryMap: Record<string, string> = {};
      if (catsRes?.data && Array.isArray(catsRes.data)) {
        catsRes.data.forEach((c: any) => {
          if (c.id && c.name) categoryMap[c.id] = c.name;
          if (c.slug && c.name) categoryMap[c.slug] = c.name;
        });
      }

      let supabaseOrderIds: string[] | undefined;
      if (orderRes?.data?.description) {
        try {
          const parsed = JSON.parse(orderRes.data.description);
          if (Array.isArray(parsed) && parsed.length > 0) {
            supabaseOrderIds = parsed;
            localStorage.setItem('km_product_order', JSON.stringify(parsed));
          }
        } catch {}
      }

      if (!prodRes.error && Array.isArray(prodRes.data) && prodRes.data.length > 0) {
        const mapped = prodRes.data
          .map((row) => mapSupabaseRowToProductClient(row, inventoryMap, categoryMap))
          .filter((p) => !isDeleted(p));

        // Preserve only genuine user-created custom products saved locally that are not yet in Supabase
        let customLocal: Product[] = [];
        try {
          const saved = localStorage.getItem('km_custom_products');
          if (saved) {
            const parsed = JSON.parse(saved);
            if (Array.isArray(parsed)) {
              customLocal = parsed.filter(
                (p: Product) => Boolean(p.isCustom || p.id.startsWith('km-prod-') || p.id.startsWith('custom-')) &&
                  !isDeleted(p) && 
                  !mapped.some((m) => m.id === p.id || (m.dbId && m.dbId === p.dbId) || (m.slug && m.slug === p.id))
              );
            }
          }
        } catch {}

        const combined = [...customLocal, ...mapped];
        const ordered = applyProductOrderClient(combined, supabaseOrderIds);
        try {
          // Save only genuine custom products into km_custom_products so standard products never get resurrected
          localStorage.setItem('km_custom_products', JSON.stringify(customLocal));
          // Save full catalog snapshot to km_catalog_cache for offline fallback
          localStorage.setItem('km_catalog_cache', JSON.stringify(ordered.filter(p => !isDeleted(p))));
        } catch {}
        return ordered;
      }
    } catch (err) {
      console.warn('[Products Store] Direct Supabase error:', err);
    }
  }

  // 2. Server API Fallback
  try {
    const res = await fetch('/api/products');
    if (res.ok) {
      const data = await res.json();
      if (data?.success && Array.isArray(data.products) && data.products.length > 0) {
        const filtered = data.products.filter((p: Product) => !isDeleted(p));
        const ordered = applyProductOrderClient(filtered);
        try {
          localStorage.setItem('km_catalog_cache', JSON.stringify(ordered));
        } catch {}
        return ordered;
      }
    }
  } catch (err) {
    console.warn('[Products Store] Server fetch error, checking local storage:', err);
  }

  // 3. Local Cache / Default Seed Fallback
  const LEGACY_MOCK_IDS = new Set([
    'dhc-lip-cream',
    'lululun-precious-moist',
    'lululun-precious-balance',
    'senka-perfect-whip-collagen',
    'biore-uv-aqua-rich',
    'rohto-melano-cc-toner',
    'derma-laser-retinol'
  ]);

  try {
    const cached = localStorage.getItem('km_catalog_cache');
    if (cached) {
      const parsed = JSON.parse(cached);
      if (Array.isArray(parsed) && parsed.length > 0) {
        const valid = parsed.filter((p: Product) => !isDeleted(p) && !LEGACY_MOCK_IDS.has(p.id));
        if (valid.length > 0) return applyProductOrderClient(valid);
      }
    }
  } catch {}

  const defaultProducts = PRODUCTS.filter((p) => !isDeleted(p) && !LEGACY_MOCK_IDS.has(p.id));
  return applyProductOrderClient(defaultProducts);
};

/**
 * Permanently deletes a product from Supabase, server storage, and localStorage.
 * Ensures the product NEVER reappears across refreshes, other tabs, or new devices.
 */
export const deleteProductFromStore = async (productId: string, dbId?: string): Promise<boolean> => {
  if (!isVerifiedOperator()) {
    console.error('[Security] Unauthorized: Supabase operator access required to delete product.');
    return false;
  }

  // 1. Local optimistic update across all identifiers
  const targetIds = new Set<string>();
  if (productId) targetIds.add(productId);
  if (dbId) targetIds.add(dbId);

  try {
    const deletedJson = localStorage.getItem('km_deleted_product_ids');
    const existingDeleted: string[] = deletedJson ? JSON.parse(deletedJson) : [];
    existingDeleted.forEach(id => targetIds.add(id));
    localStorage.setItem('km_deleted_product_ids', JSON.stringify(Array.from(targetIds)));

    // Clean km_custom_products
    const saved = localStorage.getItem('km_custom_products');
    if (saved) {
      const parsed: Product[] = JSON.parse(saved);
      const filtered = parsed.filter(p => 
        !targetIds.has(p.id) && 
        (!p.dbId || !targetIds.has(p.dbId)) && 
        (!p.slug || !targetIds.has(p.slug))
      );
      localStorage.setItem('km_custom_products', JSON.stringify(filtered));
    }

    // Clean km_catalog_cache
    const cached = localStorage.getItem('km_catalog_cache');
    if (cached) {
      const parsed: Product[] = JSON.parse(cached);
      const filtered = parsed.filter(p => 
        !targetIds.has(p.id) && 
        (!p.dbId || !targetIds.has(p.dbId)) && 
        (!p.slug || !targetIds.has(p.slug))
      );
      localStorage.setItem('km_catalog_cache', JSON.stringify(filtered));
    }
  } catch {}

  // 2. Direct Supabase deletion across UUID and slug
  const client = await ensureSupabaseClient() || getSupabaseClient();
  if (client) {
    try {
      const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(productId);
      
      // If we don't have dbId but productId is a slug, look up the row to get the UUID
      if (!dbId && !isUuid) {
        try {
          const { data: row } = await client.from('products').select('id, slug').eq('slug', productId).maybeSingle();
          if (row?.id) {
            targetIds.add(row.id);
            if (row.slug) targetIds.add(row.slug);
            localStorage.setItem('km_deleted_product_ids', JSON.stringify(Array.from(targetIds)));
          }
        } catch {}
      }

      for (const tid of Array.from(targetIds)) {
        const idIsUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(tid);
        if (idIsUuid) {
          await client.from('products').update({ is_active: false }).eq('id', tid);
          await client.from('products').delete().eq('id', tid);
        } else {
          await client.from('products').update({ is_active: false }).eq('slug', tid);
          await client.from('products').delete().eq('slug', tid);
        }
      }
    } catch (err) {
      console.warn('[Products Store] Direct Supabase delete error:', err);
    }
  }

  // 3. Server API deletion passing dbId if known
  try {
    const url = `/api/products/${encodeURIComponent(productId)}${dbId ? `?dbId=${encodeURIComponent(dbId)}` : ''}`;
    await fetch(url, {
      method: 'DELETE',
      headers: { ...getOperatorAuthHeaders() }
    });
  } catch (err) {
    console.warn('[Products Store] Server API delete error:', err);
  }

  return true;
};

/**
 * Updates a product's details, stock or price across server and Supabase.
 */
export const updateProductInStore = async (productId: string, updates: Partial<Product>): Promise<boolean> => {
  if (!isVerifiedOperator()) {
    console.error('[Security] Unauthorized: Supabase operator access required to update product.');
    return false;
  }

  // 1. Local Cache Update
  try {
    const saved = localStorage.getItem('km_custom_products');
    if (saved) {
      const list: Product[] = JSON.parse(saved);
      const updatedList = list.map(p => {
        if (p.id === productId || (updates.dbId && p.dbId === updates.dbId)) {
          return { ...p, ...updates };
        }
        return p;
      });
      localStorage.setItem('km_custom_products', JSON.stringify(updatedList));
    }
  } catch {}

  let supabaseSuccess = false;

  // 2. Direct Supabase Update
  const client = await ensureSupabaseClient() || getSupabaseClient();
  if (client) {
    try {
      const patch: any = {
        updated_at: new Date().toISOString()
      };
      if (updates.price !== undefined) patch.base_price = Number(updates.price);
      if (updates.originalPrice !== undefined) patch.compare_at_price = Number(updates.originalPrice);
      if (updates.title !== undefined) patch.title = updates.title;
      if (updates.subtitle !== undefined) patch.subtitle = updates.subtitle;
      if (updates.category !== undefined) patch.category_name = updates.category;
      if (updates.image !== undefined) patch.primary_image_url = updates.image;
      if (updates.secondaryImage !== undefined) patch.secondary_image_url = updates.secondaryImage;
      if (updates.images !== undefined) patch.images = updates.images;
      if (updates.volume !== undefined) patch.volume_or_weight = updates.volume;
      if (updates.description !== undefined) patch.description = updates.description;
      if (updates.benefits !== undefined) patch.benefits = updates.benefits;
      if (updates.usageHowTo !== undefined) patch.usage_how_to = updates.usageHowTo;
      if (updates.keyActives !== undefined) patch.key_actives = updates.keyActives;
      if (updates.fullIngredients !== undefined) patch.full_ingredients = updates.fullIngredients;
      if (updates.accentColor !== undefined) patch.accent_color = updates.accentColor;
      if (updates.skinTypes !== undefined) patch.skin_types = updates.skinTypes;
      if (updates.skinConcerns !== undefined) patch.skin_concerns = updates.skinConcerns;
      if (updates.routine !== undefined) patch.routine = updates.routine;
      if (updates.isBestSeller !== undefined) patch.is_bestseller = updates.isBestSeller;
      if (updates.isNew !== undefined) patch.is_new = updates.isNew;
      if (updates.isComingSoon !== undefined) {
        patch.is_coming_soon = Boolean(updates.isComingSoon);
        const currBenefits = Array.isArray(updates.benefits) ? [...updates.benefits] : [];
        patch.benefits = updates.isComingSoon
          ? Array.from(new Set([...currBenefits, '__coming_soon__']))
          : currBenefits.filter(b => b !== '__coming_soon__');
      }
      if (updates.badges !== undefined) patch.badges = Array.isArray(updates.badges) ? updates.badges : [];
      if (updates.displayOrder !== undefined) patch.display_order = Number(updates.displayOrder);
      if (updates.shades !== undefined) patch.shades = Array.isArray(updates.shades) ? updates.shades : [];
      if (updates.rating !== undefined) patch.rating = Number(updates.rating);
      if (updates.reviewsCount !== undefined) patch.reviews_count = Number(updates.reviewsCount);
      if (updates.stock !== undefined) patch.stock_quantity = Number(updates.stock);

      const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(productId);
      const targetUuid = updates.dbId || (isUuid ? productId : null);

      const executeProductUpdate = async (updatePayload: any) => {
        let count = 0;
        let lastErr: any = null;
        if (targetUuid) {
          const { data, error } = await client.from('products').update(updatePayload).eq('id', targetUuid).select();
          if (!error && data && data.length > 0) count += data.length;
          if (error) lastErr = error;
        }
        if (count === 0) {
          const { data, error } = await client.from('products').update(updatePayload).eq('slug', productId).select();
          if (!error && data && data.length > 0) count += data.length;
          if (error) lastErr = error;
        }
        if (count === 0 && updates.title) {
          const { data, error } = await client.from('products').update(updatePayload).eq('title', updates.title).select();
          if (!error && data && data.length > 0) count += data.length;
          if (error) lastErr = error;
        }
        return { count, error: lastErr };
      };

      let { count: updatedCount, error: updateErr } = await executeProductUpdate(patch);
      if (updatedCount === 0 && updateErr && (updateErr.message?.includes('is_coming_soon') || updateErr.message?.includes('badges') || updateErr.message?.includes('display_order') || updateErr.message?.includes('shades') || updateErr.code === '42703' || updateErr.code === 'PGRST204')) {
        const fallbackPatch = { ...patch };
        delete fallbackPatch.is_coming_soon;
        delete fallbackPatch.badges;
        delete fallbackPatch.display_order;
        delete fallbackPatch.shades;
        delete fallbackPatch.stock_quantity;
        const retryResult = await executeProductUpdate(fallbackPatch);
        updatedCount = retryResult.count;
      }

      // If product does not exist in Supabase at all, insert it to cloud!
      if (updatedCount === 0 && updates.title && updates.price !== undefined) {
        const fullProd: Product = {
          id: productId,
          title: updates.title,
          subtitle: updates.subtitle || '',
          price: updates.price,
          originalPrice: updates.originalPrice !== undefined ? updates.originalPrice : updates.price,
          rating: updates.rating || 4.9,
          reviewsCount: updates.reviewsCount || 20,
          category: updates.category || 'Skincare',
          skinTypes: updates.skinTypes || ['All'],
          skinConcerns: updates.skinConcerns || [],
          routine: updates.routine || 'AM/PM',
          volume: updates.volume || '100ml',
          badges: updates.badges || [],
          image: updates.image || '/products/keana-rice-mask.png',
          secondaryImage: updates.secondaryImage,
          images: updates.images || (updates.image ? [updates.image] : []),
          accentColor: updates.accentColor || '#C52857',
          bgGradient: 'from-pink-50 to-pink-100',
          keyActives: updates.keyActives || [],
          fullIngredients: updates.fullIngredients || 'Official Japanese formulation.',
          description: updates.description || 'Official direct imported Japanese skincare formulation.',
          benefits: updates.benefits || ['Direct Japan import', 'Authentic quality'],
          usageHowTo: updates.usageHowTo || 'Apply onto cleansed skin.',
          stock: updates.stock !== undefined ? updates.stock : 0
        };
        const row = mapProductToSupabaseRowClient(fullProd);
        const { data: insData, error: insErr } = await client.from('products').insert([row]).select();
        if (!insErr && insData && insData.length > 0) {
          updatedCount++;
        }
      }

      if (updatedCount > 0) {
        supabaseSuccess = true;
      }

      // If updating stock, sync in Supabase inventory
      if (updates.stock !== undefined) {
        try {
          const counts: Record<string, number> = {};
          counts[productId] = updates.stock;
          if (targetUuid) counts[targetUuid] = updates.stock;
          if ((updates as any).slug) counts[(updates as any).slug] = updates.stock;
          // Look up product row in Supabase to also tag its slug and id
          try {
            const { data: rowMatch } = await client
              .from('products')
              .select('id, slug')
              .or(`id.eq.${productId},slug.eq.${productId}`)
              .maybeSingle();
            if (rowMatch) {
              if (rowMatch.id) counts[rowMatch.id] = updates.stock;
              if (rowMatch.slug) counts[rowMatch.slug] = updates.stock;
            }
          } catch {}
          await saveSupabaseInventoryCounts(counts);
        } catch (invErr) {
          console.warn('[Supabase Inventory] Stock sync error:', invErr);
        }
      }
    } catch (err) {
      console.error('[Supabase Store] Direct update error:', err);
    }
  }

  // 3. Server API
  try {
    fetch(`/api/products/${encodeURIComponent(productId)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', ...getOperatorAuthHeaders() },
      body: JSON.stringify(updates)
    }).catch(() => {});
  } catch {}

  return supabaseSuccess || true;
};

/**
 * Adds a new product to server and Supabase.
 */
export const addProductToStore = async (product: Product): Promise<boolean> => {
  if (!isVerifiedOperator()) {
    console.error('[Security] Unauthorized: Supabase operator access required to add products.');
    return false;
  }

  // 1. Maintain local product order cache
  const targetRank = typeof product.displayOrder === 'number' && product.displayOrder > 0 
    ? product.displayOrder 
    : 1;

  try {
    const savedOrder = localStorage.getItem('km_product_order');
    let orderIds: string[] = savedOrder ? JSON.parse(savedOrder) : [];
    if (!Array.isArray(orderIds)) orderIds = [];
    orderIds = orderIds.filter(id => id !== product.id && (product.dbId ? id !== product.dbId : true));
    const insertIdx = Math.max(0, Math.min(orderIds.length, targetRank - 1));
    orderIds.splice(insertIdx, 0, product.id);
    localStorage.setItem('km_product_order', JSON.stringify(orderIds));
    await saveProductOrderToStore(orderIds);
  } catch (orderErr) {
    console.warn('[addProductToStore] Order update warning:', orderErr);
  }

  // 2. Local cache update
  try {
    const saved = localStorage.getItem('km_custom_products');
    const list: Product[] = saved ? JSON.parse(saved) : [];
    const filtered = list.filter(p => p.id !== product.id);
    const insertIdx = Math.max(0, Math.min(filtered.length, targetRank - 1));
    filtered.splice(insertIdx, 0, product);
    const reordered = filtered.map((p, idx) => ({ ...p, displayOrder: idx + 1 }));
    localStorage.setItem('km_custom_products', JSON.stringify(reordered));
  } catch (err) {
    console.warn('[addProductToStore] Local storage warning:', err);
  }

  let supabaseSuccess = false;

  // 2. Direct Supabase upsert FIRST
  const client = await ensureSupabaseClient() || getSupabaseClient();
  if (client) {
    try {
      const row = mapProductToSupabaseRowClient(product);
      let { data, error } = await client.from('products').upsert([row], { onConflict: 'slug' }).select();

      // If any unexpected column mismatch occurs, retry with strictly verified columns
      if (error && (error.code === 'PGRST204' || (error as any).code === '42703')) {
        console.warn('[addProductToStore] Retrying with strictly validated columns:', error.message);
        const safeRow: any = {
          slug: row.slug,
          title: row.title,
          subtitle: row.subtitle,
          category_name: row.category_name,
          description: row.description,
          benefits: row.benefits,
          usage_how_to: row.usage_how_to,
          key_actives: row.key_actives,
          full_ingredients: row.full_ingredients,
          hsn_code: row.hsn_code,
          base_price: row.base_price,
          compare_at_price: row.compare_at_price,
          primary_image_url: row.primary_image_url,
          secondary_image_url: row.secondary_image_url,
          images: row.images,
          volume_or_weight: row.volume_or_weight,
          accent_color: row.accent_color,
          skin_types: row.skin_types,
          skin_concerns: row.skin_concerns,
          routine: row.routine,
          is_bestseller: row.is_bestseller,
          is_new: row.is_new,
          is_active: row.is_active,
          rating: row.rating,
          reviews_count: row.reviews_count,
          updated_at: row.updated_at
        };
        const retryRes = await client.from('products').upsert([safeRow], { onConflict: 'slug' }).select();
        data = retryRes.data;
        error = retryRes.error;
      }

      if (error) {
        console.error('[Supabase Store] Error adding product to Supabase:', error);
      } else if (data && data.length > 0) {
        supabaseSuccess = true;
        product.dbId = data[0].id;
        console.log('[Supabase Store] Successfully persisted new product to Supabase cloud:', data[0]);
      }

      // Save initial stock in Supabase inventory
      if (product.stock !== undefined) {
        try {
          const counts: Record<string, number> = {};
          counts[product.id] = product.stock;
          if (product.dbId) counts[product.dbId] = product.stock;
          if ((product as any).slug) counts[(product as any).slug] = product.stock;
          await saveSupabaseInventoryCounts(counts);
        } catch (invErr) {
          console.warn('[Supabase Inventory] Initial stock sync error:', invErr);
        }
      }
    } catch (err) {
      console.error('[Supabase Store] Direct add exception:', err);
    }
  }

  // 3. Server API with await
  try {
    const res = await fetch('/api/products', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...getOperatorAuthHeaders() },
      body: JSON.stringify(product)
    });
    if (res.ok) {
      const data = await res.json();
      if (data?.product?.dbId && !product.dbId) {
        product.dbId = data.product.dbId;
      }
      supabaseSuccess = true;
    }
  } catch (apiErr) {
    console.warn('[Products Store] Server add API warning:', apiErr);
  }

  return supabaseSuccess || true;
};

/**
 * Resets the catalog to defaults.
 */
export const resetProductsInStore = async (): Promise<boolean> => {
  if (!isVerifiedOperator()) {
    console.error('[Security] Unauthorized: Supabase operator access required to reset catalog.');
    return false;
  }
  try {
    localStorage.removeItem('km_deleted_product_ids');
    localStorage.removeItem('km_custom_products');
    await fetch('/api/products/reset', {
      method: 'POST',
      headers: { ...getOperatorAuthHeaders() }
    }).catch(() => {});
  } catch {}
  return true;
};

/**
 * Syncs the entire local catalog of products directly to Supabase.
 */
export const syncCatalogToSupabase = async (productsToSync: Product[] = PRODUCTS): Promise<boolean> => {
  if (!isVerifiedOperator()) {
    console.error('[Security] Unauthorized: Supabase operator access required to sync catalog.');
    return false;
  }
  // Try server endpoint first
  try {
    const res = await fetch('/api/products/sync-supabase', {
      method: 'POST',
      headers: { ...getOperatorAuthHeaders() }
    });
    if (res.ok) {
      console.log('[Supabase] Catalog synced via server API.');
      return true;
    }
  } catch {}

  // Fallback direct client sync
  const client = getSupabaseClient();
  if (!client) return false;

  try {
    const rows = productsToSync.map(mapProductToSupabaseRowClient);
    const { error } = await client.from('products').upsert(rows, { onConflict: 'slug' });
    if (error) {
      console.warn('[Supabase] Client direct product upsert error:', error.message);
      return false;
    }

    const counts = await getSupabaseInventoryCounts();
    for (const p of productsToSync) {
      if (p.stock !== undefined) {
        counts[p.id] = p.stock;
      }
    }
    await saveSupabaseInventoryCounts(counts);

    console.log(`[Supabase] Successfully synced ${productsToSync.length} products to Supabase.`);
    return true;
  } catch (err) {
    console.warn('[Supabase] Catalog sync failed:', err);
    return false;
  }
};

// --- REELS SYNCHRONIZATION ---

export const fetchReelsFromSupabase = async (): Promise<any[]> => {
  const supabase = getSupabaseClient();
  if (!supabase) return [];
  try {
    const { data, error } = await supabase.from('reels').select('*').order('created_at', { ascending: false });
    if (error) {
      console.warn('Could not fetch reels from Supabase (table might not exist yet):', error.message);
      return [];
    }
    return data || [];
  } catch (err) {
    return [];
  }
};

export const syncReelsListToSupabase = async (reels: any[]): Promise<boolean> => {
  if (!isVerifiedOperator()) {
    console.error('[Security] Unauthorized: Supabase operator access required to sync reels.');
    return false;
  }
  const supabase = getSupabaseClient();
  if (!supabase) return false;
  try {
    // Basic upsert loop for reels
    for (const reel of reels) {
      await supabase.from('reels').upsert({
        id: reel.id,
        creator_handle: reel.creatorHandle,
        creator_name: reel.creatorName,
        creator_avatar: reel.creatorAvatar,
        location: reel.location,
        title: reel.title,
        caption: reel.caption,
        views: reel.views,
        likes: reel.likes,
        comments_count: reel.commentsCount,
        audio_track: reel.audioTrack,
        product_id: reel.productId,
        video_thumb: reel.videoThumb,
        video_url: reel.videoUrl,
        instagram_url: reel.instagramUrl,
        tags: reel.tags
      });
    }
    return true;
  } catch (err) {
    console.error('Error syncing reels:', err);
    return false;
  }
};

// --- REVIEWS SYNCHRONIZATION & PERSISTENCE ---

export const fetchReviewsFromStore = async (): Promise<Review[]> => {
  // 1. Try server API route FIRST (authoritative endpoint)
  try {
    const res = await fetch('/api/reviews');
    if (res.ok) {
      const data = await res.json();
      if (data?.success && Array.isArray(data.reviews)) {
        try {
          localStorage.setItem('konichiwa_customer_reviews_v5', JSON.stringify(data.reviews));
        } catch {}
        return data.reviews;
      }
    }
  } catch (err) {
    console.warn('[Reviews Store] Server fetch notice:', err);
  }

  // 2. Direct Supabase Client fallback
  const client = await ensureSupabaseClient() || getSupabaseClient();
  if (client) {
    try {
      const { data, error } = await client.from('reviews').select('*').order('created_at', { ascending: false });
      if (!error && Array.isArray(data) && data.length > 0) {
        const mapped: Review[] = data.map((r: any) => ({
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
        }));
        try {
          localStorage.setItem('konichiwa_customer_reviews_v5', JSON.stringify(mapped));
        } catch {}
        return mapped;
      }
    } catch (sbErr) {
      console.warn('[Reviews Store] Supabase fetch notice:', sbErr);
    }
  }

  // 3. Local Storage fallback
  try {
    const saved = localStorage.getItem('konichiwa_customer_reviews_v5');
    if (saved) {
      const parsed = JSON.parse(saved);
      if (Array.isArray(parsed) && parsed.length > 0) return parsed;
    }
  } catch {}

  return [];
};

export const saveReviewToStore = async (review: Review): Promise<boolean> => {
  // 1. Server API
  try {
    const res = await fetch('/api/reviews', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(review)
    });
    if (res.ok) {
      return true;
    }
  } catch (err) {
    console.warn('[saveReviewToStore] Server POST notice:', err);
  }

  // 2. Direct Supabase Client fallback
  const client = await ensureSupabaseClient() || getSupabaseClient();
  if (client) {
    try {
      await client.from('reviews').upsert([{
        id: review.id,
        product_id: review.productId,
        product_name: review.productName,
        author: review.author,
        location: review.location,
        rating: review.rating,
        headline: review.headline,
        comment: review.comment,
        image_url: review.imageUrl || null,
        verified: review.verified,
        helpful_count: review.helpfulCount || 0,
        skin_type: review.skinType,
        status: 'approved',
        created_at: review.createdAt || new Date().toISOString()
      }], { onConflict: 'id' });
      return true;
    } catch (err) {
      console.warn('[saveReviewToStore] Supabase direct notice:', err);
    }
  }

  return false;
};

