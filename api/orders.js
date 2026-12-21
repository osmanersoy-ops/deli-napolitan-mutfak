const fs = require('fs');

const ADISYO_BASE_URL = process.env.ADISYO_BASE_URL || 'https://ext.adisyo.com/api/External/v2';
const ADISYO_API_KEY = process.env.ADISYO_API_KEY || '25b80b3556ca3a15353dd2fd312062fad27adcf5a1de51b75bdadea1fa8214ab';
const ADISYO_API_SECRET = process.env.ADISYO_API_SECRET || '65e70574-2b17-42a1-b093-4128ad9aff44';
const ADISYO_API_CONSUMER = process.env.ADISYO_API_CONSUMER || 'Deli Napolitan';

// Sadece pizza ve salata çeşitlerini filtrelemek için anahtar kelimeler
const PIZZA_KEYWORDS = ['pizza', 'pizzalar', 'napolitan', 'calzone', 'pizzetta'];
const SALAD_KEYWORDS = ['salata', 'salatalar', 'salad'];

// Warm container global state
let cachedOrders = [];
let lastFetchTime = 0;
let lastSyncTimeString = null;
let lastSyncStatus = 'Başlatılıyor...';
let isFetching = false;
let lastSyncSuccess = false;
let lastAdisyoSyncTime = 0;
let isQuotaProtected = false;
let readyProductIds = new Set();
const unreadyMap = new Map(); // pid -> timestamp
let internalBreadRequests = [];
const dismissedBreadIds = new Set();
const preparedOrderIds = new Set();
let dailyPizzaState = { date: '', items: {} };
let lastCompletedFetchTime = 0;
let outOfStockState = { updatedAt: 0, pizzas: [] };
let pizzaMenuCache = { ts: 0, items: [] };
let ciroRecentBridge = { ts: 0, orders: [] };
let ciroCompletedBridge = { ts: 0, orders: [] };
let ciroPaidVault = {}; // orderId -> { ts, order } (Gün Sonu sonrası RecentOrders silinse bile TOKEN POS ödenmiş fişleri 48 saat korur)

const CACHE_FILE = '/tmp/kds_cached_orders.json';
const READY_FILE = '/tmp/kds_ready.json';
const LAST_CALL_FILE = '/tmp/kds_last_call.json';
const BREAD_FILE = '/tmp/kds_bread_requests.json';
const DISMISSED_BREAD_FILE = '/tmp/kds_dismissed_bread.json';
const PREPARED_FILE = '/tmp/kds_prepared_orders.json';
const DAILY_PIZZAS_FILE = '/tmp/kds_daily_pizzas.json';
const LAST_COMPLETED_CALL_FILE = '/tmp/kds_last_completed_call.json';
const OUT_OF_STOCK_FILE = '/tmp/kds_out_of_stock.json';
const PIZZA_MENU_FILE = '/tmp/kds_pizza_menu.json';
const CIRO_RECENT_FILE = '/tmp/kds_ciro_recent.json';
const CIRO_COMPLETED_FILE = '/tmp/kds_ciro_completed.json';
const CIRO_PAID_VAULT_FILE = '/tmp/kds_ciro_paid_vault.json';

function loadCiroPaidVault() {
  try {
    if (Object.keys(ciroPaidVault).length === 0 && fs.existsSync(CIRO_PAID_VAULT_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(CIRO_PAID_VAULT_FILE, 'utf8'));
      if (parsed && typeof parsed === 'object') ciroPaidVault = parsed;
    }
  } catch (e) {}
}

function recordPaidOrdersToCiroVault(rawList) {
  if (!Array.isArray(rawList) || rawList.length === 0) return;
  loadCiroPaidVault();
  const now = Date.now();
  const cutoff = now - (48 * 3600 * 1000);
  let changed = false;

  for (const [k, entry] of Object.entries(ciroPaidVault)) {
    if (!entry || (Number(entry.ts) || 0) < cutoff) {
      delete ciroPaidVault[k];
      changed = true;
    }
  }

  for (const raw of rawList) {
    if (!raw || raw.id == null) continue;
    const stId = Number(raw.statusId) || 0;
    if (stId === 6 || raw.orderCancelReason) continue;
    const tot = Number(raw.orderTotal) || 0;
    const paidSum = Array.isArray(raw.payments)
      ? raw.payments.reduce((s, p) => s + (Number(p?.amount) || 0), 0)
      : 0;
    const isClosedOrPaid = stId === 5 || stId === 7 || Boolean(raw.closedDate) || (tot > 0 && paidSum >= tot - 0.5);
    if (isClosedOrPaid && Array.isArray(raw.products) && raw.products.length > 0) {
      ciroPaidVault[String(raw.id)] = { ts: now, order: raw };
      changed = true;
    }
  }

  if (changed) {
    try { fs.writeFileSync(CIRO_PAID_VAULT_FILE, JSON.stringify(ciroPaidVault), 'utf8'); } catch (e) {}
  }
}

function loadOutOfStock() {
  try {
    if (fs.existsSync(OUT_OF_STOCK_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(OUT_OF_STOCK_FILE, 'utf8'));
      if (parsed && Array.isArray(parsed.pizzas)) {
        outOfStockState = {
          updatedAt: Number(parsed.updatedAt) || 0,
          pizzas: parsed.pizzas.map(p => String(p).trim()).filter(Boolean)
        };
      }
    }
  } catch (e) {}
}

function saveOutOfStock() {
  try {
    fs.writeFileSync(OUT_OF_STOCK_FILE, JSON.stringify(outOfStockState), 'utf8');
  } catch (e) {}
}

function loadPizzaMenu() {
  try {
    if (fs.existsSync(PIZZA_MENU_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(PIZZA_MENU_FILE, 'utf8'));
      if (parsed && Array.isArray(parsed.items)) {
        pizzaMenuCache = { ts: Number(parsed.ts) || 0, items: parsed.items };
      }
    }
  } catch (e) {}
}

function savePizzaMenu() {
  try {
    fs.writeFileSync(PIZZA_MENU_FILE, JSON.stringify(pizzaMenuCache), 'utf8');
  } catch (e) {}
}

function getIstanbulDateKey(dateInput) {
  try {
    let dt;
    if (!dateInput) {
      dt = new Date();
    } else {
      let s = String(dateInput);
      if (!s.includes('+') && !s.includes('Z')) s += '+03:00';
      dt = new Date(s);
    }
    if (isNaN(dt.getTime())) return '';
    return new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Istanbul' }).format(dt);
  } catch (e) {
    return '';
  }
}

function loadDailyPizzas() {
  const today = getIstanbulDateKey();
  try {
    if (fs.existsSync(DAILY_PIZZAS_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(DAILY_PIZZAS_FILE, 'utf8'));
      if (parsed && parsed.date === today && parsed.items && typeof parsed.items === 'object') {
        dailyPizzaState = parsed;
        return;
      }
    }
  } catch (e) {}
  if (dailyPizzaState.date !== today) {
    dailyPizzaState = { date: today, items: {} };
  }
}

function saveDailyPizzas() {
  try {
    fs.writeFileSync(DAILY_PIZZAS_FILE, JSON.stringify(dailyPizzaState), 'utf8');
  } catch (e) {}
}

function getLastCompletedCallTime() {
  try {
    if (fs.existsSync(LAST_COMPLETED_CALL_FILE)) {
      const val = Number(fs.readFileSync(LAST_COMPLETED_CALL_FILE, 'utf8'));
      if (val > 0) return val;
    }
  } catch (e) {}
  return lastCompletedFetchTime || 0;
}

function setLastCompletedCallTime(ts) {
  lastCompletedFetchTime = ts;
  try {
    fs.writeFileSync(LAST_COMPLETED_CALL_FILE, String(ts), 'utf8');
  } catch (e) {}
}

function loadPreparedOrders() {
  try {
    if (fs.existsSync(PREPARED_FILE)) {
      const arr = JSON.parse(fs.readFileSync(PREPARED_FILE, 'utf8'));
      if (Array.isArray(arr)) {
        arr.forEach(id => {
          if (id != null && String(id).trim()) {
            preparedOrderIds.add(String(id));
          }
        });
      }
    }
  } catch (e) {}
}

function savePreparedOrders() {
  try {
    fs.writeFileSync(PREPARED_FILE, JSON.stringify(Array.from(preparedOrderIds)), 'utf8');
  } catch (e) {}
}

function getLastAdisyoCallTime() {
  try {
    if (fs.existsSync(LAST_CALL_FILE)) {
      const val = Number(fs.readFileSync(LAST_CALL_FILE, 'utf8'));
      if (val > 0) return val;
    }
  } catch (e) {}
  return lastFetchTime || 0;
}

function setLastAdisyoCallTime(ts) {
  lastFetchTime = ts;
  try {
    fs.writeFileSync(LAST_CALL_FILE, String(ts), 'utf8');
  } catch (e) {}
}

function loadDismissedBread() {
  try {
    if (fs.existsSync(DISMISSED_BREAD_FILE)) {
      const arr = JSON.parse(fs.readFileSync(DISMISSED_BREAD_FILE, 'utf8'));
      if (Array.isArray(arr)) {
        const now = Date.now();
        arr.forEach(id => {
          const sId = String(id);
          // 24 saatten eski kapatılmış id'leri temizle
          const ts = Number(sId.replace('bread_', ''));
          if (!ts || isNaN(ts) || (now - ts) < (24 * 3600 * 1000)) {
            dismissedBreadIds.add(sId);
          }
        });
      }
    }
  } catch (e) {}
}

function saveDismissedBread() {
  try {
    fs.writeFileSync(DISMISSED_BREAD_FILE, JSON.stringify(Array.from(dismissedBreadIds)), 'utf8');
  } catch (e) {}
}

function loadBreadRequests() {
  loadDismissedBread();
  try {
    if (fs.existsSync(BREAD_FILE)) {
      const data = JSON.parse(fs.readFileSync(BREAD_FILE, 'utf8'));
      if (Array.isArray(data)) {
        const now = Date.now();
        // 2 saatten eski veya kapatılmış ekmek taleplerini temizle
        internalBreadRequests = data.filter(b => {
          if (!b || !b.id || dismissedBreadIds.has(String(b.id))) return false;
          if (!b.insertDate) return false;
          let dateStr = b.insertDate;
          if (!dateStr.includes('+') && !dateStr.includes('Z')) dateStr += '+03:00';
          const dt = new Date(dateStr);
          return (now - dt.getTime()) < (2 * 3600 * 1000);
        });
      }
    }
  } catch (e) {}
}

function saveBreadRequests() {
  try {
    fs.writeFileSync(BREAD_FILE, JSON.stringify(internalBreadRequests), 'utf8');
  } catch (e) {}
}

// Yerel /tmp disk önbelleğini yükle
function loadDiskCache() {
  try {
    if (fs.existsSync(CACHE_FILE)) {
      const data = JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8'));
      if (Array.isArray(data) && data.length > 0) {
        const now = Date.now();
        // 3 saatten eski (dünden kalan) verileri disk önbelleğinden temizle
        const filtered = data.filter(o => {
          if (!o || !o.insertDate) return false;
          let dateStr = o.insertDate;
          if (!dateStr.includes('+') && !dateStr.includes('Z')) dateStr += '+03:00';
          const dt = new Date(dateStr);
          return (now - dt.getTime()) < (3 * 3600 * 1000);
        });
        if (filtered.length > 0) {
          cachedOrders = filtered;
        }
      }
    }
  } catch (e) {}

  try {
    if (fs.existsSync(READY_FILE)) {
      const arr = JSON.parse(fs.readFileSync(READY_FILE, 'utf8'));
      if (Array.isArray(arr)) {
        arr.forEach(id => readyProductIds.add(String(id)));
      }
    }
  } catch (e) {}

  loadBreadRequests();
  loadPreparedOrders();
}

// Yerel /tmp disk önbelleğine kaydet (boş diziyle üzerine yazmayı allowEmpty=true olmadıkça engelle)
function saveDiskCache(allowEmpty = false) {
  try {
    if (Array.isArray(cachedOrders) && (cachedOrders.length > 0 || allowEmpty)) {
      fs.writeFileSync(CACHE_FILE, JSON.stringify(cachedOrders), 'utf8');
    }
  } catch (e) {}
  try {
    fs.writeFileSync(READY_FILE, JSON.stringify(Array.from(readyProductIds)), 'utf8');
  } catch (e) {}
  saveBreadRequests();
  saveDismissedBread();
  savePreparedOrders();
}

loadDiskCache();

function normalizeTurkish(text) {
  if (!text) return '';
  return text
    .replace(/İ/g, 'i')
    .replace(/I/g, 'ı')
    .replace(/Ğ/g, 'ğ')
    .replace(/Ü/g, 'ü')
    .replace(/Ş/g, 'ş')
    .replace(/Ö/g, 'ö')
    .toLowerCase();
}

function isPizzaProduct(p) {
  const cat = normalizeTurkish(p.categoryName || '');
  const name = normalizeTurkish(p.productName || '');
  return PIZZA_KEYWORDS.some(k => cat.includes(k) || name.includes(k));
}

function isSaladProduct(p) {
  const cat = normalizeTurkish(p.categoryName || '');
  const name = normalizeTurkish(p.productName || '');
  return SALAD_KEYWORDS.some(k => cat.includes(k) || name.includes(k));
}

function parseAdisyoTime(str) {
  if (!str) return 0;
  let s = String(str);
  if (!s.includes('+') && !s.includes('Z')) s += '+03:00';
  const ts = new Date(s).getTime();
  return isNaN(ts) ? 0 : ts;
}

function formatOrder(order) {
  if (!order) return null;
  if (order.isBreadRequest) {
    return order;
  }
  if (!Array.isArray(order.products)) return null;

  const statusStr = normalizeTurkish(order.status || '');
  const statusId = order.statusId || 0;

  // Hazırlandı (3), Kapandı (5, 7) veya İptal ise mutfak ve servisten düşer
  const isClosedOrReady = (
    statusId === 3 ||
    statusId === 5 ||
    statusId === 7 ||
    statusStr.includes('hazırlandı') ||
    statusStr.includes('kapan') ||
    statusStr.includes('iptal')
  );

  if (isClosedOrReady) {
    return null;
  }

  let effectiveProducts = order.products;
  let effectiveInsertDate = order.insertDate || new Date().toISOString();
  let isAddition = false;
  let additionTag = null;

  // Eğer Adisyo'da daha önce Hazırlandı (preparedDate) işaretlenmişse:
  // Sadece preparedDate'ten SONRA eklenen yeni ürünleri "EK" adisyon olarak ayır!
  if (order.preparedDate != null) {
    const preparedTs = parseAdisyoTime(order.preparedDate);
    const postPreparedProducts = order.products.filter(p => parseAdisyoTime(p.insertDate) > preparedTs);
    if (postPreparedProducts.length === 0) {
      return null;
    }
    effectiveProducts = postPreparedProducts;
    effectiveInsertDate = postPreparedProducts[0].insertDate || effectiveInsertDate;
    isAddition = true;
    additionTag = String(postPreparedProducts[0].id);
  }

  const allProducts = [];
  const pizzaProducts = [];
  const saladProducts = [];

  for (const p of effectiveProducts) {
    const pid = String(p.id);
    const pname = p.productName || 'Ürün';
    const catName = p.categoryName || 'Genel';
    const qty = parseInt(p.quantity || 1, 10);
    const isPizza = isPizzaProduct(p);
    const isSalad = !isPizza && isSaladProduct(p);
    const isReady = readyProductIds.has(pid);

    const notes = [];
    if (p.description && String(p.description).trim()) {
      notes.push(String(p.description).trim());
    }
    if (p.productNote && String(p.productNote).trim()) {
      const pn = String(p.productNote).trim();
      if (!notes.includes(pn)) notes.push(pn);
    }
    if (p.note && String(p.note).trim()) {
      const n = String(p.note).trim();
      if (!notes.includes(n)) notes.push(n);
    }
    if (p.notes && String(p.notes).trim()) {
      const n2 = String(p.notes).trim();
      if (!notes.includes(n2)) notes.push(n2);
    }
    if (p.comment && String(p.comment).trim()) {
      const c = String(p.comment).trim();
      if (!notes.includes(c)) notes.push(c);
    }
    if (Array.isArray(p.excludedItems) && p.excludedItems.length > 0) {
      notes.push(p.excludedItems.join(', ') + ' ÇIKAR');
    }
    if (Array.isArray(p.features) && p.features.length > 0) {
      const featNames = p.features.map(f => (typeof f === 'object' ? f.name : f)).filter(Boolean);
      if (featNames.length > 0) notes.push(featNames.join(', '));
    }

    const item = {
      id: pid,
      name: pname,
      category: catName,
      isPizza,
      isSalad,
      qty,
      note: notes.length > 0 ? notes.join(' • ') : null,
      isReady
    };

    allProducts.push(item);
    if (isPizza) {
      pizzaProducts.push(item);
    } else if (isSalad) {
      saladProducts.push(item);
    }
  }

  // Masa Adı ve Sipariş Türü
  let tableName = order.tableName || 'Masa';
  const orderTypeRaw = normalizeTurkish(order.orderType || '');
  let orderType = 'SALON';

  if (orderTypeRaw.includes('paket')) {
    orderType = 'PAKET';
    tableName = order.externalAppName ? `${order.externalAppName} #${order.orderNumber}` : `Paket #${order.orderNumber}`;
  } else if (orderTypeRaw.includes('gel')) {
    orderType = 'GEL-AL';
    tableName = `Gel-Al #${order.orderNumber}`;
  }

  const insertDate = effectiveInsertDate;
  let elapsed = 0;
  try {
    let dateStr = insertDate;
    if (!dateStr.includes('+') && !dateStr.includes('Z')) {
      dateStr += '+03:00';
    }
    const dt = new Date(dateStr);
    elapsed = Math.max(0, Math.floor((Date.now() - dt.getTime()) / 1000));
  } catch (e) {
    elapsed = 0;
  }

  // 3 saatten (10800 saniye / 180 dakika) eski siparişler dünden kalmış veya kapanmış adisyonlardır; ekrana basılmaz
  if (elapsed > 10800) {
    return null;
  }

  const totalPizzas = pizzaProducts.length;
  const readyPizzas = pizzaProducts.filter(p => p.isReady).length;
  const allPizzasReady = totalPizzas > 0 && readyPizzas === totalPizzas;

  const totalProducts = allProducts.length;
  const readyProducts = allProducts.filter(p => p.isReady).length;
  const allProductsReady = totalProducts > 0 && readyProducts === totalProducts;

  const orderNotes = [];
  if (order.orderNote && String(order.orderNote).trim()) {
    orderNotes.push(String(order.orderNote).trim());
  }
  if (order.description && String(order.description).trim()) {
    const od = String(order.description).trim();
    if (!orderNotes.includes(od)) orderNotes.push(od);
  }
  if (order.note && String(order.note).trim()) {
    const on = String(order.note).trim();
    if (!orderNotes.includes(on)) orderNotes.push(on);
  }
  const fullOrderNote = orderNotes.length > 0 ? orderNotes.join(' • ') : null;

  return {
    id: order.id,
    orderNumber: order.orderNumber,
    orderType,
    tableName,
    isAddition,
    additionTag,
    dismissKey: isAddition ? `${order.id}_add_${additionTag}` : String(order.id),
    waiterName: order.waiterName || '',
    insertDate,
    secondsElapsed: elapsed,
    orderNote: fullOrderNote,
    products: allProducts, // Servis ekranı için TÜM ürünler (içecek, salata, tatlı dahil)
    pizzas: pizzaProducts,  // Mutfak ekranı için pizzalar
    salads: saladProducts,  // Mutfak ekranı için salatalar (ince turuncu transparan görünüm)
    pizzaCount: totalPizzas,
    readyPizzaCount: readyPizzas,
    allPizzasReady,
    productCount: totalProducts,
    readyProductCount: readyProducts,
    allProductsReady
  };
}

// Tek bir siparişi ID ile Adisyo'dan çek
async function fetchOrderById(orderId) {
  try {
    const url = `${ADISYO_BASE_URL}/Order/${orderId}`;
    const res = await fetch(url, {
      headers: {
        'x-api-key': ADISYO_API_KEY,
        'x-api-secret': ADISYO_API_SECRET,
        'x-api-consumer': ADISYO_API_CONSUMER,
        'Content-Type': 'application/json',
        'User-Agent': 'Mozilla/5.0 (Deli-Napolitan-Kitchen-Display)'
      }
    });
    if (res.ok) {
      const json = await res.json();
      return json.data || json;
    }
  } catch (e) {
    console.error('[fetchOrderById Error]', e);
  }
  return null;
}

// Arka plan yedek tarama (En az 35 saniye aralıkla ve kota korumalı)
async function fetchFromAdisyo(force = false) {
  const now = Date.now();
  const lastCall = getLastAdisyoCallTime();

  if (!force && (now - lastCall < 35000)) {
    return cachedOrders;
  }
  // Eğer force (Yenile butonu) ise bile en az 10 saniye aralık koy ki ardışık basışlar kotayı aşmasın
  if (force && (now - lastCall < 10000)) {
    return cachedOrders;
  }

  if (isFetching) return cachedOrders;
  isFetching = true;
  setLastAdisyoCallTime(Date.now());

  const url = `${ADISYO_BASE_URL}/RecentOrders?orderType=TakeAway,Table,Retail&onlyRestaurantCourier=false`;
  try {
    const response = await fetch(url, {
      headers: {
        'x-api-key': ADISYO_API_KEY,
        'x-api-secret': ADISYO_API_SECRET,
        'x-api-consumer': ADISYO_API_CONSUMER,
        'Content-Type': 'application/json',
        'User-Agent': 'Mozilla/5.0 (Deli-Napolitan-Kitchen-Display)'
      }
    });
    const text = await response.text();
    let data = {};
    try { data = JSON.parse(text); } catch (e) {}

    if (response.ok && Array.isArray(data.data)) {
      ciroRecentBridge = { ts: Date.now(), orders: data.data };
      try { fs.writeFileSync(CIRO_RECENT_FILE, JSON.stringify(ciroRecentBridge), 'utf8'); } catch (e) {}
      recordPaidOrdersToCiroVault(data.data);

      // Sadece son 3 saat içinde açılmış canlı siparişleri al (dünden kalanları süpür)
      const nowTs = Date.now();
      cachedOrders = data.data.filter(o => {
        if (!o || !o.insertDate) return false;
        let dateStr = o.insertDate;
        if (!dateStr.includes('+') && !dateStr.includes('Z')) dateStr += '+03:00';
        const dt = new Date(dateStr);
        return (nowTs - dt.getTime()) < (3 * 3600 * 1000);
      });
      saveDiskCache(true);
      setLastAdisyoCallTime(Date.now());
      lastSyncSuccess = true;
      isQuotaProtected = false;
      lastAdisyoSyncTime = Date.now();
      try {
        lastSyncTimeString = new Intl.DateTimeFormat('tr-TR', {
          timeZone: 'Europe/Istanbul',
          hour: '2-digit', minute: '2-digit', second: '2-digit'
        }).format(new Date());
      } catch (e) {
        lastSyncTimeString = new Date().toLocaleTimeString('tr-TR');
      }
      lastSyncStatus = 'Canlı Bağlı';
    } else if (text.includes('601') || response.status === 400 || response.status === 429) {
      // 45 saniye boyunca Adisyo kotasını ferahlatmak için bekleme uygula
      setLastAdisyoCallTime(Date.now() + 45000);
      lastSyncStatus = 'Adisyo kota koruması (45s)';
      isQuotaProtected = true;
      lastSyncSuccess = false;
      loadDiskCache();
    } else {
      lastSyncSuccess = false;
      loadDiskCache();
    }
  } catch (err) {
    console.error('[Adisyo Fetch Error]', err);
    lastSyncSuccess = false;
    loadDiskCache();
  } finally {
    isFetching = false;
  }

  return cachedOrders;
}

function recordOrderPizzasForToday(order) {
  if (!order || order.isBreadRequest || !Array.isArray(order.products)) return false;
  const statusStr = normalizeTurkish(order.status || '');
  if (statusStr.includes('iptal')) return false;

  const today = getIstanbulDateKey();
  if (dailyPizzaState.date !== today) {
    dailyPizzaState = { date: today, items: {} };
  }

  const orderDay = getIstanbulDateKey(order.insertDate);
  if (orderDay !== today) return false;

  let changed = false;
  for (const p of order.products) {
    if (!p || !p.id) continue;
    if (isPizzaProduct(p)) {
      const pid = String(p.id);
      const qty = Math.max(1, parseInt(p.quantity || 1, 10));
      if (dailyPizzaState.items[pid] !== qty) {
        dailyPizzaState.items[pid] = qty;
        changed = true;
      }
    }
  }
  return changed;
}

async function fetchCompletedPizzasIfDue() {
  loadDailyPizzas();
  const now = Date.now();
  const lastCall = getLastCompletedCallTime();
  if (now - lastCall < 60000) return;

  setLastCompletedCallTime(now);
  try {
    const res = await fetch(`${ADISYO_BASE_URL}/CompletedOrders`, {
      headers: {
        'x-api-key': ADISYO_API_KEY,
        'x-api-secret': ADISYO_API_SECRET,
        'x-api-consumer': ADISYO_API_CONSUMER,
        'Content-Type': 'application/json',
        'User-Agent': 'Mozilla/5.0 (Deli-Napolitan-Kitchen-Display)'
      }
    });
    if (!res.ok) return;
    const data = await res.json();
    const list = Array.isArray(data.orders) ? data.orders : (Array.isArray(data.data) ? data.data : []);
    ciroCompletedBridge = { ts: Date.now(), orders: list };
    try { fs.writeFileSync(CIRO_COMPLETED_FILE, JSON.stringify(ciroCompletedBridge), 'utf8'); } catch (e) {}
    let changed = false;
    for (const ord of list) {
      if (recordOrderPizzasForToday(ord)) {
        changed = true;
      }
    }
    if (changed) saveDailyPizzas();
  } catch (e) {}
}

// Satışta olan aktif pizzalar (Güncel menü sırası)
const ACTIVE_PIZZA_MENU = [
  'Margherita',
  'Margherita v2',
  'Marinara',
  'Marinara v2',
  'Diavola',
  'Üç Peynirli',
  'Kremalı İsli Üç Peynirli',
  'Ispanak Krema Izgara Kabak',
  'Trüf Krema Mantar',
  'Ragu alla Bolonez',
  'Biftek Stroganoff',
  'Kasap Sucuk',
  'Dana Kaburga Roka Pesto',
  'Acı Reçel Dana Brisket',
  'Antep Pesto Dana Mortadella',
  'Sote Karides',
  'Dana Dil Füme'
];

async function fetchPizzaMenu() {
  return ACTIVE_PIZZA_MENU;
}

function getOrdersPayload() {
  loadDiskCache();
  loadBreadRequests();
  loadDailyPizzas();
  loadOutOfStock();

  let dailyChanged = false;
  cachedOrders.forEach(o => {
    if (recordOrderPizzasForToday(o)) dailyChanged = true;
  });
  if (dailyChanged) saveDailyPizzas();

  const dailyPizzaItems = Object.entries(dailyPizzaState.items).map(([id, qty]) => ({ id, qty }));
  const dailyPizzaCount = dailyPizzaItems.reduce((acc, it) => acc + (Number(it.qty) || 0), 0);

  const formattedAdisyo = cachedOrders
    .map(formatOrder)
    .filter(Boolean);

  const activeBreads = internalBreadRequests.filter(b => b && b.id && !dismissedBreadIds.has(String(b.id)));
  const allOrders = [...activeBreads, ...formattedAdisyo];

  // KURAL: En eski sipariş sol başta (FIFO), yeni gelenler sağa eklenir (Ekmek talepleri de aynı sıraya girer)
  allOrders.sort((a, b) => new Date(a.insertDate) - new Date(b.insertDate));

  return {
    orders: allOrders,
    count: allOrders.length,
    rawCount: cachedOrders.length,
    breadCount: activeBreads.length,
    dailyPizzaDate: dailyPizzaState.date,
    dailyPizzaCount,
    dailyPizzaItems,
    outOfStockPizzas: outOfStockState.pizzas,
    outOfStockUpdatedAt: outOfStockState.updatedAt,
    preparedOrderIds: Array.from(preparedOrderIds),
    dismissedBreadIds: Array.from(dismissedBreadIds),
    readyProductIds: Array.from(readyProductIds),
    lastSyncTime: lastSyncTimeString || 'Canlı',
    status: lastSyncStatus,
    isQuotaProtected: isQuotaProtected || (lastSyncStatus && lastSyncStatus.includes('kota')),
    lastSyncSuccess: lastSyncSuccess,
    hasSyncedWithAdisyo: (lastAdisyoSyncTime > 0)
  };
}

module.exports = async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, x-ready-ids, x-bread-requests, x-out-of-stock');

  // Anti-cache & edge protection (Ekranların önbelleğe takılmasını engelle)
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  loadDiskCache();

  // Multi-container ekmek talebi senkronizasyonu
  const clientBreadHeader = req.headers['x-bread-requests'];
  if (clientBreadHeader) {
    try {
      const incomingBread = JSON.parse(decodeURIComponent(clientBreadHeader));
      if (Array.isArray(incomingBread) && incomingBread.length > 0) {
        let changed = false;
        incomingBread.forEach(ib => {
          const bid = String(ib?.id || '');
          if (bid && !dismissedBreadIds.has(bid) && !internalBreadRequests.some(b => String(b.id) === bid)) {
            internalBreadRequests.push(ib);
            changed = true;
          }
        });
        if (changed) saveBreadRequests();
      }
    } catch (e) {}
  }

  // Multi-container servis dışı pizza senkronizasyonu
  loadOutOfStock();
  const clientOosHeader = req.headers['x-out-of-stock'];
  if (clientOosHeader) {
    try {
      const incomingOos = JSON.parse(decodeURIComponent(clientOosHeader));
      if (incomingOos && Array.isArray(incomingOos.pizzas)) {
        const incTs = Number(incomingOos.updatedAt) || 0;
        if (incTs > (outOfStockState.updatedAt || 0)) {
          outOfStockState = {
            updatedAt: incTs,
            pizzas: incomingOos.pizzas.map(p => String(p).trim()).filter(Boolean)
          };
          saveOutOfStock();
        }
      }
    } catch (e) {}
  }

  // İstemcilerden gelen bilinen hazır ürün ID'lerini birleştir (Multi-device / multi-container sync)
  const clientReadyHeader = req.headers['x-ready-ids'] || req.query?.ready;
  if (clientReadyHeader) {
    const now = Date.now();
    const ids = String(clientReadyHeader).split(',').map(s => s.trim()).filter(Boolean);
    let changed = false;
    ids.forEach(id => {
      const unreadyTs = unreadyMap.get(id) || 0;
      if (now - unreadyTs > 30000 && !readyProductIds.has(id)) {
        readyProductIds.add(id);
        changed = true;
      }
    });
    if (changed) saveDiskCache(false);
  }

  const url = req.url || '';
  const body = req.body || {};
  const action = req.query?.action || body?.action;

  // ==========================================
  // 1. WEBHOOK ALICISI (Adisyo Anlık Bildirim)
  // ==========================================
  if (url.includes('webhook') || action === 'webhook') {
    const bodyText = typeof req.body === 'string' ? req.body : JSON.stringify(req.body || {});

    // Adisyo Handshake / Doğrulama Kontrolü ('adisyo' düz metin yanıtı)
    if (
      req.method === 'GET' ||
      bodyText.toLowerCase().includes('handshake') ||
      !req.body ||
      Object.keys(req.body).length === 0
    ) {
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      return res.status(200).send('adisyo');
    }

    try {
      const payload = req.body;
      let incomingList = [];

      if (Array.isArray(payload)) {
        incomingList = payload;
      } else if (payload?.data && Array.isArray(payload.data)) {
        incomingList = payload.data;
      } else if (payload?.data && (payload.data.id || payload.data.orderId)) {
        incomingList = [payload.data];
      } else if (payload?.order && (payload.order.id || payload.order.orderId)) {
        incomingList = [payload.order];
      } else if (payload?.id || payload?.orderId) {
        incomingList = [payload];
      }

      for (let incoming of incomingList) {
        const orderId = incoming.id || incoming.orderId;
        if (!orderId) continue;

        // Sipariş hazırlandı (3), kapandı (5, 7) veya iptal ise kuyruktan düşür
        // NOT: preparedDate dolu ama statusId === 1 ise masaya ek ürün girilmiş olabilir; formatOrder ayırt eder.
        const statusStr = normalizeTurkish(incoming.status || '');
        const statusId = incoming.statusId || 0;
        const isFinished = (
          statusId === 3 ||
          statusId === 5 ||
          statusId === 7 ||
          statusStr.includes('hazırlandı') ||
          statusStr.includes('kapan') ||
          statusStr.includes('iptal')
        );

        if (isFinished) {
          const prevKnown = cachedOrders.find(o => o.id === orderId);
          if (statusId !== 6 && !statusStr.includes('iptal')) {
            const mergedFinished = prevKnown ? { ...prevKnown, ...incoming, products: incoming.products || prevKnown.products } : incoming;
            recordPaidOrdersToCiroVault([mergedFinished]);
          }
          cachedOrders = cachedOrders.filter(o => o.id !== orderId);
          try {
            fs.writeFileSync(CACHE_FILE, JSON.stringify(cachedOrders), 'utf8');
          } catch (e) {}
          continue;
        }

        const existingOrder = cachedOrders.find(o => o.id === orderId);
        const webhookTableName = incoming.tableName;

        // Eğer webhook gövdesinde ürün detayları yoksa tekil API ile anında çek
        if (!Array.isArray(incoming.products) || incoming.products.length === 0) {
          const fullOrder = await fetchOrderById(orderId);
          if (fullOrder && fullOrder.id) {
            incoming = fullOrder;
          }
        }

        // Adisyo /Order/{id} endpoint'i tableName'i null dönebildiği için mevcut/webhook masa adını koru
        if (!incoming.tableName) {
          incoming.tableName = webhookTableName || existingOrder?.tableName || null;
        }

        // Eğer masa adı hâlâ null ise ve 25 sn kota uygunsa /RecentOrders'dan gerçek masa adını al
        if (!incoming.tableName && (Date.now() - getLastAdisyoCallTime() >= 25000)) {
          await fetchFromAdisyo(false);
          const refreshed = cachedOrders.find(o => o.id === orderId);
          if (refreshed && refreshed.tableName) {
            incoming.tableName = refreshed.tableName;
          }
        }

        // Kuyruğu güncelle veya sol başa yeni sipariş olarak ekle
        const idx = cachedOrders.findIndex(o => o.id === orderId);
        if (idx >= 0) {
          cachedOrders[idx] = { ...cachedOrders[idx], ...incoming, tableName: incoming.tableName || cachedOrders[idx].tableName };
        } else {
          cachedOrders.unshift(incoming);
        }
      }

      saveDiskCache();

      try {
        lastSyncTimeString = new Intl.DateTimeFormat('tr-TR', {
          timeZone: 'Europe/Istanbul',
          hour: '2-digit', minute: '2-digit', second: '2-digit'
        }).format(new Date());
      } catch (e) {
        lastSyncTimeString = new Date().toLocaleTimeString('tr-TR');
      }
      lastSyncStatus = 'Canlı Webhook Bağlı';
    } catch (err) {
      console.error('[Webhook Processing Error]', err);
    }

    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    return res.status(200).send('adisyo');
  }

  // ==========================================
  // 1.5. EKMEK TALEBİ YÖNETİMİ (Sadece Servis ve Mutfak Ekranı - Asla Adisyo'ya Gitmez!)
  // ==========================================
  if (action === 'create-bread-request') {
    loadBreadRequests();
    loadDiskCache();
    if (cachedOrders.length === 0) {
      await fetchFromAdisyo(false);
    }
    const rawTable = body.tableName || req.query?.tableName || 'EKMEK TALEBİ';
    const cleanTable = String(rawTable).trim() || 'EKMEK TALEBİ';
    const nowStr = new Date().toISOString();
    const breadId = 'bread_' + Date.now();
    const prodId = 'bread_prod_' + Date.now();

    const breadOrder = {
      id: breadId,
      orderNumber: 'EKM',
      orderType: 'EKMEK',
      tableName: cleanTable.toUpperCase().includes('EKMEK') ? cleanTable : `${cleanTable} (Ekmek)`,
      waiterName: 'Servis',
      insertDate: nowStr,
      secondsElapsed: 0,
      orderNote: 'Servis Masadan Ekmek İstedi',
      isBreadRequest: true,
      products: [
        {
          id: prodId,
          name: '1 x Ekmek',
          category: 'Ekmek',
          isPizza: true,
          qty: 1,
          note: null,
          isReady: false
        }
      ],
      pizzas: [
        {
          id: prodId,
          name: '1 x Ekmek',
          qty: 1,
          note: null,
          isReady: false
        }
      ],
      pizzaCount: 1,
      readyPizzaCount: 0,
      allPizzasReady: false,
      productCount: 1,
      readyProductCount: 0,
      allProductsReady: false
    };

    internalBreadRequests.unshift(breadOrder);
    saveBreadRequests();
  saveDismissedBread();
    return res.status(200).json({ success: true, order: breadOrder, ...getOrdersPayload() });
  }

  if (action === 'dismiss-bread-request') {
    loadDismissedBread();
    loadBreadRequests();
    loadDiskCache();
    const oid = String(body.orderId || req.query?.orderId || '');
    if (oid) {
      dismissedBreadIds.add(oid);
      saveDismissedBread();
      internalBreadRequests = internalBreadRequests.filter(b => String(b.id) !== oid);
      saveBreadRequests();
    }
    return res.status(200).json({ success: true, ...getOrdersPayload() });
  }

  // ==========================================
  // 1.55. CİRO UYGULAMASI İÇ KÖPRÜSÜ (Adisyo Kotası Harcamadan 50ms'de Önbellek Paylaşımı)
  // ==========================================
  if (action === 'ciro-bridge') {
    const bridgeKey = String(req.headers['x-ciro-bridge-key'] || '').trim();
    if (bridgeKey !== ADISYO_API_SECRET) {
      return res.status(401).json({ ok: false });
    }
    if (!ciroRecentBridge.ts) {
      try {
        if (fs.existsSync(CIRO_RECENT_FILE)) ciroRecentBridge = JSON.parse(fs.readFileSync(CIRO_RECENT_FILE, 'utf8'));
      } catch (e) {}
    }
    if (!ciroCompletedBridge.ts) {
      try {
        if (fs.existsSync(CIRO_COMPLETED_FILE)) ciroCompletedBridge = JSON.parse(fs.readFileSync(CIRO_COMPLETED_FILE, 'utf8'));
      } catch (e) {}
    }
    loadCiroPaidVault();
    if (Date.now() - getLastAdisyoCallTime() >= 35000) {
      await fetchFromAdisyo(false);
    }
    await fetchCompletedPizzasIfDue();
    return res.status(200).json({
      ok: true,
      recent: ciroRecentBridge,
      completed: ciroCompletedBridge,
      paidVault: Object.values(ciroPaidVault).map(v => v.order).filter(Boolean)
    });
  }

  // ==========================================
  // 1.6. SERVİS DIŞI PİZZA YÖNETİMİ (Sadece Mutfak & Servis Arası - Asla Adisyo'ya Gitmez!)
  // ==========================================
  if (action === 'get-pizza-menu') {
    loadOutOfStock();
    const forceRefresh = req.query?.force === '1';
    const menu = await fetchPizzaMenu(forceRefresh);
    return res.status(200).json({
      success: true,
      menu,
      outOfStockPizzas: outOfStockState.pizzas,
      outOfStockUpdatedAt: outOfStockState.updatedAt
    });
  }

  if (action === 'set-out-of-stock') {
    loadOutOfStock();
    const incoming = Array.isArray(body.pizzas) ? body.pizzas : [];
    const cleanPizzas = Array.from(new Set(incoming.map(p => String(p).trim()).filter(Boolean)));
    outOfStockState = {
      updatedAt: Date.now(),
      pizzas: cleanPizzas
    };
    saveOutOfStock();
    return res.status(200).json({
      success: true,
      outOfStockPizzas: outOfStockState.pizzas,
      outOfStockUpdatedAt: outOfStockState.updatedAt,
      ...getOrdersPayload()
    });
  }

  // ==========================================
  // 2. ÜRÜN HAZIR İŞARETLEME (toggle-ready)
  // ==========================================
  if (action === 'toggle-ready' || body.productId) {
    const pid = String(body.productId);
    if (pid.startsWith('bread_')) {
      loadDismissedBread();
      loadBreadRequests();
      loadDiskCache();
      const matchingBread = internalBreadRequests.find(b => 
        String(b.id) === String(body.orderId) || (b.products && b.products.some(p => String(p.id) === pid))
      );
      if (matchingBread) {
        dismissedBreadIds.add(String(matchingBread.id));
        saveDismissedBread();
      }
      internalBreadRequests = internalBreadRequests.filter(b => {
        if (matchingBread && String(b.id) === String(matchingBread.id)) return false;
        return !b.products.some(p => String(p.id) === pid);
      });
      saveBreadRequests();
      return res.status(200).json({ 
        success: true, 
        productId: pid, 
        isReady: true, 
        isBreadRequest: true, 
        ...getOrdersPayload() 
      });
    }
    if (body.isReady === true) {
      readyProductIds.add(pid);
      unreadyMap.delete(pid);
    } else if (body.isReady === false) {
      readyProductIds.delete(pid);
      unreadyMap.set(pid, Date.now());
    } else {
      if (readyProductIds.has(pid)) {
        readyProductIds.delete(pid);
        unreadyMap.set(pid, Date.now());
      } else {
        readyProductIds.add(pid);
        unreadyMap.delete(pid);
      }
    }
    saveDiskCache();
    return res.status(200).json({ 
      success: true, 
      productId: pid, 
      isReady: readyProductIds.has(pid),
      readyProductIds: Array.from(readyProductIds)
    });
  }

  // ==========================================
  // 3. ADİSYON TÜMÜ HAZIR (Adisyo Prepared Bildirimi)
  // ==========================================
  if (action === 'mark-all-ready' || action === 'notify-adisyo' || (body.orderId && req.method === 'POST')) {
    const oidStr = String(body.orderId || '');
    if (oidStr.startsWith('bread_')) {
      loadDismissedBread();
      loadBreadRequests();
      loadDiskCache();
      dismissedBreadIds.add(oidStr);
      saveDismissedBread();
      internalBreadRequests = internalBreadRequests.filter(b => String(b.id) !== oidStr);
      saveBreadRequests();
      return res.status(200).json({ success: true, orderId: oidStr, isBreadRequest: true, ...getOrdersPayload() });
    }
    const oid = Number(body.orderId);
    const dKey = String(body.dismissKey || oid);
    if (oid) {
      loadPreparedOrders();
      preparedOrderIds.add(dKey);
      savePreparedOrders();
      isQuotaProtected = false;
      try {
        await fetch(`${ADISYO_BASE_URL}/Prepared`, {
          method: 'POST',
          headers: {
            'x-api-key': ADISYO_API_KEY,
            'x-api-secret': ADISYO_API_SECRET,
            'x-api-consumer': ADISYO_API_CONSUMER,
            'Content-Type': 'application/json',
            'User-Agent': 'Mozilla/5.0 (Deli-Napolitan-Kitchen-Display)'
          },
          body: JSON.stringify({ orderId: oid })
        });
      } catch (err) {
        console.error('[Adisyo Prepared API Error]', err);
      }
    }

    // O siparişe ait ürünleri de hazır hafızasından temizle
    const finishedOrder = cachedOrders.find(o => o.id === oid);
    if (finishedOrder && Array.isArray(finishedOrder.products)) {
      finishedOrder.products.forEach(p => {
        readyProductIds.delete(String(p.id));
        unreadyMap.delete(String(p.id));
      });
    }

    // Bizim kuyruktan da anında kaldır
    cachedOrders = cachedOrders.filter(o => o.id !== oid);
    saveDiskCache(true);
    return res.status(200).json({ success: true, orderId: oid, ...getOrdersPayload() });
  }

  // ==========================================
  // 4. MANUEL YENİLEME (sync-now)
  // ==========================================
  if (action === 'sync-now') {
    await fetchFromAdisyo(true);
    await fetchCompletedPizzasIfDue();
    return res.status(200).json(getOrdersPayload());
  }

  // ==========================================
  // 5. GENEL SORGULAMA (GET /api/orders)
  // ==========================================
  const now = Date.now();
  const lastCall = getLastAdisyoCallTime();
  if (now - lastCall >= 35000) {
    await fetchFromAdisyo(false);
  }
  await fetchCompletedPizzasIfDue();

  const payload = getOrdersPayload();

  // KRİTİK GÜVENLİK: Sadece kota sınırındayken VE henüz hiç başarılı tarama yapılmamışken 429 dön.
  // Ancak masalar meşru şekilde kapatıldıysa veya Adisyo başarılı taranmışsa asla 429 dönme!
  if (payload.count === 0 && (payload.isQuotaProtected || (payload.status && payload.status.includes('kota'))) && !payload.lastSyncSuccess && preparedOrderIds.size === 0) {
    return res.status(429).json({
      ...payload,
      error: 'Adisyo kota korumasında (beklemede)'
    });
  }

  return res.status(200).json(payload);
};
