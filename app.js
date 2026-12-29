'use strict';

/* ============================================================
   فحص المركبات — تطبيق محلي يعمل دون خادم
   البيانات: IndexedDB (سجلات + صور) — الإعدادات: localStorage
   ============================================================ */

const DB_NAME = 'diesel-inventory';
const DB_VERSION = 4;
const SETTINGS_KEY = 'diesel.settings.v2';
const LEGACY_SETTINGS_KEY = 'diesel.settings.v1';

/* مزامنة Supabase — المفتاح publishable آمن للنشر، والحماية عبر تسجيل دخول Auth + RLS. */
const SUPABASE_URL = 'https://kgtrsgvngfwczoyhkxdu.supabase.co';
const SUPABASE_PUBLISHABLE_KEY = 'sb_publishable_6thByMA0ByVdK6DqPsYFwg_W_2OAc9M';
const SUPABASE_USERS_TABLE = 'app_user_accounts';
const SUPABASE_INSPECTIONS_TABLE = 'app_inspections';
const SUPABASE_VEHICLES_TABLE = 'app_vehicles';
const SYNC_STORAGE_KEY = 'diesel.sync.v1';
const SYNC_DELETES_KEY = 'diesel.sync.deletes.v1';
const SYNC_AUTO_KEY = 'diesel.sync.auto.v1';
const SYNC_AUTO_INTERVAL = 5 * 60 * 1000;
const SYNC_BG_TAG = 'diesel-sync';
const SYNC_PERIODIC_TAG = 'diesel-sync-periodic';
const SYNC_SW_MESSAGE = 'diesel-sync-now';

const DEFAULT_CATEGORIES = [
  { id: 'A', name: 'كوتش', bus: true },
  { id: 'B', name: 'سيتي', bus: true },
  { id: 'C', name: 'ورشة مجهزة فيات', bus: false },
  { id: 'D', name: 'ورشة تويوتا', bus: false },
  { id: 'E', name: 'سيارة تانك ديزل', bus: false },
  { id: 'F', name: 'أوناش حافلات', bus: false },
];
const MAX_PHOTOS = 6;

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

const state = {
  db: null,
  records: [],
  inspections: [],
  vehicles: [],
  wash: [],
  fleetPage: 120,
  fleetSelected: new Set(),
  fleetFocus: null,
  editingVehicleId: null,
  settings: {
    categories: DEFAULT_CATEGORIES.map((category) => ({ ...category })),
    currency: 'ر.س',
    price: null,
    workers: [],
    location: { enabled: true, auto: false, maps: true },
  },
  editingId: null,
  editingPrice: null,
  editingInspId: null,
  editingWashId: null,
  washTypeDraft: new Set(),
  washWorkerDraft: new Set(),
  washTimeManual: false,
  filters: { q: '', type: '', status: '', item: '', itemStatus: '', from: '', to: '' },
  lightbox: { photos: [], index: 0, url: null, record: null },
};

let dieselPhotos = null;
let inspectionPhotos = null;
let washPhotos = null;
const locationTrackers = new Map();

const nf = new Intl.NumberFormat('en-US', { maximumFractionDigits: 2 });
const money = new Intl.NumberFormat('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

const uid = () =>
  crypto.randomUUID ? crypto.randomUUID() : `id-${Date.now()}-${Math.random().toString(16).slice(2)}`;

const esc = (value) =>
  String(value ?? '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));

const normalizeDigits = (value) => String(value ?? '')
  .replace(/[٠-٩]/g, (digit) => String('٠١٢٣٤٥٦٧٨٩'.indexOf(digit)))
  .replace(/[۰-۹]/g, (digit) => String('۰۱۲۳۴۵۶۷۸۹'.indexOf(digit)))
  .replace(/[０-９]/g, (digit) => String(digit.charCodeAt(0) - 0xFF10));

const pad = (n) => String(n).padStart(2, '0');

const categoryOf = (id) => state.settings.categories.find((category) => category.id === id) || null;
const categoryName = (record) => categoryOf(record.type)?.name || record.typeName || '—';
const busCategories = () => {
  const list = state.settings.categories.filter((category) => category.bus);
  return list.length ? list : state.settings.categories;
};

function categoryChip(record) {
  const index = state.settings.categories.findIndex((category) => category.id === record.type);
  const cls = index >= 0 ? `chip-c${(index % 4) + 1}` : 'chip-c4';
  return `<span class="chip ${cls}">${esc(categoryName(record))}</span>`;
}

function localDateKey(value) {
  const d = new Date(value);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function formatDateTime(value) {
  const d = new Date(value);
  return `${pad(d.getDate())}/${pad(d.getMonth() + 1)}/${d.getFullYear()} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function formatTime(value) {
  const d = new Date(value);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function arabicCount(count, one, two, few, many) {
  if (count === 1) return one;
  if (count === 2) return two;
  if (count >= 3 && count <= 10) return `${count} ${few}`;
  return `${count} ${many}`;
}

function relativeTime(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  const seconds = Math.max(0, Math.round((Date.now() - date.getTime()) / 1000));
  if (seconds < 45) return 'الآن';
  if (seconds < 3600) return `منذ ${arabicCount(Math.floor(seconds / 60), 'دقيقة', 'دقيقتين', 'دقائق', 'دقيقة')}`;
  if (seconds < 86400) return `منذ ${arabicCount(Math.floor(seconds / 3600), 'ساعة', 'ساعتين', 'ساعات', 'ساعة')}`;
  if (seconds < 604800) return `منذ ${arabicCount(Math.floor(seconds / 86400), 'يوم', 'يومين', 'أيام', 'يوم')}`;
  return formatDate(value);
}

function formatDate(value) {
  const d = new Date(value);
  return `${pad(d.getDate())}/${pad(d.getMonth() + 1)}/${d.getFullYear()}`;
}

function normalizeLocationSettings(value) {
  return {
    enabled: value?.enabled !== false,
    auto: value?.auto === true,
    maps: value?.maps !== false,
  };
}

function locationCoords(value) {
  const text = String(value || '').trim()
    .replace(/[٠-٩]/g, (digit) => String('٠١٢٣٤٥٦٧٨٩'.indexOf(digit)))
    .replace(/[۰-۹]/g, (digit) => String('۰۱۲۳۴۵۶۷۸۹'.indexOf(digit)));
  if (!text) return null;
  const patterns = [
    /^(-?\d{1,3}(?:\.\d+)?)\s*[,،]\s*(-?\d{1,3}(?:\.\d+)?)$/,
    /^(-?\d{1,3}(?:\.\d+)?)\s+(-?\d{1,3}(?:\.\d+)?)$/,
    /^geo:\s*(-?\d{1,3}(?:\.\d+)?)\s*[, ]\s*(-?\d{1,3}(?:\.\d+)?)$/i,
    /@(-?\d{1,3}(?:\.\d+)?),(-?\d{1,3}(?:\.\d+)?)/,
    /[?&](?:q|ll|query|center)=(-?\d{1,3}(?:\.\d+)?)(?:,|%2C)\s*(-?\d{1,3}(?:\.\d+)?)/i,
  ];
  for (const pattern of patterns) {
    const match = text.match(pattern);
    if (!match) continue;
    const lat = Number(match[1]);
    const lng = Number(match[2]);
    if (Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180) {
      return { lat, lng };
    }
  }
  return null;
}

function locationHref(value) {
  const coords = locationCoords(value);
  return coords ? `https://www.google.com/maps?q=${coords.lat},${coords.lng}` : '';
}

function locationMapHref(value) {
  const text = String(value || '').trim();
  if (!text) return '';
  return locationHref(text) || `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(text)}`;
}

function locationCell(value, at, plate = '', options = {}) {
  const text = String(value || '').trim();
  if (!text) return '<span class="no-photos">—</span>';
  const coords = locationCoords(text);
  const mapsEnabled = state.settings.location?.maps !== false;
  const href = mapsEnabled ? locationMapHref(text) : '';
  const title = at ? ` title="آخر تحديث: ${esc(formatDateTime(at))}"` : '';
  const valueHtml = `<a class="loc-link" href="${href || '#'}" data-loc-open="${esc(text)}" data-loc-plate="${esc(plate)}" aria-haspopup="dialog" target="_blank" rel="noopener"${coords ? ' dir="ltr"' : ''}${title}>${esc(text)}</a>`;
  const history = coords && plate && !options.history
    ? `<button class="loc-btn" type="button" data-loc-history="${esc(plate)}" title="سجل التتبع" aria-label="سجل التتبع">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 6h6l2 3h8"/><path d="M4 6v12h16V9"/><circle cx="9" cy="14" r="2"/><path d="M9 12V9"/></svg>
      </button>`
    : '';
  return `<span class="loc-cell">${valueHtml}<span class="loc-actions">
    <button class="loc-btn" type="button" data-loc-copy="${esc(text)}" title="نسخ الموقع" aria-label="نسخ الموقع">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V5a2 2 0 0 1 2-2h10"/></svg>
    </button>
    <button class="loc-btn" type="button" data-loc-share="${esc(text)}" data-loc-plate="${esc(plate)}" title="مشاركة الموقع" aria-label="مشاركة الموقع">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="18" cy="5" r="2.5"/><circle cx="6" cy="12" r="2.5"/><circle cx="18" cy="19" r="2.5"/><path d="m8.2 10.8 7.6-4.4M8.2 13.2l7.6 4.4"/></svg>
    </button>
    ${history}
  </span></span>`;
}

async function copyPlainText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {}
  const area = document.createElement('textarea');
  area.value = text;
  area.setAttribute('readonly', '');
  area.style.cssText = 'position:fixed;top:-1000px;opacity:0';
  document.body.appendChild(area);
  area.select();
  let copied = false;
  try {
    copied = document.execCommand('copy');
  } catch {}
  area.remove();
  return copied;
}

async function copyLocation(value) {
  const copied = await copyPlainText(String(value || '').trim());
  toast(copied ? 'تم نسخ الموقع' : 'تعذر نسخ الموقع');
}

function locationSharePayload(value, plate = '') {
  const coordsText = String(value || '').trim();
  const coords = locationCoords(coordsText);
  const href = locationMapHref(coordsText);
  const label = plate ? `موقع الحافلة ${plate}` : 'الموقع الحالي';
  const text = `${label}: ${coordsText}`;
  const message = href ? `${text}\n${href}` : text;
  return { coordsText, coords, href, label, text, message };
}

function openLocationShare(value, plate = '') {
  const data = locationSharePayload(value, plate);
  if (!data.coordsText) return;
  const dialog = $('#locationShareDialog');
  if (!dialog) {
    copyLocation(data.coordsText);
    return;
  }
  $('#locShareTitle').textContent = plate || 'الموقع الحالي';
  $('#locShareCoords').textContent = data.coordsText;
  $('#locShareMapBadge').textContent = plate || 'الموقع';
  const previewLink = $('#locSharePreviewLink');
  previewLink.href = data.href || '#';
  previewLink.hidden = !data.href;
  const maps = $('#locShareMaps');
  maps.href = data.href || '#';
  maps.hidden = !data.href;
  $('#locShareGmail').href = `https://mail.google.com/mail/?view=cm&fs=1&su=${encodeURIComponent(data.label)}&body=${encodeURIComponent(data.message)}`;
  $('#locShareWhatsapp').href = `https://wa.me/?text=${encodeURIComponent(data.message)}`;
  dialog.dataset.locShareHref = data.href;
  dialog.dataset.locShareText = data.text;
  dialog.dataset.locShareMessage = data.message;
  dialog.dataset.locShareLabel = data.label;
  $('#locShareNative').hidden = !navigator.share;
  $('#locShareNote').textContent = data.href
    ? 'رابط خرائط Google — شاركه عبر التطبيق المناسب.'
    : 'لا توجد إحداثيات، سيُشارك وصف الموقع كنص.';
  if (dialog.open) dialog.close();
  dialog.showModal();
}

async function shareLocation(value, plate = '') {
  openLocationShare(value, plate);
}

function locationHistoryFor(plate) {
  const key = plateKey(plate);
  if (!key) return [];
  const points = [];
  const add = (value, at, source, ref) => {
    if (!locationCoords(value)) return;
    const time = at && !Number.isNaN(new Date(at).getTime()) ? new Date(at).toISOString() : '';
    points.push({ value: String(value).trim(), at: time, source, ref });
  };
  state.records.forEach((record) => {
    if (plateKey(record.plate) === key) add(record.currentLocation, record.currentLocationAt || record.date, 'ديزل/جولة', record.id);
  });
  state.inspections.forEach((record) => {
    if (plateKey(record.plate) === key) add(record.currentLocation, record.currentLocationAt || record.date, 'بيان', record.id);
  });
  state.wash.forEach((record) => {
    if (plateKey(record.plate) === key) add(record.currentLocation, record.currentLocationAt || record.washTime, 'غسيل', record.id);
  });
  state.vehicles.forEach((vehicle) => {
    if ((vehicle.plateKey || plateKey(vehicle.plate)) === key) add(vehicle.currentLocation, vehicle.currentLocationAt, 'المركبة', vehicle.id);
  });
  const seen = new Set();
  return points
    .filter((point) => {
      const id = `${point.value}|${point.at}`;
      if (seen.has(id)) return false;
      seen.add(id);
      return true;
    })
    .sort((a, b) => new Date(b.at || 0) - new Date(a.at || 0))
    .slice(0, 80);
}

function openTracking(plate) {
  const dialog = $('#trackingDialog');
  if (!dialog) return;
  const points = locationHistoryFor(plate);
  $('#trackingTitle').textContent = `تتبع ${plate || 'الموقع'}`;
  $('#trackingMeta').textContent = points.length
    ? `${nf.format(points.length)} نقطة — آخر تحديث ${points[0].at ? relativeTime(points[0].at) : '—'}`
    : 'لا توجد نقاط تتبع محفوظة لهذه الحافلة';
  $('#trackingList').innerHTML = points.map((point) => `
    <div class="tracking-row">
      <div class="tracking-time">
        <strong>${point.at ? formatDateTime(point.at) : 'بدون وقت'}</strong>
        <small>${point.at ? relativeTime(point.at) : ''}${point.source ? ` · ${esc(point.source)}` : ''}</small>
      </div>
      <div class="tracking-loc">${locationCell(point.value, point.at, plate, { history: true })}</div>
    </div>`).join('');
  $('#trackingEmpty').hidden = points.length > 0;
  if (dialog.open) dialog.close();
  dialog.showModal();
}

let sharedPublicLocations = [];

function base64UrlFromBytes(bytes) {
  let binary = '';
  bytes.forEach((byte) => { binary += String.fromCharCode(byte); });
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function bytesFromBase64Url(code) {
  const base64 = String(code || '').replace(/-/g, '+').replace(/_/g, '/');
  const padded = base64 + '='.repeat((4 - (base64.length % 4)) % 4);
  const binary = atob(padded);
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

function parsePublicLocationRows(rows) {
  if (!Array.isArray(rows)) return null;
  return rows.map((row) => {
    if (!Array.isArray(row) || row.length < 3) return null;
    const lat = Number(row[1]);
    const lng = Number(row[2]);
    if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) return null;
    return { plate: String(row[0] || ''), lat, lng, at: String(row[3] || '') };
  }).filter(Boolean);
}

async function encodePublicLocations(rows) {
  const json = JSON.stringify(rows);
  const plain = `j${base64UrlFromBytes(new TextEncoder().encode(json))}`;
  if (plain.length <= 4000 || typeof CompressionStream !== 'function') return plain;
  try {
    const stream = new Blob([json]).stream().pipeThrough(new CompressionStream('gzip'));
    const buffer = await new Response(stream).arrayBuffer();
    return `g${base64UrlFromBytes(new Uint8Array(buffer))}`;
  } catch {
    return plain;
  }
}

async function decodePublicLocations(code) {
  try {
    const value = String(code || '');
    if (!value) return null;
    const kind = value[0];
    const payload = kind === 'g' || kind === 'j' ? value.slice(1) : value;
    let json;
    if (kind === 'g') {
      if (typeof DecompressionStream !== 'function') return null;
      const stream = new Blob([bytesFromBase64Url(payload)]).stream().pipeThrough(new DecompressionStream('gzip'));
      json = await new Response(stream).text();
    } else {
      json = new TextDecoder().decode(bytesFromBase64Url(payload));
    }
    return parsePublicLocationRows(JSON.parse(json));
  } catch {
    return null;
  }
}

function publicLocationRows() {
  return state.vehicles
    .filter((vehicle) => locationCoords(vehicle.currentLocation))
    .map((vehicle) => {
      const coords = locationCoords(vehicle.currentLocation);
      return [vehicle.plate || '', coords.lat, coords.lng, vehicle.currentLocationAt || ''];
    });
}

async function publicLocationsLink() {
  const rows = publicLocationRows();
  if (!rows.length) return '';
  const url = new URL(location.href);
  url.search = '';
  url.hash = '';
  url.searchParams.set('loc', await encodePublicLocations(rows));
  return url.href;
}

async function refreshPublicLocationLink() {
  const input = $('#locPublicLink');
  if (!input) return;
  let link = '';
  try {
    link = await publicLocationsLink();
  } catch {}
  input.value = link;
  input.placeholder = link ? '' : 'لا توجد إحداثيات محفوظة بعد';
  const copy = $('#locCopyPublic');
  const share = $('#locSharePublic');
  if (copy) copy.disabled = !link;
  if (share) share.disabled = !link;
}

async function shareLink(link, title) {
  if (!link) return;
  if (navigator.share) {
    try {
      await navigator.share({ title, url: link });
      return;
    } catch (error) {
      if (error?.name === 'AbortError') return;
    }
  }
  const copied = await copyPlainText(link);
  toast(copied ? 'تم نسخ الرابط' : 'تعذر نسخ الرابط');
}

async function copyPublicLocationLink() {
  const link = $('#locPublicLink')?.value || '';
  if (!link) return;
  const copied = await copyPlainText(link);
  toast(copied ? 'تم نسخ الرابط العام' : 'تعذر نسخ الرابط');
}

async function sharePublicLocationLink() {
  const link = $('#locPublicLink')?.value || '';
  if (!link) return;
  await shareLink(link, 'إحداثيات الحافلات والمركبات');
}

async function copyPublicLocations() {
  if (!sharedPublicLocations.length) return;
  const text = sharedPublicLocations.map((row) => {
    const href = `https://www.google.com/maps?q=${row.lat},${row.lng}`;
    return `${row.plate}: ${row.lat}, ${row.lng}\n${href}`;
  }).join('\n\n');
  const copied = await copyPlainText(text);
  toast(copied ? 'تم نسخ الإحداثيات' : 'تعذر نسخ الإحداثيات');
}

let publicLocationQuery = '';

function renderPublicList() {
  const list = $('#publicList');
  if (!list) return;
  const term = normalizeArabic(publicLocationQuery);
  const rows = sharedPublicLocations
    .filter((row) => !term || normalizeArabic(row.plate).includes(term))
    .sort((a, b) => a.plate.localeCompare(b.plate, 'ar'));
  list.innerHTML = rows.length ? rows.map((row) => {
    const coords = `${row.lat}, ${row.lng}`;
    const href = `https://www.google.com/maps?q=${row.lat},${row.lng}`;
    const at = row.at && !Number.isNaN(new Date(row.at).getTime()) ? row.at : '';
    return `<a class="public-row" href="${href}" data-loc-open="${esc(coords)}" data-loc-plate="${esc(row.plate || '')}" aria-haspopup="dialog" target="_blank" rel="noopener">
      <span class="public-row-main"><strong>${esc(row.plate || 'بدون رقم')}</strong><span dir="ltr">${coords}</span></span>
      <span class="public-row-side">${at ? `<span title="${formatDateTime(at)}">${relativeTime(at)}</span>` : ''}<span class="public-open">مشاركة الموقع</span></span>
    </a>`;
  }).join('') : '<p class="public-empty">لا توجد حافلات مطابقة للبحث.</p>';
  const meta = $('#publicMeta');
  if (meta) {
    const last = sharedPublicLocations
      .map((row) => new Date(row.at || 0))
      .filter((date) => !Number.isNaN(date.getTime()))
      .sort((a, b) => b - a)[0];
    meta.textContent = `${nf.format(rows.length)} من ${nf.format(sharedPublicLocations.length)} مركبة${last ? ` — آخر تحديث ${relativeTime(last)}` : ''}`;
  }
}

function renderPublicLocations(rows) {
  sharedPublicLocations = rows.slice();
  const view = $('#publicLocations');
  if (!view) return;
  renderPublicList();
  document.body.classList.add('public-mode');
  view.hidden = false;
}

function formatCoordinates(coords) {
  return `${Number(coords.latitude).toFixed(6)}, ${Number(coords.longitude).toFixed(6)}`;
}

function geoErrorMessage(error) {
  if (error?.code === 1) return 'تم رفض إذن الموقع — اسمح بالوصول من إعدادات المتصفح';
  if (error?.code === 2) return 'تعذر تحديد الموقع — تحقق من تشغيل GPS';
  if (error?.code === 3) return 'انتهت مهلة تحديد الموقع — حاول مرة أخرى';
  return 'تعذر تحديد الموقع الحالي';
}

function locationEnabled() {
  return state.settings.location?.enabled !== false;
}

function locationPlateFor(input) {
  const source = {
    visitCurrentLocation: 'visitPlate',
    currentLocation: 'plate',
    inspCurrentLocation: 'inspPlate',
    washCurrentLocation: 'washPlate',
    vehCurrentLocation: 'vehPlate',
  }[input?.id];
  return source ? String($(`#${source}`)?.value || '').trim() : '';
}

function locationToolsFor(input) {
  return input ? document.querySelector(`[data-loc-tools-for="${input.id}"]`) : null;
}

function applyPositionToInput(input, position) {
  if (!input || !position?.coords) return;
  input.value = formatCoordinates(position.coords);
  input.dataset.locationAt = new Date().toISOString();
  input.dataset.locationAccuracy = String(Math.round(Number(position.coords.accuracy) || 0));
  input.dataset.locationSource = 'gps';
  input.dataset.geoWrite = '1';
  input.dispatchEvent(new Event('input', { bubbles: true }));
  delete input.dataset.geoWrite;
  syncLocationTools(input);
}

function setLocationInputValue(input, value, at) {
  if (!input) return;
  input.value = value || '';
  delete input.dataset.locationAccuracy;
  if (input.value && at) input.dataset.locationAt = at;
  else delete input.dataset.locationAt;
  if (input.value) input.dataset.locationSource = 'saved';
  else delete input.dataset.locationSource;
  syncLocationTools(input);
}

function locationStatusFor(input) {
  const value = String(input?.value || '').trim();
  if (!locationEnabled()) return { text: 'الموقع الحالي معطّل من إعدادات مشاركة الموقع', tone: 'warn' };
  if (!value) return { text: 'لم يُحدد الموقع بعد', tone: '' };
  const coords = locationCoords(value);
  if (!coords) return { text: 'وصف موقع — استخدم «تحديد موقعي» لإضافة إحداثيات قابلة للتتبع', tone: 'warn' };
  const parts = [];
  if (locationTrackers.has(input.id)) parts.push('تتبع مباشر');
  const at = input.dataset.locationAt;
  if (at) parts.push(`آخر تحديث: ${relativeTime(at)}`);
  const accuracy = Number(input.dataset.locationAccuracy);
  if (Number.isFinite(accuracy) && accuracy > 0) parts.push(`الدقة ±${Math.round(accuracy)} م`);
  if (!parts.length) parts.push('إحداثيات جاهزة');
  return { text: parts.join(' · '), tone: 'ok' };
}

function syncLocationTools(input) {
  const tools = locationToolsFor(input);
  if (!tools) return;
  const value = String(input.value || '').trim();
  const map = tools.querySelector('[data-loc-map-input]');
  const copy = tools.querySelector('[data-loc-copy-input]');
  const share = tools.querySelector('[data-loc-share-input]');
  const clear = tools.querySelector('[data-loc-clear-input]');
  const track = tools.querySelector('[data-loc-track-input]');
  [map, copy, share, clear].forEach((button) => {
    if (button) button.disabled = !value;
  });
  const active = locationTrackers.has(input.id);
  if (track) {
    track.disabled = !locationEnabled();
    track.classList.toggle('is-on', active);
    track.setAttribute('aria-pressed', String(active));
    track.querySelector('span').textContent = active ? 'إيقاف التتبع' : 'تتبع مباشر';
    track.title = active ? 'إيقاف التتبع المباشر' : 'تتبع الموقع مباشرة';
  }
  const status = tools.querySelector('.loc-tools-status');
  if (status) {
    const info = locationStatusFor(input);
    status.textContent = info.text;
    status.className = `loc-tools-status${info.tone ? ` ${info.tone}` : ''}`;
  }
}

function enhanceLocationInputs() {
  $$('.location-input').forEach((wrap) => {
    if (wrap.dataset.locTools === '1') return;
    const input = wrap.querySelector('input[id]');
    if (!input) return;
    wrap.dataset.locTools = '1';
    const tools = document.createElement('div');
    tools.className = 'loc-tools';
    tools.dataset.locToolsFor = input.id;
    tools.innerHTML = `
      <button class="loc-tool" type="button" data-loc-map-input="${input.id}" disabled>
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 21s7-6.2 7-11a7 7 0 1 0-14 0c0 4.8 7 11 7 11z"/><circle cx="12" cy="10" r="2.5"/></svg>
        <span>الخريطة</span>
      </button>
      <button class="loc-tool" type="button" data-loc-copy-input="${input.id}" disabled>
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V5a2 2 0 0 1 2-2h10"/></svg>
        <span>نسخ</span>
      </button>
      <button class="loc-tool" type="button" data-loc-share-input="${input.id}" disabled>
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="18" cy="5" r="2.5"/><circle cx="6" cy="12" r="2.5"/><circle cx="18" cy="19" r="2.5"/><path d="m8.2 10.8 7.6-4.4M8.2 13.2l7.6 4.4"/></svg>
        <span>مشاركة</span>
      </button>
      <button class="loc-tool track" type="button" data-loc-track-input="${input.id}" disabled>
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="2.5"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3"/><circle cx="12" cy="12" r="7.5" opacity=".45"/></svg>
        <span>تتبع مباشر</span>
      </button>
      <button class="loc-tool" type="button" data-loc-clear-input="${input.id}" disabled>
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg>
        <span>مسح</span>
      </button>
      <span class="loc-tools-status" aria-live="polite"></span>`;
    wrap.insertAdjacentElement('afterend', tools);
    input.addEventListener('input', () => {
      if (!input.dataset.geoWrite) {
        input.dataset.locationSource = 'manual';
        delete input.dataset.locationAt;
        delete input.dataset.locationAccuracy;
      }
      syncLocationTools(input);
    });
    input.addEventListener('change', () => syncLocationTools(input));
    syncLocationTools(input);
  });
}

function startLocationTracking(input) {
  if (!input) return;
  if (locationTrackers.has(input.id)) {
    stopLocationTracking(input);
    return;
  }
  if (!locationEnabled()) {
    toast('الموقع الحالي معطّل من إعدادات مشاركة الموقع');
    return;
  }
  if (!navigator.geolocation) {
    toast('هذا المتصفح لا يدعم تحديد الموقع');
    return;
  }
  if (!window.isSecureContext) {
    toast('التتبع المباشر يعمل على HTTPS أو localhost فقط');
    return;
  }
  const watchId = navigator.geolocation.watchPosition(
    (position) => {
      applyPositionToInput(input, position);
      if (!input.dataset.trackToast) {
        input.dataset.trackToast = '1';
        toast('بدأ التتبع المباشر — يتم تحديث الموقع تلقائيًا');
      }
    },
    (error) => {
      stopLocationTracking(input, { silent: true });
      toast(geoErrorMessage(error));
    },
    { enableHighAccuracy: true, timeout: 15000, maximumAge: 5000 },
  );
  locationTrackers.set(input.id, watchId);
  syncLocationTools(input);
}

function stopLocationTracking(input, options = {}) {
  if (!input) return;
  const watchId = locationTrackers.get(input.id);
  if (watchId !== undefined) navigator.geolocation.clearWatch(watchId);
  locationTrackers.delete(input.id);
  delete input.dataset.trackToast;
  syncLocationTools(input);
  if (!options.silent) toast('تم إيقاف التتبع المباشر');
}

function stopAllLocationTracking() {
  [...locationTrackers.keys()].forEach((id) => {
    const input = $(`#${id}`);
    if (input) stopLocationTracking(input, { silent: true });
    else locationTrackers.delete(id);
  });
}

function fillCurrentLocation(target, options = {}) {
  const input = typeof target === 'string' ? $(target) : target;
  if (!input) return;
  if (!locationEnabled()) {
    toast('الموقع الحالي معطّل من إعدادات مشاركة الموقع');
    return;
  }
  if (!navigator.geolocation) {
    toast('هذا المتصفح لا يدعم تحديد الموقع');
    return;
  }
  if (!window.isSecureContext) {
    toast('تحديد الموقع يعمل على HTTPS أو localhost فقط');
    return;
  }
  const button = input.closest('.location-input')?.querySelector('[data-geo-target]');
  const original = button?.textContent || 'تحديد موقعي';
  if (button) {
    button.disabled = true;
    button.textContent = 'جارٍ التحديد…';
  }
  const finish = () => {
    if (!button) return;
    button.disabled = !locationEnabled();
    button.textContent = original;
  };
  navigator.geolocation.getCurrentPosition(
    (position) => {
      applyPositionToInput(input, position);
      finish();
      if (!options.silent) toast('تم تحديد الموقع الحالي');
    },
    (error) => {
      finish();
      if (!options.silent) toast(geoErrorMessage(error));
    },
    { enableHighAccuracy: true, timeout: 12000, maximumAge: 30000 },
  );
}

function maybeAutoFillLocation(view) {
  if (!locationEnabled() || !state.settings.location.auto) return;
  const selector = {
    visit: '#visitCurrentLocation',
    diesel: '#currentLocation',
    buses: '#inspCurrentLocation',
    wash: '#washCurrentLocation',
  }[view];
  if (!selector) return;
  const input = $(selector);
  if (!input || input.value.trim()) return;
  state.locationAutoTried ||= new Set();
  if (state.locationAutoTried.has(selector)) return;
  state.locationAutoTried.add(selector);
  fillCurrentLocation(input, { silent: true });
}

function applyLocationSettings() {
  const enabled = locationEnabled();
  document.body.dataset.locationEnabled = enabled ? '1' : '0';
  if (!enabled) stopAllLocationTracking();
  $$('[data-geo-target]').forEach((button) => {
    button.disabled = !enabled;
    button.title = enabled ? 'تحديد الموقع الحالي' : 'الموقع الحالي معطّل من إعدادات المشاركة';
  });
  $$('.location-input input[id]').forEach((input) => syncLocationTools(input));
}

function renderLocationSettings() {
  const { enabled, auto, maps } = state.settings.location || normalizeLocationSettings();
  if ($('#locEnabled')) $('#locEnabled').checked = enabled;
  if ($('#locAuto')) $('#locAuto').checked = auto;
  if ($('#locMaps')) $('#locMaps').checked = maps;
}

async function openLocationSettings() {
  renderLocationSettings();
  await refreshPublicLocationLink();
  $('#locationDialog')?.showModal();
}

function wireLocation() {
  document.addEventListener('click', (event) => {
    const openLink = event.target.closest('[data-loc-open]');
    if (openLink) {
      event.preventDefault();
      openLocationShare(openLink.dataset.locOpen, openLink.dataset.locPlate);
      return;
    }
    const copyButton = event.target.closest('[data-loc-copy]');
    if (copyButton) {
      event.preventDefault();
      copyLocation(copyButton.dataset.locCopy);
      return;
    }
    const shareButton = event.target.closest('[data-loc-share]');
    if (shareButton) {
      event.preventDefault();
      shareLocation(shareButton.dataset.locShare, shareButton.dataset.locPlate);
      return;
    }
    const historyButton = event.target.closest('[data-loc-history]');
    if (historyButton) {
      event.preventDefault();
      openTracking(historyButton.dataset.locHistory);
      return;
    }
    const mapInput = event.target.closest('[data-loc-map-input]');
    if (mapInput) {
      event.preventDefault();
      const input = $(`#${mapInput.dataset.locMapInput}`);
      const href = input ? locationMapHref(input.value) : '';
      if (href) window.open(href, '_blank', 'noopener');
      return;
    }
    const copyInput = event.target.closest('[data-loc-copy-input]');
    if (copyInput) {
      event.preventDefault();
      const input = $(`#${copyInput.dataset.locCopyInput}`);
      if (input) copyLocation(input.value);
      return;
    }
    const shareInput = event.target.closest('[data-loc-share-input]');
    if (shareInput) {
      event.preventDefault();
      const input = $(`#${shareInput.dataset.locShareInput}`);
      if (input) openLocationShare(input.value, locationPlateFor(input));
      return;
    }
    const trackInput = event.target.closest('[data-loc-track-input]');
    if (trackInput) {
      event.preventDefault();
      const input = $(`#${trackInput.dataset.locTrackInput}`);
      if (input) startLocationTracking(input);
      return;
    }
    const clearInput = event.target.closest('[data-loc-clear-input]');
    if (clearInput) {
      event.preventDefault();
      const input = $(`#${clearInput.dataset.locClearInput}`);
      if (!input) return;
      input.value = '';
      delete input.dataset.locationAt;
      delete input.dataset.locationAccuracy;
      delete input.dataset.locationSource;
      input.dispatchEvent(new Event('input', { bubbles: true }));
      syncLocationTools(input);
      toast('تم مسح الموقع');
      return;
    }
    const button = event.target.closest('[data-geo-target]');
    if (!button) return;
    event.preventDefault();
    fillCurrentLocation(button.dataset.geoTarget);
  });
  const shareDialog = $('#locationShareDialog');
  $('#locShareClose')?.addEventListener('click', () => shareDialog?.close());
  shareDialog?.addEventListener('click', (event) => {
    if (event.target === shareDialog) shareDialog.close();
  });
  $('#trackingClose')?.addEventListener('click', () => $('#trackingDialog')?.close());
  $('#trackingDialog')?.addEventListener('click', (event) => {
    if (event.target === event.currentTarget) event.currentTarget.close();
  });
  $('#locShareCopy')?.addEventListener('click', async () => {
    const value = shareDialog?.dataset.locShareHref || shareDialog?.dataset.locShareMessage || '';
    if (!value) return;
    const copied = await copyPlainText(value);
    toast(copied ? 'تم نسخ رابط الموقع' : 'تعذر نسخ الرابط');
  });
  $('#locShareNative')?.addEventListener('click', async () => {
    if (!navigator.share) return;
    const href = shareDialog?.dataset.locShareHref || '';
    try {
      await navigator.share({
        title: shareDialog?.dataset.locShareLabel || 'الموقع الحالي',
        text: shareDialog?.dataset.locShareText || '',
        ...(href ? { url: href } : {}),
      });
    } catch (error) {
      if (error?.name !== 'AbortError') toast('تعذر مشاركة الموقع');
    }
  });
  $('#fleetLocationSettings')?.addEventListener('click', openLocationSettings);
  $('#locPublicLink')?.addEventListener('focus', (event) => event.target.select());
  $('#locCopyPublic')?.addEventListener('click', copyPublicLocationLink);
  $('#locSharePublic')?.addEventListener('click', sharePublicLocationLink);
  $('#publicCopyAll')?.addEventListener('click', copyPublicLocations);
  $('#publicSearch')?.addEventListener('input', (event) => {
    publicLocationQuery = event.target.value;
    renderPublicList();
  });
  $('#publicShareLink')?.addEventListener('click', () => shareLink(location.href, 'إحداثيات الحافلات والمركبات'));
  $('#locationClose')?.addEventListener('click', () => $('#locationDialog')?.close());
  $('#locationDialog')?.addEventListener('click', (event) => {
    if (event.target === event.currentTarget) event.currentTarget.close();
  });
  $('#locationForm')?.addEventListener('submit', (event) => {
    event.preventDefault();
    state.settings.location = {
      enabled: Boolean($('#locEnabled')?.checked),
      auto: Boolean($('#locAuto')?.checked),
      maps: Boolean($('#locMaps')?.checked),
    };
    saveSettings();
    applySettings();
    refreshPublicLocationLink();
    $('#locationDialog')?.close();
    maybeAutoFillLocation(document.body.dataset.view || 'fleet');
    toast('تم حفظ إعدادات مشاركة الموقع');
  });
}

const compareRecords = (a, b) =>
  new Date(a.date) - new Date(b.date) || new Date(a.createdAt || 0) - new Date(b.createdAt || 0);

function nowInputValue(d = new Date()) {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function dateInputValue(value) {
  if (!value) return '';
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? '' : `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function dateOnlyIso(value) {
  if (!value) return null;
  const d = new Date(`${value}T12:00:00`);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

function expiryDate(value) {
  if (!value) return null;
  const date = /^\d{4}-\d{2}-\d{2}$/.test(String(value))
    ? new Date(`${value}T12:00:00`)
    : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

function expiryDaysLeft(value) {
  const date = expiryDate(value);
  if (!date) return null;
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  date.setHours(0, 0, 0, 0);
  return Math.round((date - today) / 86400000);
}

function expiryTone(value) {
  const days = expiryDaysLeft(value);
  if (days === null) return '';
  if (days <= 30) return 'red';
  if (days <= 60) return 'yellow';
  return 'green';
}

function expiryStatusText(value) {
  const days = expiryDaysLeft(value);
  if (days === null) return '';
  if (days < 0) return `منتهي منذ ${Math.abs(days)} يومًا`;
  if (days === 0) return 'ينتهي اليوم';
  if (days === 1) return 'ينتهي غدًا';
  return `متبقي ${days} يومًا`;
}

function expiryCell(value) {
  if (!value) return '<span dir="ltr">—</span>';
  const tone = expiryTone(value);
  return `<span class="expiry-date ${tone}" dir="ltr" title="${esc(expiryStatusText(value))}">${formatDate(value)}</span>`;
}

function paintExpiryInput(input) {
  if (!input) return;
  input.classList.remove('expiry-green', 'expiry-yellow', 'expiry-red');
  const tone = expiryTone(input.value);
  if (tone) input.classList.add(`expiry-${tone}`);
  input.title = input.value ? expiryStatusText(input.value) : '';
}

function paintExpiryInputs() {
  ['#inspFormExpiry', '#inspInspectionExpiry'].forEach((selector) => paintExpiryInput($(selector)));
}

function wireExpiryTones() {
  ['#inspFormExpiry', '#inspInspectionExpiry'].forEach((selector) => {
    const input = $(selector);
    if (!input) return;
    input.addEventListener('input', () => paintExpiryInput(input));
    input.addEventListener('change', () => paintExpiryInput(input));
  });
  paintExpiryInputs();
}

/* ---------------- IndexedDB ---------------- */
function openDB() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains('records')) db.createObjectStore('records', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('photos')) db.createObjectStore('photos', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('inspections')) db.createObjectStore('inspections', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('vehicles')) db.createObjectStore('vehicles', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('wash')) db.createObjectStore('wash', { keyPath: 'id' });
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
    request.onblocked = () => reject(new Error('قاعدة البيانات مفتوحة في تبويب آخر'));
  });
}

const idb = {
  req(request) {
    return new Promise((resolve, reject) => {
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  },
  store(name, mode = 'readonly') {
    return state.db.transaction(name, mode).objectStore(name);
  },
  all(name) { return this.req(this.store(name).getAll()); },
  get(name, key) { return this.req(this.store(name).get(key)); },
  put(name, value) { return this.req(this.store(name, 'readwrite').put(value)); },
  del(name, key) { return this.req(this.store(name, 'readwrite').delete(key)); },
  delMany(name, keys) {
    if (!keys.length) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const tx = state.db.transaction(name, 'readwrite');
      const store = tx.objectStore(name);
      keys.forEach((key) => store.delete(key));
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error || new Error('transaction aborted'));
    });
  },
  clear(name) { return this.req(this.store(name, 'readwrite').clear()); },
  putMany(name, items) {
    if (!items.length) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const tx = state.db.transaction(name, 'readwrite');
      const store = tx.objectStore(name);
      items.forEach((item) => store.put(item));
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error || new Error('transaction aborted'));
    });
  },
  replaceAll(data) {
    const stores = ['records', 'photos', 'inspections', 'vehicles', 'wash'];
    return new Promise((resolve, reject) => {
      const tx = state.db.transaction(stores, 'readwrite');
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error || new Error('transaction aborted'));
      stores.forEach((name) => tx.objectStore(name).clear());
      stores.forEach((name) => {
        for (const item of data[name] || []) tx.objectStore(name).put(item);
      });
    });
  },
};

/* ---------------- images ---------------- */
async function loadBitmap(file) {
  if ('createImageBitmap' in window) {
    try { return await createImageBitmap(file, { imageOrientation: 'from-image' }); } catch (_) { /* fall through */ }
    try { return await createImageBitmap(file); } catch (_) { /* fall through */ }
  }
  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
    return img;
  } catch (error) {
    URL.revokeObjectURL(url);
    throw error;
  }
}

function scaleCanvas(source, maxSide) {
  const width = source.width || source.naturalWidth;
  const height = source.height || source.naturalHeight;
  const ratio = Math.min(1, maxSide / Math.max(width, height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(width * ratio));
  canvas.height = Math.max(1, Math.round(height * ratio));
  const ctx = canvas.getContext('2d');
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(source, 0, 0, canvas.width, canvas.height);
  return canvas;
}

const toBlob = (canvas, quality) =>
  new Promise((resolve) => canvas.toBlob((blob) => resolve(blob), 'image/jpeg', quality));

function blobToDataURL(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

function dataURLToBlob(dataURL) {
  const [meta, base64] = String(dataURL).split(',');
  const mime = /data:([^;]+)/.exec(meta)?.[1] || 'image/jpeg';
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return new Blob([bytes], { type: mime });
}

async function processImage(file) {
  const bitmap = await loadBitmap(file);
  const full = scaleCanvas(bitmap, 1600);
  const thumb = scaleCanvas(bitmap, 320);
  const [blob, thumbBlob] = await Promise.all([toBlob(full, 0.82), toBlob(thumb, 0.62)]);
  if (bitmap.close) bitmap.close();
  return { blob, thumb: await blobToDataURL(thumbBlob), name: file.name || 'صورة' };
}

/* ---------------- settings ---------------- */
const KPI_ICONS = {
  bus: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M4 6h16v10H4z"/><path d="M7 16v3M17 16v3"/><circle cx="8" cy="19" r="1.6"/><circle cx="16" cy="19" r="1.6"/><path d="M8 10h8"/></svg>',
  wrench: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z"/></svg>',
  tank: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M3 7h11v9H3z"/><path d="M14 10h4l3 3v3h-7"/><circle cx="7" cy="18" r="1.6"/><circle cx="18" cy="18" r="1.6"/></svg>',
  crane: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M4 21V5h13"/><path d="M4 5l6 5"/><path d="M17 5v6"/><path d="M14 11h6"/><path d="M2 21h20"/></svg>',
  drop: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3s6 6.5 6 10a6 6 0 0 1-12 0c0-3.5 6-10 6-10z"/></svg>',
  money: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="6" width="18" height="12" rx="2"/><circle cx="12" cy="12" r="2.5"/><path d="M6 12h.01M18 12h.01"/></svg>',
};

function categoryIcon(category) {
  if (category.bus) return KPI_ICONS.bus;
  if (/ورشة/.test(category.name)) return KPI_ICONS.wrench;
  if (/تانك|صهريج/.test(category.name)) return KPI_ICONS.tank;
  if (/ونش|أوناش/.test(category.name)) return KPI_ICONS.crane;
  return KPI_ICONS.drop;
}

function kpiCard({ cls, icon, label, value, unit, subHtml, id, unitId, valueId }) {
  const valueAttr = id ? ` id="kpi-${esc(id)}-liters"` : (valueId ? ` id="${valueId}"` : '');
  return `<article class="kpi ${cls}">
    <div class="kpi-icon" aria-hidden="true">${icon}</div>
    <div class="kpi-body">
      <span class="kpi-label"${id ? ` id="kpi-${esc(id)}-name"` : ''}>${esc(label)}</span>
      <strong class="kpi-value"><span${valueAttr}>${value}</span><small${unitId ? ` id="${unitId}"` : ''}>${esc(unit)}</small></strong>
      <span class="kpi-sub">${subHtml}</span>
    </div>
  </article>`;
}

function loadSettings() {
  try {
    const saved = JSON.parse(localStorage.getItem(SETTINGS_KEY) || 'null');
    const savedWorkers = Array.isArray(saved?.workers)
      ? [...new Set(saved.workers.map((name) => cleanWashWorkerName(name)).filter(Boolean))]
      : [];
    if (saved && Array.isArray(saved.categories) && saved.categories.length) {
      state.settings = {
        categories: saved.categories.map((category, index) => ({
          id: category.id || `cat-${index}`,
          name: String(category.name || '').trim() || `وحدة ${index + 1}`,
          bus: Boolean(category.bus),
        })),
        currency: saved.currency || 'ر.س',
        price: Number.isFinite(saved.price) && saved.price > 0 ? saved.price : null,
        workers: savedWorkers,
        location: normalizeLocationSettings(saved.location),
      };
      return;
    }
    state.settings.workers = savedWorkers;
    state.settings.location = normalizeLocationSettings(saved?.location);
    const legacy = JSON.parse(localStorage.getItem(LEGACY_SETTINGS_KEY) || 'null');
    if (legacy) {
      state.settings.categories = state.settings.categories.map((category) => {
        if (category.id === 'A' && legacy.A) return { ...category, name: legacy.A };
        if (category.id === 'B' && legacy.B) return { ...category, name: legacy.B };
        return category;
      });
      state.settings.currency = legacy.currency || 'ر.س';
    }
  } catch (_) { /* ignore corrupt settings */ }
}

function saveSettings() {
  localStorage.setItem(SETTINGS_KEY, JSON.stringify(state.settings));
}

function syncStickyTop() {
  const bar = document.querySelector('.topbar');
  const topline = document.querySelector('.topline');
  const compact = window.matchMedia('(max-width:760px)').matches;
  const top = bar && !compact ? Math.round(bar.getBoundingClientRect().height) : 0;
  const total = top + (topline ? Math.round(topline.getBoundingClientRect().height) : 0);
  document.documentElement.style.setProperty('--sticky-top', `${top}px`);
  document.documentElement.style.setProperty('--sticky-offset', `${total + 12}px`);
}

function watchStickyTopline() {
  const topline = document.querySelector('.topline');
  if (!topline) return;
  const offset = () => parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--sticky-top')) || 0;
  const update = () => topline.classList.toggle('stuck', topline.getBoundingClientRect().top <= offset() + 1);
  window.addEventListener('scroll', update, { passive: true });
  window.addEventListener('resize', () => { syncStickyTop(); update(); });
  if ('ResizeObserver' in window) {
    new ResizeObserver(() => { syncStickyTop(); update(); }).observe(topline);
  }
  update();
}

function renderPriceBar() {
  const input = $('#globalPrice');
  if (!input) return;
  const price = globalPrice();
  input.value = price === null ? '' : String(price);
  const unit = $('#globalPriceUnit');
  if (unit) unit.textContent = state.settings.currency;
}

function inferPriceFromRecords() {
  if (globalPrice() !== null || !state.records.length) return;
  const latest = state.records
    .filter((record) => Number(record.price) > 0)
    .sort((a, b) => new Date(b.date) - new Date(a.date))[0];
  if (!latest) return;
  state.settings.price = Number(latest.price);
  saveSettings();
  renderPriceBar();
  updateTotal();
}

function onPriceInput(event) {
  if (!can('price')) {
    event.target.value = globalPrice() === null ? '' : String(globalPrice());
    toast('لا تملك صلاحية تعديل سعر اللتر');
    return;
  }
  const raw = parseFloat(event.target.value);
  state.settings.price = Number.isFinite(raw) && raw > 0 ? raw : null;
  saveSettings();
  updateTotal();
  state.records = state.records.map(applyCurrentPrice);
  renderAll();
  if (visit.step === 3) renderVisitSummary();
}

function renderTypeChips() {
  paintTypeNote('#dieselTypeNote', $('#entryForm')?.plate?.value || '');
}

function inspWashReference() {
  const value = $('#inspDate')?.value;
  const date = value ? new Date(value) : new Date();
  return Number.isNaN(date.getTime()) ? new Date() : date;
}

function renderInspWashStatus() {
  paintWashStatus('#inspWashStatus', $('#inspectionForm')?.inspPlate?.value || '', inspWashReference());
}

function renderInspTypeChips() {
  paintTypeNote('#inspTypeNote', $('#inspectionForm')?.inspPlate?.value || '');
  renderInspWashStatus();
}

function renderFilterOptions() {
  const fill = (selector, list) => {
    const select = $(selector);
    if (!select) return;
    const current = select.value;
    select.innerHTML = `<option value="">كل الأنواع</option>${list
      .map((category) => `<option value="${esc(category.id)}">${esc(category.name)}</option>`).join('')}`;
    if (list.some((category) => category.id === current)) select.value = current;
  };
  fill('#gType', state.settings.categories);
  const itemSelect = $('#gItem');
  if (itemSelect) {
    const current = state.filters.item;
    itemSelect.innerHTML = `<option value="">كل البنود</option>${INSPECTION_ITEMS
      .map((item) => `<option value="${item.key}">${esc(item.label)}</option>`).join('')}`;
    itemSelect.value = INSPECTION_ITEMS.some((item) => item.key === current) ? current : '';
  }
  if (state.filters.type && !categoryOf(state.filters.type)) state.filters.type = '';
}

function applySettings() {
  renderPriceBar();
  applyLocationSettings();
  renderFleetOptions();
  renderTypeChips();
  renderInspTypeChips();
  renderFilterOptions();
  renderKpis(filteredRecords());
  renderFleet();
}

function renderSettingsCategories() {
  $('#catList').innerHTML = state.settings.categories.map((category) => `
    <div class="cat-row" data-id="${esc(category.id)}">
      <input class="cat-name" type="text" maxlength="30" value="${esc(category.name)}" aria-label="اسم الوحدة" required>
      <label class="cat-bus"><input type="checkbox"${category.bus ? ' checked' : ''}> حافلة</label>
      <button class="icon-btn danger" type="button" data-act="del-cat" aria-label="حذف الوحدة" title="حذف">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18"/><path d="M8 6V4h8v2"/><path d="M19 6l-1 14H6L5 6"/><path d="M10 11v5M14 11v5"/></svg>
      </button>
    </div>`).join('');
}

/* ---------------- photo picker ---------------- */
class PhotoPicker {
  constructor({ dropzone, input, cameraButton, cameraInput, list, count, max = MAX_PHOTOS }) {
    this.dropzone = $(dropzone);
    this.input = $(input);
    this.cameraButton = cameraButton ? $(cameraButton) : null;
    this.cameraInput = cameraInput ? $(cameraInput) : null;
    this.list = $(list);
    this.count = $(count);
    this.max = max;
    this.photos = [];
    this.wire();
  }

  wire() {
    this.dropzone.addEventListener('click', () => this.input.click());
    this.dropzone.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        this.input.click();
      }
    });
    this.input.addEventListener('change', async (event) => {
      await this.addFiles(event.target.files);
      event.target.value = '';
    });
    if (this.cameraButton && this.cameraInput) {
      this.cameraButton.addEventListener('click', () => this.cameraInput.click());
      this.cameraInput.addEventListener('change', async (event) => {
        await this.addFiles(event.target.files);
        event.target.value = '';
      });
    }
    ['dragenter', 'dragover'].forEach((type) => this.dropzone.addEventListener(type, (event) => {
      event.preventDefault();
      this.dropzone.classList.add('dragover');
    }));
    ['dragleave', 'drop'].forEach((type) => this.dropzone.addEventListener(type, (event) => {
      event.preventDefault();
      this.dropzone.classList.remove('dragover');
    }));
    this.dropzone.addEventListener('drop', async (event) => {
      if (event.dataTransfer?.files?.length) await this.addFiles(event.dataTransfer.files);
    });
    this.list.addEventListener('click', (event) => {
      const button = event.target.closest('.del');
      if (!button) return;
      this.photos.splice(Number(button.dataset.index), 1);
      this.render();
    });
  }

  set(photos) {
    this.photos = (photos || []).map((photo) => ({ ...photo }));
    this.render();
  }

  async addFiles(fileList) {
    const files = Array.from(fileList || []).filter((file) => file.type.startsWith('image/'));
    if (!files.length) return;
    if (this.photos.length + files.length > this.max) toast(`الحد الأقصى ${this.max} صور`);
    for (const file of files) {
      if (this.photos.length >= this.max) break;
      try {
        this.photos.push(await processImage(file));
        this.render();
      } catch (error) {
        console.error(error);
        toast(`تعذر معالجة الصورة: ${file.name}`);
      }
    }
  }

  render() {
    this.list.innerHTML = this.photos.map((photo, index) => `
      <figure class="thumb">
        <img src="${esc(photo.thumb)}" alt="${esc(photo.name)}">
        ${photo.id ? '<span class="tag">محفوظة</span>' : ''}
        <button class="del" type="button" data-index="${index}" aria-label="حذف الصورة">×</button>
      </figure>`).join('');
    this.count.textContent = `${this.photos.length} من ${this.max} صور`;
  }
}

/* ---------------- plate OCR scanner ---------------- */
const PLATE_SCAN_LIMIT = 8;

const scanDigits = (value) => normalizeDigits(value);

const cleanScanText = (value) => scanDigits(value)
  .replace(/[\u064B-\u065F\u0670\u0640]/g, '')
  .replace(/[|_]+/g, ' ')
  .replace(/[^\u0621-\u064A0-9\s]+/g, ' ')
  .replace(/\s+/g, ' ')
  .trim();

const scanKey = (value) => normalizeArabic(scanDigits(value)).replace(/\s+/g, '').toLowerCase();
const scanDigitGroups = (value) => scanDigits(value).match(/\d{2,6}/g) || [];

function scanPlateSegments(text) {
  const cleaned = cleanScanText(text);
  const segments = [];
  const pattern = /([\u0621-\u064A](?:\s+[\u0621-\u064A]){0,5}\s*\d{2,6})/g;
  let match;
  while ((match = pattern.exec(cleaned))) segments.push(match[1].trim());
  segments.push(...scanDigitGroups(cleaned));
  if (cleaned) segments.push(cleaned);
  return segments;
}

function scanVehicleMatches(text) {
  const key = scanKey(text);
  const digits = [...new Set(scanDigitGroups(text))];
  const letters = key.replace(/\d/g, '');
  if (!key) return [];
  return state.vehicles.map((vehicle) => {
    const vehicleKey = scanKey(vehicle.plate);
    if (!vehicleKey) return { vehicle, score: 0 };
    let score = 0;
    if (vehicleKey === key) score += 100;
    else if (vehicleKey.includes(key) || key.includes(vehicleKey)) score += 35;
    const vehicleDigits = [...new Set(scanDigitGroups(vehicle.plate))];
    digits.forEach((digit) => {
      if (vehicleDigits.includes(digit)) score += 30;
      else if (vehicleDigits.some((value) => value.includes(digit) || digit.includes(value))) score += 8;
    });
    if (digits.length && digits.every((digit) => vehicleDigits.includes(digit))) score += 40;
    const vehicleLetters = vehicleKey.replace(/\d/g, '');
    if (letters && vehicleLetters) {
      const common = [...new Set(letters)].filter((letter) => vehicleLetters.includes(letter)).length;
      score += common * 2;
    }
    return { vehicle, score };
  }).filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score || String(a.vehicle.plate).localeCompare(String(b.vehicle.plate), 'ar'))
    .slice(0, PLATE_SCAN_LIMIT);
}

function scanConfidentMatch(vehicles) {
  const best = vehicles[0];
  const second = vehicles[1];
  if (!best || best.score < 60) return null;
  if (second && second.score >= best.score) return null;
  return best;
}

function scanCandidates(text) {
  const vehicles = scanVehicleMatches(text);
  const list = [];
  const seen = new Set();
  const add = (value, label, vehicle = false, score = 0) => {
    const clean = cleanScanText(value);
    const key = scanKey(clean);
    if (!clean || !key || seen.has(key)) return;
    seen.add(key);
    list.push({ value: clean, label, vehicle, score });
  };
  vehicles.forEach((entry) => add(entry.vehicle.plate, 'مطابقة مركبة', true, entry.score));
  scanPlateSegments(text).forEach((segment) => add(segment, 'من الصورة'));
  const best = scanConfidentMatch(vehicles);
  return {
    list: list.slice(0, PLATE_SCAN_LIMIT),
    vehicles,
    bestMatch: best ? best.vehicle : null,
    bestText: best ? best.vehicle.plate : cleanScanText(text),
  };
}

function renderPlateScanCandidates(list, selected = '') {
  const host = $('#plateScanCandidates');
  if (!host) return;
  const selectedKey = selected ? scanKey(selected) : '';
  host.innerHTML = list.map((candidate) => {
    const active = selectedKey && scanKey(candidate.value) === selectedKey;
    return `
    <button class="plate-scan-candidate${candidate.vehicle ? ' is-vehicle' : ''}${active ? ' on' : ''}" type="button" data-value="${esc(candidate.value)}" role="listitem" aria-pressed="${active ? 'true' : 'false'}">
      <span>${esc(candidate.value)}</span>
      <small>${esc(candidate.label)}</small>
    </button>`;
  }).join('');
}

function setPlateScanStatus(text, kind = '') {
  const host = $('#plateScanStatus');
  if (!host) return;
  host.textContent = text;
  host.classList.toggle('is-busy', kind === 'busy');
  host.classList.toggle('is-ok', kind === 'ok');
  host.classList.toggle('is-error', kind === 'error');
}

const PLATE_OCR_MAX_SIDE = 1800;
const PLATE_OCR_PHASES = [
  ['loading tesseract core', 'جارٍ تحميل محرك القراءة…'],
  ['initializing tesseract', 'جارٍ تهيئة محرك القراءة…'],
  ['loading language traineddata', 'جارٍ تحميل بيانات اللغة العربية…'],
  ['initializing api', 'جارٍ تجهيز قارئ اللوحة…'],
];

function plateOcrPhase(status) {
  const text = String(status || '').toLowerCase();
  const match = PLATE_OCR_PHASES.find(([key]) => text.includes(key));
  return match ? match[1] : '';
}

async function ocrAssetsCached() {
  if (!('caches' in window)) return true;
  try {
    const url = new URL('./vendor/tesseract/ara.traineddata.gz', location.href).href;
    return Boolean(await caches.match(url));
  } catch {
    return true;
  }
}

const PlateScanner = {
  targetId: '',
  runId: 0,
  workerPromise: null,
  previewUrl: '',
  busy: false,
  preloading: false,
  quick: false,
  quickButton: null,

  async open(targetId, file = null) {
    const target = document.getElementById(targetId);
    const dialog = $('#plateScanDialog');
    if (!target || !dialog) return;
    this.targetId = targetId;
    this.quick = false;
    this.runId += 1;
    this.busy = false;
    this.releasePreview();
    const fileInput = $('#plateScanFile');
    if (fileInput) fileInput.value = '';
    const preview = $('#plateScanPreviewWrap');
    if (preview) preview.hidden = true;
    const image = $('#plateScanPreview');
    if (image) image.removeAttribute('src');
    const text = $('#plateScanText');
    if (text) text.value = '';
    renderPlateScanCandidates([]);
    const hint = $('#plateScanHint');
    if (hint) hint.hidden = true;
    setPlateScanStatus('التقط صورة للوحة أو أدخل الرقم يدويًا.');
    if (!dialog.open) dialog.showModal();
    setTimeout(() => $('#plateScanPick')?.focus(), 60);
    this.preload();
    if (file) await this.scan(file);
  },

  async preload() {
    if (this.workerPromise || !window.Tesseract) return;
    this.preloading = true;
    const cached = await ocrAssetsCached();
    if (!this.busy) {
      setPlateScanStatus(
        cached
          ? 'جارٍ تجهيز محرك القراءة…'
          : 'أول مرة: يتم تنزيل محرك القراءة واللغة — قد يستغرق قليلًا…',
        'busy',
      );
    }
    try {
      await this.worker();
      if (!this.busy) setPlateScanStatus('التقط صورة للوحة أو أدخل الرقم يدويًا.');
    } catch {
      if (!this.busy) setPlateScanStatus('تعذر تجهيز محرك القراءة — جرّب صورة أو أدخل الرقم يدويًا.', 'error');
    } finally {
      this.preloading = false;
    }
  },

  close() {
    this.runId += 1;
    this.busy = false;
    this.quick = false;
    if (this.quickButton) {
      this.quickButton.classList.remove('is-scanning');
      this.quickButton.removeAttribute('aria-busy');
      this.quickButton.title = 'مسح فوري لرقم الحافلة';
    }
    this.quickButton = null;
    this.targetId = '';
    this.releasePreview();
    const dialog = $('#plateScanDialog');
    if (dialog?.open) dialog.close();
  },

  releasePreview() {
    if (this.previewUrl) URL.revokeObjectURL(this.previewUrl);
    this.previewUrl = '';
  },

  async worker() {
    if (!window.Tesseract) throw new Error('Tesseract غير متاح');
    if (!this.workerPromise) {
      const base = new URL('./vendor/tesseract/', location.href).href;
      this.workerPromise = Tesseract.createWorker('ara', 1, {
        workerPath: new URL('worker.min.js', base).href,
        corePath: new URL('core/', base).href,
        langPath: base,
        logger: (message) => {
          if (!this.busy && !this.preloading) return;
          if (message.status === 'recognizing text') {
            const percent = Math.round(Number(message.progress || 0) * 100);
            if (this.quick) {
              if (this.quickButton) this.quickButton.title = `جارٍ قراءة اللوحة… ${percent}%`;
              return;
            }
            setPlateScanStatus(`جارٍ قراءة الرقم… ${percent}%`, 'busy');
            return;
          }
          const phase = plateOcrPhase(message.status);
          if (phase) setPlateScanStatus(phase, 'busy');
        },
      }).then(async (worker) => {
        await worker.setParameters({
          tessedit_pageseg_mode: Number(Tesseract.PSM?.SPARSE_TEXT ?? 11),
          preserve_interword_spaces: '1',
        });
        return worker;
      }).catch((error) => {
        this.workerPromise = null;
        throw error;
      });
    }
    return this.workerPromise;
  },

  async recognize(file, runId) {
    const original = await this.prepareImage(file, { enhance: false });
    if (runId !== this.runId) return '';
    if (!this.quick) setPlateScanStatus('جارٍ قراءة الرقم… 0%', 'busy');
    const worker = await this.worker(runId);
    if (runId !== this.runId) return '';
    const first = await worker.recognize(original);
    if (runId !== this.runId) return '';
    let text = cleanScanText(first?.data?.text || '');
    if (this.needsEnhance(text)) {
      if (!this.quick) setPlateScanStatus('جارٍ تحسين الصورة وقراءتها…', 'busy');
      const enhanced = await this.prepareImage(file, { enhance: true });
      if (runId !== this.runId) return '';
      const second = await worker.recognize(enhanced);
      if (runId !== this.runId) return '';
      const enhancedText = cleanScanText(second?.data?.text || '');
      if (this.textScore(enhancedText) > this.textScore(text)) text = enhancedText;
    }
    return text;
  },

  async quickScan(targetId, file) {
    const target = document.getElementById(targetId);
    if (!target || !file) return;
    if (!String(file.type || '').startsWith('image/')) {
      toast('اختر صورة واضحة للوحة');
      return;
    }
    if (this.busy) return;
    this.busy = true;
    this.quick = true;
    this.targetId = targetId;
    const button = document.querySelector(`.plate-scan-btn[data-scan-target="${targetId}"]`);
    this.quickButton = button;
    button?.classList.add('is-scanning');
    button?.setAttribute('aria-busy', 'true');
    toast('جارٍ قراءة اللوحة ومطابقتها…');
    const runId = ++this.runId;
    this.releasePreview();
    try {
      const text = await this.recognize(file, runId);
      if (runId !== this.runId) return;
      const result = scanCandidates(text);
      if (result.bestMatch) {
        this.applyValue(target, result.bestMatch.plate);
        toast(`تمت مطابقة رقم الحافلة: ${result.bestMatch.plate}`);
        return;
      }
      if (!text) {
        toast('لم نتعرف على رقم واضح — أعد التصوير أو اكتب الرقم');
        return;
      }
      await this.open(targetId);
      const textField = $('#plateScanText');
      if (textField) textField.value = result.bestText;
      renderPlateScanCandidates(result.list, result.bestText);
      setPlateScanStatus('لم نجد مطابقة مؤكدة — راجع الرقم أو اختر من الاقتراحات.', 'error');
    } catch (error) {
      console.error(error);
      if (runId === this.runId) toast('تعذر قراءة الصورة — أعد التصوير أو اكتب الرقم');
    } finally {
      this.busy = false;
      this.quick = false;
      if (button) {
        button.classList.remove('is-scanning');
        button.removeAttribute('aria-busy');
        button.title = 'مسح فوري لرقم الحافلة';
      }
      this.quickButton = null;
    }
  },

  async scan(file) {
    if (!file || !String(file.type || '').startsWith('image/')) {
      setPlateScanStatus('اختر صورة واضحة للوحة.', 'error');
      return;
    }
    if (this.busy) return;
    this.busy = true;
    const runId = ++this.runId;
    this.releasePreview();
    this.previewUrl = URL.createObjectURL(file);
    const preview = $('#plateScanPreview');
    const wrap = $('#plateScanPreviewWrap');
    if (preview) preview.src = this.previewUrl;
    if (wrap) wrap.hidden = false;
    const hint = $('#plateScanHint');
    if (hint) hint.hidden = true;
    setPlateScanStatus('جارٍ تجهيز الصورة…', 'busy');
    try {
      const text = await this.recognize(file, runId);
      if (runId !== this.runId) return;
      const result = scanCandidates(text);
      const textField = $('#plateScanText');
      if (textField) textField.value = result.bestText;
      renderPlateScanCandidates(result.list, result.bestText);
      if (!text) {
        setPlateScanStatus('لم نتعرف على رقم واضح — جرّب صورة أقرب أو أدخل الرقم يدويًا.', 'error');
        return;
      }
      setPlateScanStatus(`تمت القراءة${result.vehicles.length ? ` — ${result.vehicles.length} مطابقة مركبة` : ''}. راجع الرقم واختر الأنسب.`, 'ok');
    } catch (error) {
      console.error(error);
      if (runId === this.runId) setPlateScanStatus('تعذر قراءة الصورة — أعد التصوير أو أدخل الرقم يدويًا.', 'error');
    } finally {
      if (runId === this.runId) {
        this.busy = false;
        const previewWrap = $('#plateScanPreviewWrap');
        if (previewWrap) previewWrap.hidden = true;
        const image = $('#plateScanPreview');
        if (image) image.removeAttribute('src');
        this.releasePreview();
      }
    }
  },

  applyValue(target, value) {
    target.value = value;
    target.dispatchEvent(new Event('input', { bubbles: true }));
    target.dispatchEvent(new Event('change', { bubbles: true }));
    target.focus();
    if ($('#plateScanDialog')?.open) this.close();
  },

  textScore(text) {
    const digits = scanDigitGroups(text).join('').length;
    const letters = cleanScanText(text).replace(/\d/g, '').length;
    return digits * 4 + letters;
  },

  needsEnhance(text) {
    return !text || scanDigitGroups(text).length < 2;
  },

  async prepareImage(file, options = {}) {
    const enhance = options.enhance !== false;
    const url = URL.createObjectURL(file);
    try {
      const image = await new Promise((resolve, reject) => {
        const img = new Image();
        img.onload = () => resolve(img);
        img.onerror = () => reject(new Error('تعذر فتح الصورة'));
        img.src = url;
      });
      const longest = Math.max(1, image.naturalWidth, image.naturalHeight);
      const scale = Math.min(2.4, PLATE_OCR_MAX_SIDE / longest);
      const width = Math.max(1, Math.round(image.naturalWidth * scale));
      const height = Math.max(1, Math.round(image.naturalHeight * scale));
      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      const context = canvas.getContext('2d', { willReadFrequently: enhance });
      context.drawImage(image, 0, 0, width, height);
      if (enhance) {
        const pixels = context.getImageData(0, 0, width, height);
        const data = pixels.data;
        for (let index = 0; index < data.length; index += 4) {
          const gray = data[index] * 0.299 + data[index + 1] * 0.587 + data[index + 2] * 0.114;
          const boosted = Math.max(0, Math.min(255, (gray - 128) * 1.35 + 128));
          data[index] = boosted;
          data[index + 1] = boosted;
          data[index + 2] = boosted;
        }
        context.putImageData(pixels, 0, 0);
      }
      return canvas.toDataURL('image/jpeg', enhance ? 0.94 : 0.92);
    } finally {
      URL.revokeObjectURL(url);
    }
  },

  use() {
    const textField = $('#plateScanText');
    const value = textField ? textField.value.trim() : '';
    const hint = $('#plateScanHint');
    if (!value) {
      if (hint) hint.hidden = false;
      textField?.focus();
      return;
    }
    const result = scanCandidates(value);
    const finalValue = result.bestMatch ? result.bestMatch.plate : value;
    const target = document.getElementById(this.targetId);
    if (target) this.applyValue(target, finalValue);
    else this.close();
    if (target) toast('تم إدخال رقم الحافلة');
  },
};

window.OCR = PlateScanner;

function wirePlateDrops() {
  $$('.plate-scan-wrap').forEach((wrap) => {
    const input = wrap.querySelector('input');
    if (!input) return;
    wrap.title = 'اسحب صورة اللوحة هنا — قراءة فورية دون حفظ';
    ['dragenter', 'dragover'].forEach((type) => wrap.addEventListener(type, (event) => {
      if (!Array.from(event.dataTransfer?.types || []).includes('Files')) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = 'copy';
      wrap.classList.add('dragover');
    }));
    wrap.addEventListener('dragleave', (event) => {
      if (!wrap.contains(event.relatedTarget)) wrap.classList.remove('dragover');
    });
    wrap.addEventListener('drop', (event) => {
      event.preventDefault();
      wrap.classList.remove('dragover');
      const file = [...(event.dataTransfer?.files || [])].find((item) => String(item.type || '').startsWith('image/'));
      if (!file) {
        toast('اسحب صورة واضحة للوحة');
        return;
      }
      PlateScanner.quickScan(input.id, file);
    });
  });
}

function wirePlateScan() {
  document.addEventListener('click', (event) => {
    const button = event.target.closest('.plate-scan-btn');
    if (!button) return;
    event.preventDefault();
    const quick = $('#plateQuickFile');
    if (!quick) {
      PlateScanner.open(button.dataset.scanTarget);
      return;
    }
    quick.dataset.target = button.dataset.scanTarget || '';
    quick.click();
  });
  $('#plateQuickFile')?.addEventListener('change', async (event) => {
    const file = event.target.files?.[0];
    const targetId = event.target.dataset.target || '';
    event.target.value = '';
    if (file && targetId) await PlateScanner.quickScan(targetId, file);
  });
  $('#plateScanPick')?.addEventListener('click', () => $('#plateScanFile')?.click());
  $('#plateScanFile')?.addEventListener('change', async (event) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (file) await PlateScanner.scan(file);
  });
  $('#plateScanText')?.addEventListener('input', (event) => {
    const value = event.target.value;
    renderPlateScanCandidates(scanCandidates(value).list, value);
    const hint = $('#plateScanHint');
    if (hint && value.trim()) hint.hidden = true;
  });
  $('#plateScanText')?.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      PlateScanner.use();
    }
  });
  $('#plateScanCandidates')?.addEventListener('click', (event) => {
    const candidate = event.target.closest('.plate-scan-candidate');
    if (!candidate) return;
    const field = $('#plateScanText');
    if (field) {
      field.value = candidate.dataset.value || '';
      field.focus();
      const hint = $('#plateScanHint');
      if (hint) hint.hidden = true;
      $('#plateScanCandidates')?.querySelectorAll('.plate-scan-candidate').forEach((item) => {
        const active = item === candidate;
        item.classList.toggle('on', active);
        item.setAttribute('aria-pressed', active ? 'true' : 'false');
      });
    }
  });
  $('#plateScanUse')?.addEventListener('click', () => PlateScanner.use());
  $('#plateScanClose')?.addEventListener('click', () => PlateScanner.close());
  $('#plateScanDialog')?.addEventListener('click', (event) => {
    if (event.target === event.currentTarget) PlateScanner.close();
  });
  $('#plateScanDialog')?.addEventListener('close', () => {
    PlateScanner.runId += 1;
    PlateScanner.busy = false;
    PlateScanner.targetId = '';
    PlateScanner.releasePreview();
  });
}

async function persistPhotos(photos, previousPhotos) {
  const saved = [];
  for (const photo of photos) {
    if (photo.id) {
      saved.push({ id: photo.id, thumb: photo.thumb, name: photo.name });
      continue;
    }
    const id = uid();
    await idb.put('photos', { id, blob: photo.blob, name: photo.name, createdAt: new Date().toISOString() });
    saved.push({ id, thumb: photo.thumb, name: photo.name });
  }
  const kept = new Set(saved.map((photo) => photo.id));
  for (const old of previousPhotos || []) {
    if (!kept.has(old.id)) await idb.del('photos', old.id);
  }
  return saved;
}

async function deletePhotos(photos) {
  for (const photo of photos || []) await idb.del('photos', photo.id);
}

/* ---------------- form ---------------- */
function setEditing(record) {
  const form = $('#entryForm');
  state.editingId = record ? record.id : null;
  state.editingPrice = record && Number(record.price) > 0 ? Number(record.price) : null;
  $('#editBadge').hidden = !record;
  $('#btnCancelEdit').hidden = !record;
  $('#formTitle').textContent = record ? 'تعديل عملية تعبئة' : 'تسجيل تعبئة جديدة';
  $('#btnSave').textContent = record ? 'حفظ التعديلات' : 'حفظ العملية';

  if (!record) {
    dieselPhotos.set([]);
    paintTypeNote('#dieselTypeNote', '');
    return;
  }

  form.plate.value = record.plate || '';
  form.driver.value = record.driver || '';
  form.station.value = record.station || '';
  if (form.dieselLocation) form.dieselLocation.value = record.location || '';
  form.date.value = nowInputValue(new Date(record.date));
  form.liters.value = record.liters ?? '';
  form.odometer.value = record.odometer ?? '';
  form.notes.value = record.notes || '';
  if (form.currentLocation) setLocationInputValue(form.currentLocation, record.currentLocation, record.currentLocationAt);
  dieselPhotos.set(record.photos || []);
  updateTotal();
  renderTypeChips();
}

function resetForm() {
  stopAllLocationTracking();
  const form = $('#entryForm');
  form.reset();
  setLocationInputValue(form.currentLocation, '', '');
  form.date.value = nowInputValue();
  setEditing(null);
  $('#total').value = '';
}

function globalPrice() {
  const price = Number(state.settings.price);
  return Number.isFinite(price) && price > 0 ? price : null;
}

function applyCurrentPrice(record) {
  const price = globalPrice();
  const liters = Number(record.liters);
  if (price === null || !(liters > 0)) return record;
  return { ...record, price, total: Number((liters * price).toFixed(2)) };
}

function updateTotal() {
  const liters = parseFloat($('#liters').value);
  const price = state.editingPrice ?? globalPrice();
  const total = Number.isFinite(liters) && price !== null ? liters * price : null;
  $('#total').value = total === null ? '' : `${money.format(total)} ${state.settings.currency}`;
}

async function saveRecord(event) {
  event.preventDefault();
  const form = $('#entryForm');
  const previous = state.editingId ? state.records.find((record) => record.id === state.editingId) : null;
  if (!can(previous ? 'edit' : 'add')) {
    toast(previous ? 'لا تملك صلاحية التعديل' : 'لا تملك صلاحية الإضافة');
    return;
  }

  if (!form.plate.value.trim()) {
    form.plate.focus();
    toast('أدخل رقم الوحدة');
    return;
  }
  const liters = parseFloat(form.liters.value);
  if (!Number.isFinite(liters) || liters <= 0) {
    form.liters.focus();
    toast('أدخل كمية ديزل أكبر من صفر');
    return;
  }
  if (!form.date.value) {
    form.date.focus();
    toast('حدد تاريخ ووقت التعبئة');
    return;
  }

  const plate = form.plate.value.trim();
  const type = previous && plateKey(previous.plate) === plateKey(plate)
    ? previous.type
    : derivedType(plate);
  const price = Number.isFinite(previous?.price) && previous.price > 0 ? previous.price : globalPrice();
  const odometer = parseFloat(form.odometer.value);
  const currentLocation = form.currentLocation ? form.currentLocation.value.trim() : previous?.currentLocation || '';
  const locationChanged = currentLocation !== (previous?.currentLocation || '');

  const record = {
    id: previous?.id || uid(),
    visitId: previous?.visitId || undefined,
    type,
    typeName: categoryOf(type)?.name || '',
    plate: form.plate.value.trim(),
    driver: form.driver.value.trim(),
    station: form.station.value.trim(),
    location: form.dieselLocation ? form.dieselLocation.value.trim() : previous?.location || '',
    date: new Date(form.date.value).toISOString(),
    liters,
    price,
    total: price === null ? null : Number((liters * price).toFixed(2)),
    odometer: Number.isFinite(odometer) ? odometer : null,
    notes: form.notes.value.trim(),
    currentLocation,
    currentLocationAt: currentLocation
      ? (locationChanged ? new Date().toISOString() : previous?.currentLocationAt || new Date().toISOString())
      : '',
    photos: [],
    user: previous?.user || currentUserName(),
    createdAt: previous?.createdAt || new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  if (previous) record.updatedBy = currentUserName();

  try {
    record.photos = await persistPhotos(dieselPhotos.photos, previous?.photos);
    await idb.put('records', record);
    await updateVehicleLocation(record.plate, record.currentLocation);
    resetForm();
    await refresh();
    toast(previous ? 'تم حفظ التعديلات' : 'تم حفظ عملية التعبئة');
  } catch (error) {
    console.error(error);
    toast('تعذر الحفظ — حاول مرة أخرى');
  }
}

/* ---------------- data ---------------- */
async function refresh() {
  const [records, inspections, vehicles, wash] = await Promise.all([
    idb.all('records'), idb.all('inspections'), idb.all('vehicles'), idb.all('wash'),
  ]);
  state.records = records
    .map(applyCurrentPrice)
    .sort((a, b) => new Date(b.date) - new Date(a.date) || new Date(b.createdAt) - new Date(a.createdAt));
  state.inspections = inspections.sort(
    (a, b) => new Date(b.date) - new Date(a.date) || new Date(b.createdAt) - new Date(a.createdAt),
  );
  state.vehicles = vehicles.sort(compareVehicles);
  state.wash = wash.sort(
    (a, b) => new Date(b.washTime) - new Date(a.washTime) || new Date(b.createdAt) - new Date(a.createdAt),
  );
  const plateKeyUpdates = [];
  [['vehicles', state.vehicles], ['wash', state.wash], ['records', state.records], ['inspections', state.inspections]]
    .forEach(([store, list]) => {
      const changed = [];
      list.forEach((item) => {
        const key = plateKey(item.plate);
        if (key && item.plateKey !== key) {
          item.plateKey = key;
          changed.push(item);
        }
      });
      if (changed.length) plateKeyUpdates.push([store, changed]);
    });
  if (plateKeyUpdates.length) {
    try {
      await Promise.all(plateKeyUpdates.map(([store, items]) => idb.putMany(store, items)));
    } catch (error) {
      console.warn('plateKey migration failed', error);
    }
  }
  renderAll();
  renderInspectionsAll();
  renderWash();
  syncFilterUI();
  renderTodayVisits();
  renderFleet();
  renderFleetDatalists();
}

function filteredRecords() {
  const { q, type, from, to } = state.filters;
  const term = q.trim().toLowerCase();
  return state.records.filter((record) => {
    if (type && record.type !== type) return false;
    const key = localDateKey(record.date);
    if (from && key < from) return false;
    if (to && key > to) return false;
    if (!term) return true;
    return [record.plate, record.driver, record.station, record.location, record.notes, record.currentLocation, categoryName(record)]
      .some((value) => String(value || '').toLowerCase().includes(term));
  });
}

function consumptionMap() {
  const byPlate = new Map();
  [...state.records]
    .sort(compareRecords)
    .forEach((record) => {
      if (record.odometer === null || record.odometer === undefined) return;
      if (!byPlate.has(record.plate)) byPlate.set(record.plate, []);
      byPlate.get(record.plate).push(record);
    });

  const map = new Map();
  byPlate.forEach((list) => {
    for (let i = 1; i < list.length; i += 1) {
      const distance = list[i].odometer - list[i - 1].odometer;
      if (distance > 0 && list[i].liters > 0) {
        map.set(list[i].id, (list[i].liters / distance) * 100);
      }
    }
  });
  return map;
}

/* ---------------- render ---------------- */
function renderAll() {
  const rows = filteredRecords();
  renderKpis(rows);
  renderTable(rows);
  renderBuses(rows);
  renderDatalists();
}

function filtersActive() {
  const { q, type, status, item, itemStatus, from, to } = state.filters;
  return Boolean(String(q || '').trim() || type || status || item || itemStatus || from || to);
}

function syncFilterUI() {
  const bar = $('#filterBar');
  if (!bar) return;
  const active = filtersActive();
  bar.classList.toggle('is-active', active);
  document.body.classList.toggle('is-filtering', active);
  $('#filterToggle')?.classList.toggle('active', active);
  $$('[data-clear-filter]').forEach((chip) => { chip.hidden = !active; });
  $$('[data-print-filter]').forEach((line) => {
    line.textContent = active ? filterSummary(state.filters) : '';
    line.classList.toggle('on', active);
  });
  const busesView = document.body.dataset.view === 'buses';
  const washView = document.body.dataset.view === 'wash';
  const typeField = $('#gType');
  if (typeField) typeField.hidden = washView;
  const status = $('#gStatus');
  if (status) status.hidden = !busesView;
  const item = $('#gItem');
  const itemStatus = $('#gItemStatus');
  if (item) item.hidden = !busesView;
  if (itemStatus) {
    itemStatus.hidden = !busesView || !state.filters.item;
    itemStatus.disabled = !state.filters.item;
    itemStatus.value = state.filters.item ? (state.filters.itemStatus || 'issue') : '';
  }
}

function applyFilters() {
  state.fleetPage = FLEET_PAGE;
  renderAll();
  renderInspectionsAll();
  renderWash();
  renderFleet();
  syncFilterUI();
}

function clearFilters() {
  state.filters = { q: '', type: '', status: '', item: '', itemStatus: '', from: '', to: '' };
  state.fleetFocus = null;
  ['#gSearch', '#gType', '#gStatus', '#gItem', '#gItemStatus', '#gFrom', '#gTo'].forEach((selector) => {
    const el = $(selector);
    if (el) el.value = '';
  });
  applyFilters();
}

function sum(rows, getter) {
  return rows.reduce((total, row) => total + (Number(getter(row)) || 0), 0);
}

function renderKpis(rows) {
  const host = $('#dieselKpis');
  if (!host) return;
  const cards = state.settings.categories.map((category) => {
    const list = rows.filter((record) => record.type === category.id);
    return kpiCard({
      cls: 'kpi-cat',
      icon: categoryIcon(category),
      label: category.name,
      value: nf.format(sum(list, (record) => record.liters)),
      unit: 'لتر',
      subHtml: `<span id="kpi-${esc(category.id)}-count">${nf.format(list.length)}</span> عملية تعبئة`,
      id: category.id,
    });
  });
  cards.push(kpiCard({
    cls: 'kpi-total',
    icon: KPI_ICONS.drop,
    label: 'إجمالي الديزل',
    value: nf.format(sum(rows, (record) => record.liters)),
    valueId: 'kpiTotalLiters',
    unit: 'لتر',
    subHtml: `<span id="kpiTotalCount">${nf.format(rows.length)}</span> عملية في السجل`,
  }));
  cards.push(kpiCard({
    cls: 'kpi-cost',
    icon: KPI_ICONS.money,
    label: 'إجمالي التكلفة',
    value: money.format(sum(rows, (record) => record.total)),
    valueId: 'kpiCost',
    unit: state.settings.currency,
    unitId: 'kpiCurrency',
    subHtml: 'حسب سعر اللتر لكل عملية',
  }));
  host.innerHTML = cards.join('');
}

function renderTable(rows) {
  const consumption = consumptionMap();
  const body = $('#recordsBody');

  body.innerHTML = rows.map((record) => {
    const photos = record.photos || [];
    const thumbs = photos.slice(0, 3).map((photo, index) => `
      <button type="button" data-act="photo" data-id="${esc(record.id)}" data-index="${index}" title="${esc(photo.name)}">
        <img src="${esc(photo.thumb)}" alt="">
      </button>`).join('');
    const more = photos.length > 3 ? `<span class="more">+${photos.length - 3}</span>` : '';
    const consumptionValue = consumption.get(record.id);


    return `
      <tr data-id="${esc(record.id)}">
        <td class="date" data-label="التاريخ"${record.user ? ` title="أدخله: ${esc(record.user)}"` : ''}><span dir="ltr">${formatDateTime(record.date)}</span></td>
        <td data-label="النوع">${categoryChip(record)}</td>
        <td class="plate" data-label="الوحدة" title="${esc(record.plate)}">${esc(record.plate)}</td>
        <td data-label="السائق">${record.driver ? esc(record.driver) : '<span class="no-photos">—</span>'}</td>
        <td data-label="مكان الفحص">${record.location ? esc(record.location) : '<span class="no-photos">—</span>'}</td>
        <td class="num strong" data-label="الكمية (لتر)">${nf.format(record.liters)}</td>
        <td class="num" data-label="الإجمالي">${record.total === null || record.total === undefined ? '—' : money.format(record.total)}</td>
        <td class="num hide-sm" data-label="العداد (كم)">${record.odometer === null || record.odometer === undefined ? '—' : nf.format(record.odometer)}</td>
        <td class="num hide-md" data-label="ل/100كم">${consumptionValue ? nf.format(consumptionValue) : '—'}</td>
        <td data-label="الصور"><div class="cell-photos">${thumbs}${more}${photos.length ? '' : '<span class="no-photos">لا يوجد</span>'}</div></td>
        <td class="notes" data-label="ملاحظات" title="${esc(record.notes)}">${record.notes ? esc(record.notes) : '—'}</td>
        <td data-label="الموقع الحالي">${locationCell(record.currentLocation, record.currentLocationAt, record.plate)}</td>
        <td>
          <div class="row-actions">
            <button class="icon-btn" type="button" data-act="edit" data-id="${esc(record.id)}" title="تعديل" aria-label="تعديل">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z"/></svg>
            </button>
            <button class="icon-btn danger" type="button" data-act="delete" data-id="${esc(record.id)}" title="حذف" aria-label="حذف">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18"/><path d="M8 6V4h8v2"/><path d="M19 6l-1 14H6L5 6"/><path d="M10 11v5M14 11v5"/></svg>
            </button>
          </div>
        </td>
      </tr>`;
  }).join('');

  $('#emptyState').hidden = rows.length > 0;
  $('#recordsTable').hidden = rows.length === 0;

  const foot = $('#recordsFoot');
  if (rows.length) {
    foot.innerHTML = `
      <tr>
        <td colspan="5">الإجمالي (${nf.format(rows.length)} عملية)</td>
        <td class="num">${nf.format(sum(rows, (r) => r.liters))}</td>
        <td class="num">${money.format(sum(rows, (r) => r.total))}</td>
        <td></td>
        <td colspan="5"></td>
      </tr>`;
  } else {
    foot.innerHTML = '';
  }
}

function renderBuses(rows) {
  const consumption = consumptionMap();
  const groups = new Map();

  rows.forEach((record) => {
    if (!groups.has(record.plate)) {
      groups.set(record.plate, {
        plate: record.plate,
        typeName: categoryName(record),
        type: record.type,
        count: 0, liters: 0, cost: 0,
        lastOdometer: null, lastDate: record.date, lastRecord: record, values: [],
      });
    }
    const group = groups.get(record.plate);
    group.count += 1;
    group.liters += record.liters || 0;
    group.cost += record.total || 0;
    if (compareRecords(record, group.lastRecord) >= 0) {
      group.lastRecord = record;
      group.lastDate = record.date;
      group.typeName = categoryName(record);
      group.type = record.type;
      if (record.odometer !== null && record.odometer !== undefined) group.lastOdometer = record.odometer;
    }
    const value = consumption.get(record.id);
    if (value) group.values.push(value);
  });

  const list = [...groups.values()].sort((a, b) => b.liters - a.liters);
  const body = $('#busesBody');

  body.innerHTML = list.map((group) => {
    const average = group.values.length
      ? group.values.reduce((total, value) => total + value, 0) / group.values.length
      : null;
    return `
      <tr>
        <td class="plate" data-label="الوحدة" title="${esc(group.plate)}">${esc(group.plate)}</td>
        <td data-label="النوع">${categoryChip(group)}</td>
        <td class="num" data-label="عدد العمليات">${nf.format(group.count)}</td>
        <td class="num strong" data-label="إجمالي اللترات">${nf.format(group.liters)}</td>
        <td class="num" data-label="إجمالي التكلفة">${group.cost ? money.format(group.cost) : '—'}</td>
        <td class="num hide-sm" data-label="آخر عداد">${group.lastOdometer === null ? '—' : nf.format(group.lastOdometer)}</td>
        <td class="hide-sm" data-label="آخر تعبئة"><span dir="ltr">${formatDateTime(group.lastDate)}</span></td>
        <td class="num hide-md" data-label="متوسط ل/100كم">${average ? nf.format(average) : '—'}</td>
      </tr>`;
  }).join('');

  if (!list.length) {
    body.innerHTML = '<tr><td colspan="8" style="text-align:center;color:#94a3b8;padding:26px">لا توجد بيانات</td></tr>';
  }
}

function renderDatalists() {
  const fill = (id, values) => {
    $(id).innerHTML = [...new Set(values.filter(Boolean))].map((value) => `<option value="${esc(value)}"></option>`).join('');
  };
  fill('#plateList', [...state.records, ...state.inspections].map((record) => record.plate));
  fill('#driverList', [...state.records, ...state.inspections].map((record) => record.driver));
  fill('#stationList', state.records.map((record) => record.station));
}

/* ---------------- bus condition reports ---------------- */
const INSPECTION_LOCATIONS = [
  'موقع الشميسى',
  'موقع العكيشية',
  'المدينة المنورة',
];

const INSPECTION_ITEMS = [
  { key: 'docs', label: 'مطابقة الوثائق' },
  { key: 'cabin', label: 'تجهيزات المقصورة' },
  { key: 'safety', label: 'تجهيزات السلامة والطوارئ' },
  { key: 'lighting', label: 'الإضاءة' },
  { key: 'lights', label: 'الفوانيس' },
  { key: 'signal', label: 'الإشارة' },
  { key: 'horn', label: 'المنبه الصوتي' },
  { key: 'engine', label: 'المحرك' },
  { key: 'emissions', label: 'انبعاث الغازات' },
  { key: 'brakes', label: 'المكابح' },
  { key: 'steering', label: 'التوجيه' },
  { key: 'suspension', label: 'التعليق' },
  { key: 'tires', label: 'الإطارات' },
  { key: 'transmission', label: 'نقل الحركة' },
  { key: 'exhaust', label: 'العادم' },
  { key: 'glass', label: 'زجاج' },
  { key: 'wipers', label: 'المساحات' },
  { key: 'mirrors', label: 'مرايا' },
  { key: 'cameras', label: 'الكاميرات' },
  { key: 'body', label: 'صاج' },
  { key: 'doors', label: 'الأبواب' },
  { key: 'bumper', label: 'اكصدام' },
  { key: 'scratch', label: 'تجريح' },
];

const WASH_TYPES = [
  { key: 'external', label: 'خارجي' },
  { key: 'internal', label: 'داخلي' },
  { key: 'seats', label: 'المقاعد' },
  { key: 'curtains', label: 'الستائر' },
  { key: 'waterTank', label: 'خزان المياه' },
  { key: 'bathroom', label: 'الحمام' },
];

const ITEM_STATUS = {
  ok: { label: 'سليم', cls: 'st-ok' },
  note: { label: 'ملاحظة', cls: 'st-note' },
  bad: { label: 'تالف', cls: 'st-bad' },
};

const MAX_INSPECTION_PHOTOS = 6;
const inspectionDraft = { status: {}, notes: {}, photos: {}, openKey: null };
let partStatusChanged = false;

function fillLocationOptions() {
  const list = $('#inspectionLocationList');
  if (list) {
    list.innerHTML = INSPECTION_LOCATIONS.map((location) => `<option value="${esc(location)}"></option>`).join('');
  }
}

function setLocationValue(field, value) {
  if (field) field.value = String(value || '');
}

function resetInspectionDraft(record) {
  inspectionDraft.status = {};
  inspectionDraft.notes = {};
  inspectionDraft.photos = {};
  inspectionDraft.openKey = null;
  INSPECTION_ITEMS.forEach((item) => {
    const status = record?.items?.[item.key];
    inspectionDraft.status[item.key] = ITEM_STATUS[status] ? status : 'ok';
    const note = record?.itemNotes?.[item.key];
    if (note) inspectionDraft.notes[item.key] = note;
    const photos = record?.itemPhotos?.[item.key];
    if (photos?.length) inspectionDraft.photos[item.key] = photos.map((photo) => ({ ...photo }));
  });
  const flagged = INSPECTION_ITEMS.filter((item) => inspectionDraft.status[item.key] !== 'ok');
  const withNote = flagged.find((item) => inspectionDraft.notes[item.key]);
  inspectionDraft.openKey = (withNote || flagged[0])?.key || null;
}

function inspectionItemNotes() {
  const out = {};
  INSPECTION_ITEMS.forEach((item) => {
    const note = String(inspectionDraft.notes[item.key] || '').trim();
    if (note && inspectionDraft.status[item.key] !== 'ok') out[item.key] = note;
  });
  return out;
}

function buildPartsGrid() {
  $('#partsGrid').innerHTML = INSPECTION_ITEMS.map((item) => {
    const status = inspectionDraft.status[item.key] || 'ok';
    const open = inspectionDraft.openKey === item.key && status !== 'ok';
    const photos = inspectionDraft.photos[item.key] || [];
    const thumbs = photos.map((photo, index) => `
      <figure><img src="${esc(photo.thumb)}" alt=""><button class="del" type="button" data-index="${index}" aria-label="حذف الصورة">×</button></figure>`).join('');
    return `
    <div class="part${open ? ' is-open' : ''}" data-key="${item.key}">
      <span class="part-label">${item.label}</span>
      <div class="segmented status sm" role="radiogroup" aria-label="${item.label}">
        ${Object.entries(ITEM_STATUS).map(([value, meta]) => `
          <label><input type="radio" name="part-${item.key}" value="${value}"${status === value ? ' checked' : ''}><span>${meta.label}</span></label>`).join('')}
      </div>
      ${open ? `
        <input class="part-note" type="text" maxlength="120" placeholder="ملاحظة على ${item.label}…" value="${esc(inspectionDraft.notes[item.key] || '')}" aria-label="ملاحظة ${item.label}">
        <div class="part-photos">${thumbs}</div>
        <div class="part-photo-actions">
          <button class="btn ghost sm part-add" type="button"${photos.length >= MAX_INSPECTION_PHOTOS ? ' disabled' : ''}>التقاط صورة</button>
          <button class="btn ghost sm part-gallery" type="button"${photos.length >= MAX_INSPECTION_PHOTOS ? ' disabled' : ''}>من المعرض</button>
          <span class="muted part-photo-count">${photos.length} من ${MAX_INSPECTION_PHOTOS} صور</span>
        </div>
        <input class="part-file" type="file" accept="image/*" capture="environment" hidden>
        <input class="part-gallery-file" type="file" accept="image/*" multiple hidden>
      ` : ''}
    </div>`;
  }).join('');
}

async function addInspectionPartPhotos(key, fileList) {
  const photos = inspectionDraft.photos[key] || (inspectionDraft.photos[key] = []);
  const files = Array.from(fileList || []).filter((file) => file.type.startsWith('image/'));
  for (const file of files) {
    if (photos.length >= MAX_INSPECTION_PHOTOS) {
      toast(`الحد الأقصى ${MAX_INSPECTION_PHOTOS} صور للبند`);
      break;
    }
    try {
      photos.push(await processImage(file));
    } catch (error) {
      console.error(error);
      toast('تعذر معالجة الصورة');
    }
  }
  buildPartsGrid();
}

function overallStatus(items) {
  const values = Object.values(items || {});
  if (values.includes('bad')) return 'bad';
  if (values.includes('note')) return 'note';
  return 'ok';
}

function setInspEditing(record) {
  const form = $('#inspectionForm');
  state.editingInspId = record ? record.id : null;
  $('#inspEditBadge').hidden = !record;
  $('#inspCancelEdit').hidden = !record;
  $('#inspFormTitle').textContent = record ? 'تعديل بيان حالة' : 'بيان حالة حافلة';
  $('#inspSave').textContent = record ? 'حفظ التعديلات' : 'حفظ البيان';

  if (!record) {
    inspectionPhotos.set([]);
    resetInspectionDraft(null);
    buildPartsGrid();
    paintTypeNote('#inspTypeNote', '');
    paintWashStatus('#inspWashStatus', '');
    return;
  }

  form.inspPlate.value = record.plate || '';
  renderInspTypeChips();
  form.inspDriver.value = record.driver || '';
  setLocationValue(form.inspLocation, record.location);
  form.inspDate.value = nowInputValue(new Date(record.date));
  renderInspWashStatus();
  form.inspLiters.value = record.liters ?? '';
  form.inspOdometer.value = record.dieselOdometer ?? '';
  form.inspFormExpiry.value = dateInputValue(record.formExpiry);
  form.inspInspectionExpiry.value = dateInputValue(record.inspectionExpiry);
  paintExpiryInputs();
  form.inspNotes.value = record.notes || '';
  if (form.inspCurrentLocation) setLocationInputValue(form.inspCurrentLocation, record.currentLocation, record.currentLocationAt);
  resetInspectionDraft(record);
  buildPartsGrid();
  inspectionPhotos.set(record.photos || []);
}

function resetInspectionForm() {
  stopAllLocationTracking();
  const form = $('#inspectionForm');
  form.reset();
  setLocationInputValue(form.inspCurrentLocation, '', '');
  form.inspDate.value = nowInputValue();
  setInspEditing(null);
  paintExpiryInputs();
}

async function saveInspection(event) {
  event.preventDefault();
  if (!can('inspect')) {
    toast('لا تملك صلاحية بيان الحافلات');
    return;
  }
  const form = $('#inspectionForm');

  if (!form.inspPlate.value.trim()) {
    form.inspPlate.focus();
    toast('أدخل رقم الحافلة');
    return;
  }
  if (!form.inspDate.value) {
    form.inspDate.focus();
    toast('حدد تاريخ البيان');
    return;
  }

  const previous = state.editingInspId
    ? state.inspections.find((record) => record.id === state.editingInspId)
    : null;
  const plate = form.inspPlate.value.trim();
  const type = previous && plateKey(previous.plate) === plateKey(plate)
    ? previous.type
    : derivedType(plate);
  const liters = parseFloat(form.inspLiters.value);
  const odometer = parseFloat(form.inspOdometer.value);
  const items = {};
  INSPECTION_ITEMS.forEach((item) => {
    items[item.key] = inspectionDraft.status[item.key] || 'ok';
  });
  const itemNotes = inspectionItemNotes();
  const currentLocation = form.inspCurrentLocation ? form.inspCurrentLocation.value.trim() : previous?.currentLocation || '';
  const locationChanged = currentLocation !== (previous?.currentLocation || '');

  const record = {
    id: previous?.id || uid(),
    type,
    typeName: categoryOf(type)?.name || '',
    plate: form.inspPlate.value.trim(),
    driver: form.inspDriver.value.trim(),
    location: form.inspLocation.value.trim(),
    date: new Date(form.inspDate.value).toISOString(),
    liters: Number.isFinite(liters) ? liters : null,
    dieselOdometer: Number.isFinite(odometer) ? odometer : null,
    formExpiry: dateOnlyIso(form.inspFormExpiry.value),
    inspectionExpiry: dateOnlyIso(form.inspInspectionExpiry.value),
    items,
    itemNotes,
    notes: form.inspNotes.value.trim(),
    currentLocation,
    currentLocationAt: currentLocation
      ? (locationChanged ? new Date().toISOString() : previous?.currentLocationAt || new Date().toISOString())
      : '',
    photos: [],
    user: previous?.user || currentUserName(),
    createdAt: previous?.createdAt || new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  if (previous) record.updatedBy = currentUserName();

  record.itemPhotos = {};
  if (previous) record.visitId = previous.visitId;

  try {
    for (const item of INSPECTION_ITEMS) {
      const key = item.key;
      const oldPhotos = previous?.itemPhotos?.[key] || [];
      if (items[key] === 'ok') {
        if (oldPhotos.length) await deletePhotos(oldPhotos);
        continue;
      }
      const draftPhotos = inspectionDraft.photos[key] || [];
      if (oldPhotos.length || draftPhotos.length) {
        const saved = await persistPhotos(draftPhotos, oldPhotos);
        if (saved.length) record.itemPhotos[key] = saved;
      }
    }
    record.photos = await persistPhotos(inspectionPhotos.photos, previous?.photos);
    await idb.put('inspections', record);
    await updateVehicleLocation(record.plate, record.currentLocation);
    resetInspectionForm();
    await refresh();
    scheduleSync();
    toast(previous ? 'تم حفظ التعديلات' : 'تم حفظ بيان الحالة');
  } catch (error) {
    console.error(error);
    toast('تعذر الحفظ — حاول مرة أخرى');
  }
}

function washTypeLabel(key) {
  return WASH_TYPES.find((type) => type.key === key)?.label || '';
}

function washTypesOf(record) {
  const keys = Array.isArray(record?.washTypes) ? record.washTypes : [];
  return WASH_TYPES.map((type) => type.key).filter((key) => keys.includes(key));
}

function washTypesText(record) {
  return washTypesOf(record).map(washTypeLabel).join('، ');
}

function washTypeBadges(record) {
  const types = washTypesOf(record);
  if (!types.length) return '—';
  return `<span class="wash-type-tags">${types.map((key) => `<span class="wt-tag">${esc(washTypeLabel(key))}</span>`).join('')}</span>`;
}

function washWorkersOf(record) {
  const list = Array.isArray(record?.workers) ? record.workers : [];
  const legacy = !list.length && record?.washing ? [record.washing] : [];
  return [...list, ...legacy].map((value) => String(value || '').trim()).filter(Boolean);
}

function washWorkersText(record) {
  return washWorkersOf(record).join('، ');
}

function latestWashMap() {
  const map = new Map();
  state.wash.forEach((record) => {
    const key = record.plateKey || plateKey(record.plate);
    if (!key) return;
    const current = map.get(key);
    if (!current || new Date(record.washTime) > new Date(current.washTime)) map.set(key, record);
  });
  return map;
}

function latestWashFor(plate) {
  const key = plateKey(plate);
  if (!key) return null;
  return state.wash.find((record) => (record.plateKey || plateKey(record.plate)) === key) || null;
}

function washStatusFor(plate, reference = new Date(), latest = null) {
  const record = latest || latestWashFor(plate);
  const ref = reference instanceof Date ? reference : new Date(reference);
  const validRef = Number.isNaN(ref.getTime()) ? new Date() : ref;
  const todayKey = localDateKey(new Date().toISOString());
  if (!record) {
    return {
      tone: 'none', cls: 'st-muted', label: 'لا يوجد غسيل',
      detail: 'لم يُسجّل غسيل لهذه الحافلة', record: null,
    };
  }
  const refKey = localDateKey(validRef.toISOString());
  const washKey = localDateKey(record.washTime);
  const sameDay = refKey === washKey;
  const isToday = refKey === todayKey;
  const types = washTypesText(record);
  const label = sameDay
    ? (isToday ? 'مغسولة اليوم' : 'مغسولة يوم البيان')
    : (isToday ? 'لم تُغسل اليوم' : 'لم تُغسل يوم البيان');
  const detail = sameDay
    ? `${formatTime(record.washTime)}${types ? ` — ${types}` : ''}`
    : `آخر غسيل: ${formatDateTime(record.washTime)}${types ? ` — ${types}` : ''}`;
  return {
    tone: sameDay ? 'ok' : 'warn',
    cls: sameDay ? 'st-ok' : 'st-note',
    label, detail, record,
  };
}

function washStatusBadge(plate, reference = new Date(), latest = null) {
  const status = washStatusFor(plate, reference, latest);
  return `<span class="st ${status.cls}" title="${esc(status.detail)}">${esc(status.label)}</span>`;
}

function washStatusInline(plate, reference = new Date(), latest = null) {
  const status = washStatusFor(plate, reference, latest);
  return `<span class="wash-inline" title="${esc(status.detail)}"><span class="st ${status.cls}">${esc(status.label)}</span><small>${esc(status.detail)}</small></span>`;
}

function washStatusCell(plate, reference = new Date(), latest = null) {
  const status = washStatusFor(plate, reference, latest);
  return `<div class="wash-cell" title="${esc(status.detail)}"><span class="st ${status.cls}">${esc(status.label)}</span><small>${esc(status.detail)}</small></div>`;
}

function paintWashStatus(selector, plate, reference = new Date()) {
  const element = $(selector);
  if (!element) return;
  const value = String(plate || '').trim();
  if (!value) {
    element.hidden = true;
    element.textContent = '';
    return;
  }
  const status = washStatusFor(value, reference);
  element.innerHTML = `<span class="st ${status.cls}" title="${esc(status.detail)}">${esc(status.label)}</span><span>${esc(status.detail)}</span>`;
  element.hidden = false;
}

function cleanWashWorkerName(value) {
  return String(value || '').trim().replace(/\s+/g, ' ');
}

function washWorkerDirectory() {
  return Array.isArray(state.settings.workers) ? state.settings.workers : [];
}

function saveWashWorkerDirectory(list) {
  state.settings.workers = [...new Set(list.map((name) => cleanWashWorkerName(name)).filter(Boolean))];
  saveSettings();
}

function orderedWashWorkers() {
  const directory = washWorkerDirectory();
  return [
    ...directory.filter((name) => state.washWorkerDraft.has(name)),
    ...[...state.washWorkerDraft].filter((name) => !directory.includes(name)),
  ];
}

function syncWashWorkersAll() {
  const all = $('#washWorkersAll');
  if (!all) return;
  const boxes = $$('#washWorkerList input[type="checkbox"]');
  const checked = boxes.filter((box) => box.checked).length;
  all.disabled = boxes.length === 0;
  all.checked = boxes.length > 0 && checked === boxes.length;
  all.indeterminate = checked > 0 && checked < boxes.length;
}

function renderWashWorkers() {
  const list = $('#washWorkerList');
  if (!list) return;
  const directory = washWorkerDirectory();
  const selected = state.washWorkerDraft;
  const names = [...directory, ...[...selected].filter((name) => !directory.includes(name))];
  list.innerHTML = names.map((name) => `<div class="worker-row">
    <label class="worker-option">
      <input type="checkbox" value="${esc(name)}"${selected.has(name) ? ' checked' : ''}>
      <span class="worker-name">${esc(name)}</span>
    </label>
    <button class="worker-act" type="button" data-worker-edit="${esc(name)}" aria-label="تعديل ${esc(name)}" title="تعديل">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z"/></svg>
    </button>
    <button class="worker-act danger" type="button" data-worker-del="${esc(name)}" aria-label="حذف ${esc(name)}" title="حذف">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 6h18"/><path d="M8 6V4h8v2"/><path d="M19 6l-1 14H6L5 6"/><path d="M10 11v5M14 11v5"/></svg>
    </button>
  </div>`).join('');
  const empty = $('#washWorkerEmpty');
  if (empty) empty.hidden = names.length > 0;
  syncWashWorkersAll();
}

function addWashWorker() {
  const value = window.prompt('اسم القائم بالمهام الجديد');
  if (value === null) return;
  const name = cleanWashWorkerName(value);
  if (!name) {
    toast('أدخل اسمًا للقائم بالمهام');
    return;
  }
  const directory = washWorkerDirectory();
  if (directory.includes(name)) {
    state.washWorkerDraft.add(name);
    renderWashWorkers();
    toast('الاسم موجود وتم تحديده');
    return;
  }
  saveWashWorkerDirectory([...directory, name]);
  state.washWorkerDraft.add(name);
  renderWashWorkers();
}

function editWashWorker(oldName) {
  const value = window.prompt('تعديل اسم القائم بالمهام', oldName);
  if (value === null) return;
  const name = cleanWashWorkerName(value);
  if (!name) {
    toast('أدخل اسمًا للقائم بالمهام');
    return;
  }
  const directory = washWorkerDirectory();
  if (directory.some((item) => item === name && item !== oldName)) {
    toast('هذا الاسم موجود بالفعل');
    return;
  }
  const index = directory.indexOf(oldName);
  if (index >= 0) directory[index] = name;
  else directory.push(name);
  saveWashWorkerDirectory(directory);
  if (state.washWorkerDraft.delete(oldName)) state.washWorkerDraft.add(name);
  renderWashWorkers();
}

function deleteWashWorker(name) {
  if (!confirm(`حذف «${name}» من قائمة القائمين بالمهام؟`)) return;
  saveWashWorkerDirectory(washWorkerDirectory().filter((item) => item !== name));
  state.washWorkerDraft.delete(name);
  renderWashWorkers();
}

function washMultiOf(record, field) {
  const value = record?.[field];
  if (Array.isArray(value)) return value.map((item) => String(item || '').trim()).filter(Boolean);
  return value ? [String(value).trim()].filter(Boolean) : [];
}

function washMultiText(record, field) {
  return washMultiOf(record, field).join('، ');
}

function renderWashTypeDraft() {
  $$('#washTypes .wash-type').forEach((button) => {
    const on = state.washTypeDraft.has(button.dataset.washType);
    button.classList.toggle('is-on', on);
    button.setAttribute('aria-pressed', on ? 'true' : 'false');
  });
}

function setWashTypeDraft(keys = []) {
  state.washTypeDraft = new Set(keys.filter((key) => WASH_TYPES.some((type) => type.key === key)));
  renderWashTypeDraft();
}

function setWashTimeMode(manual) {
  state.washTimeManual = manual;
  const hint = $('#washTimeHint');
  if (hint) {
    hint.textContent = manual ? 'يدوي' : 'تلقائي';
    hint.classList.toggle('manual', manual);
  }
}

function setWashTimeNow() {
  const input = $('#washTime');
  if (input) input.value = nowInputValue();
  setWashTimeMode(false);
}

function resetWashForm() {
  stopAllLocationTracking();
  const form = $('#washForm');
  if (!form) return;
  form.reset();
  setLocationInputValue(form.washCurrentLocation, '', '');
  if ($('#washOpsCheck')) $('#washOpsCheck').checked = false;
  if ($('#washDeptCheck')) $('#washDeptCheck').checked = false;
  state.editingWashId = null;
  $('#washEditBadge').hidden = true;
  $('#washCancelEdit').hidden = true;
  $('#washFormTitle').textContent = 'تسجيل متابعة غسيل';
  $('#washSave').textContent = 'حفظ سجل الغسيل';
  setWashTypeDraft([]);
  state.washWorkerDraft = new Set();
  renderWashWorkers();
  setWashTimeNow();
  washPhotos?.set([]);
  paintTypeNote('#washTypeNote', '');
}

function setWashEditing(record) {
  const form = $('#washForm');
  if (!form) return;
  if (!record) {
    resetWashForm();
    return;
  }
  state.editingWashId = record.id;
  $('#washEditBadge').hidden = false;
  $('#washCancelEdit').hidden = false;
  $('#washFormTitle').textContent = 'تعديل سجل غسيل';
  $('#washSave').textContent = 'حفظ التعديلات';
  if ($('#washOpsCheck')) $('#washOpsCheck').checked = washMultiOf(record, 'operations').length > 0;
  if ($('#washDeptCheck')) $('#washDeptCheck').checked = washMultiOf(record, 'storage').length > 0;
  form.plate.value = record.plate || '';
  state.washWorkerDraft = new Set(washWorkersOf(record));
  renderWashWorkers();
  const time = new Date(record.washTime);
  form.washTime.value = Number.isNaN(time.getTime()) ? nowInputValue() : nowInputValue(time);
  form.notes.value = record.notes || '';
  if (form.washCurrentLocation) setLocationInputValue(form.washCurrentLocation, record.currentLocation, record.currentLocationAt);
  washPhotos?.set(record.photos || []);
  setWashTypeDraft(washTypesOf(record));
  setWashTimeMode(true);
  paintTypeNote('#washTypeNote', record.plate || '');
}

function renderWashType() {
  paintTypeNote('#washTypeNote', $('#washForm')?.plate?.value || '');
}

async function saveWash(event) {
  event.preventDefault();
  const form = $('#washForm');
  const previous = state.editingWashId
    ? state.wash.find((record) => record.id === state.editingWashId)
    : null;
  if (!can(previous ? 'edit' : 'add')) {
    toast(previous ? 'لا تملك صلاحية التعديل' : 'لا تملك صلاحية الإضافة');
    return;
  }
  const plate = form.plate.value.trim();
  if (!plate) {
    form.plate.focus();
    toast('أدخل رقم الحافلة');
    return;
  }
  const time = state.washTimeManual ? new Date(form.washTime.value) : new Date();
  if (Number.isNaN(time.getTime())) {
    form.washTime.focus();
    toast('وقت الغسيل غير صالح');
    return;
  }
  const type = previous && plateKey(previous.plate) === plateKey(plate)
    ? previous.type
    : derivedType(plate);
  const workers = orderedWashWorkers();
  const currentLocation = form.washCurrentLocation ? form.washCurrentLocation.value.trim() : previous?.currentLocation || '';
  const locationChanged = currentLocation !== (previous?.currentLocation || '');
  const record = {
    id: previous?.id || uid(),
    plate,
    plateKey: plateKey(plate),
    type,
    typeName: categoryOf(type)?.name || '',
    washTypes: WASH_TYPES.map((type) => type.key).filter((key) => state.washTypeDraft.has(key)),
    operations: $('#washOpsCheck')?.checked ? ['إدارة التشغيل'] : [],
    storage: $('#washDeptCheck')?.checked ? ['إدارة التخزين'] : [],
    workers,
    notes: form.notes.value.trim(),
    currentLocation,
    currentLocationAt: currentLocation
      ? (locationChanged ? new Date().toISOString() : previous?.currentLocationAt || new Date().toISOString())
      : '',
    washTime: time.toISOString(),
    user: previous?.user || currentUserName(),
    createdAt: previous?.createdAt || new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  if (previous) record.updatedBy = currentUserName();

  try {
    record.photos = await persistPhotos(washPhotos?.photos || [], previous?.photos);
    await idb.put('wash', record);
    await upsertVehicle(plate, type, '', record.currentLocation);
    resetWashForm();
    await refresh();
    toast(previous ? 'تم حفظ التعديلات' : 'تم حفظ سجل الغسيل');
  } catch (error) {
    console.error(error);
    toast('تعذر الحفظ — حاول مرة أخرى');
  }
}

function startWashClock() {
  setInterval(() => {
    if (state.washTimeManual || state.editingWashId) return;
    const input = $('#washTime');
    if (input && document.activeElement !== input) input.value = nowInputValue();
  }, 30000);
}

function filteredInspections() {
  const { q, type, from, to, status, item, itemStatus } = state.filters;
  const term = q.trim().toLowerCase();
  return state.inspections.filter((record) => {
    if (type && record.type !== type) return false;
    const key = localDateKey(record.date);
    if (from && key < from) return false;
    if (to && key > to) return false;
    if (status) {
      const values = Object.values(record.items || {}).filter(Boolean);
      const has = (value) => values.includes(value);
      if (status === 'ok' && values.some((value) => value !== 'ok')) return false;
      if (status === 'note' && !has('note')) return false;
      if (status === 'bad' && !has('bad')) return false;
    }
    if (item) {
      const value = record.items?.[item] || 'ok';
      const want = itemStatus || 'issue';
      if (want === 'issue' && value === 'ok') return false;
      if (want !== 'issue' && want !== 'all' && value !== want) return false;
    }
    if (!term) return true;
    return [record.plate, record.driver, record.location, record.currentLocation, record.notes, categoryName(record)]
      .some((value) => String(value || '').toLowerCase().includes(term));
  });
}

function filteredWash() {
  const { q, from, to } = state.filters;
  const term = q.trim().toLowerCase();
  return state.wash.filter((record) => {
    const key = localDateKey(record.washTime);
    if (from && key < from) return false;
    if (to && key > to) return false;
    if (!term) return true;
    return [record.plate, washMultiText(record, 'operations'), washMultiText(record, 'storage'), washWorkersText(record), record.notes, record.currentLocation, washTypesText(record), categoryName(record)]
      .some((value) => String(value || '').toLowerCase().includes(term));
  });
}

function buildInspectionsHead() {
  const table = $('#inspectionsTable');
  if (!table) return;
  const cols = table.querySelector('colgroup');
  const head = table.querySelector('thead tr');
  if (!cols || !head) return;
  cols.innerHTML = `<col style="width:88px"><col style="width:102px"><col style="width:82px"><col style="width:110px"><col style="width:120px"><col style="width:112px"><col style="width:70px"><col style="width:70px"><col style="width:92px"><col style="width:100px">`
    + INSPECTION_ITEMS.map(() => '<col style="width:72px">').join('')
    + `<col style="width:104px"><col style="width:78px"><col style="width:78px">`;
  head.innerHTML = `<th>التاريخ</th><th>النوع</th><th>الحافلة</th><th>مكان الفحص</th><th>الموقع الحالي</th><th>حالة الغسيل</th><th class="num">كمية الديزل</th><th class="num">قراءة العداد</th><th class="num th-expiry">انتهاء الاستمارة</th><th class="num th-expiry">انتهاء الفحص الدوري</th>`
    + INSPECTION_ITEMS.map((item) => `<th class="num th-item">${esc(item.label)}</th>`).join('')
    + `<th class="hide-sm">ملاحظات</th><th>مرفقات</th><th></th>`;
}

function renderInspectionsAll() {
  const rows = filteredInspections();
  const washMap = latestWashMap();
  const count = (value) => rows.filter((record) => overallStatus(record.items) === value).length;

  $('#kpiInspTotal').textContent = nf.format(rows.length);
  $('#kpiInspBuses').textContent = nf.format(new Set(rows.map((record) => record.plate)).size);
  $('#kpiInspOk').textContent = nf.format(count('ok'));
  $('#kpiInspNote').textContent = nf.format(count('note'));
  $('#kpiInspBad').textContent = nf.format(count('bad'));

  $('#inspectionsBody').innerHTML = rows.map((record) => {
    const photos = inspectionPhotosOf(record);
    const thumbs = photos.slice(0, 3).map((photo, index) => `
      <button type="button" data-act="iphoto" data-id="${esc(record.id)}" data-index="${index}" title="${esc(photo.name)}">
        <img src="${esc(photo.thumb)}" alt="">
      </button>`).join('');
    const more = photos.length > 3 ? `<span class="more">+${photos.length - 3}</span>` : '';
    const focus = state.filters.status;
    const itemFocus = state.filters.item;
    const cells = INSPECTION_ITEMS.map((item) => {
      const value = record.items?.[item.key] || 'ok';
      const status = ITEM_STATUS[value] || ITEM_STATUS.ok;
      const flagged = focus && focus !== 'ok' && value === focus;
      const hit = flagged || itemFocus === item.key ? ' hit' : '';
      return `<td class="num cell-status${hit}" data-label="${item.label}" data-act="iedit" data-id="${esc(record.id)}" data-item="${item.key}" title="تعديل البيان — ${item.label}"><span class="st ${status.cls}">${status.label}</span></td>`;
    }).join('');

    return `
      <tr data-id="${esc(record.id)}">
        <td class="date" data-label="التاريخ" title="${formatDateTime(record.date)}${record.user ? ` — أدخله: ${esc(record.user)}` : ''}"><span dir="ltr">${formatDate(record.date)}</span></td>
        <td data-label="النوع">${categoryChip(record)}</td>
        <td class="plate" data-label="الحافلة" title="${esc(record.plate)}">${esc(record.plate)}</td>
        <td data-label="مكان الفحص">${record.location ? esc(record.location) : '—'}</td>
        <td data-label="الموقع الحالي">${locationCell(record.currentLocation, record.currentLocationAt, record.plate)}</td>
        <td data-label="حالة الغسيل">${washStatusCell(record.plate, record.date, washMap.get(plateKey(record.plate)))}</td>
        <td class="num" data-label="كمية الديزل">${record.liters === null || record.liters === undefined ? '—' : nf.format(record.liters)}</td>
        <td class="num" data-label="قراءة العداد">${record.dieselOdometer === null || record.dieselOdometer === undefined ? '—' : nf.format(record.dieselOdometer)}</td>
        <td class="num expiry-cell" data-label="انتهاء الاستمارة">${expiryCell(record.formExpiry)}</td>
        <td class="num expiry-cell" data-label="انتهاء الفحص الدوري">${expiryCell(record.inspectionExpiry)}</td>
        ${cells}
        <td class="notes" data-label="ملاحظات" title="${esc(inspectionNoteText(record))}">${inspectionNoteText(record) ? esc(inspectionNoteText(record)) : '—'}</td>
        <td data-label="مرفقات"><div class="cell-photos">${thumbs}${more}${photos.length ? '' : '<span class="no-photos">لا يوجد</span>'}</div></td>
        <td>
          <div class="row-actions">
            <button class="icon-btn" type="button" data-act="iedit" data-id="${esc(record.id)}" title="تعديل" aria-label="تعديل">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z"/></svg>
            </button>
            <button class="icon-btn danger" type="button" data-act="idelete" data-id="${esc(record.id)}" title="حذف" aria-label="حذف">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18"/><path d="M8 6V4h8v2"/><path d="M19 6l-1 14H6L5 6"/><path d="M10 11v5M14 11v5"/></svg>
            </button>
          </div>
        </td>
      </tr>`;
  }).join('');

  $('#inspEmptyState').hidden = rows.length > 0;
  $('#inspectionsTable').hidden = rows.length === 0;
}

function renderWash() {
  const rows = filteredWash();
  const body = $('#washBody');
  if (!body) return;
  body.innerHTML = rows.map((record, index) => {
    const time = formatDateTime(record.washTime);
    const notes = String(record.notes || '').trim();
    const photos = record.photos || [];
    const thumbs = photos.slice(0, 3).map((photo, photoIndex) => `
      <button type="button" data-act="wphoto" data-id="${esc(record.id)}" data-index="${photoIndex}" title="${esc(photo.name)}">
        <img src="${esc(photo.thumb)}" alt="">
      </button>`).join('');
    const more = photos.length > 3 ? `<span class="more">+${photos.length - 3}</span>` : '';
    return `
      <tr data-id="${esc(record.id)}">
        <td class="num" data-label="م">${index + 1}</td>
        <td class="plate" data-label="رقم الحافلة" title="${esc(record.plate)}">${esc(record.plate)}</td>
        <td data-label="نوع الغسيل">${washTypeBadges(record)}</td>
        <td data-label="إدارة التشغيل">${esc(washMultiText(record, 'operations') || '—')}</td>
        <td data-label="إدارة التخزين">${esc(washMultiText(record, 'storage') || '—')}</td>
        <td data-label="القائم بالمهام">${esc(washWorkersText(record) || '—')}</td>
        <td class="notes" data-label="الملاحظات" title="${esc(notes)}">${notes ? esc(notes) : '—'}</td>
        <td data-label="الموقع الحالي">${locationCell(record.currentLocation, record.currentLocationAt, record.plate)}</td>
        <td data-label="الصور"><div class="cell-photos">${thumbs}${more}${photos.length ? '' : '<span class="no-photos">لا يوجد</span>'}</div></td>
        <td class="date" data-label="وقت الغسيل" title="${time}${record.user ? ` — أدخله: ${esc(record.user)}` : ''}"><span dir="ltr">${time}</span></td>
        <td>
          <div class="row-actions">
            <button class="icon-btn" type="button" data-act="wedit" data-id="${esc(record.id)}" title="تعديل" aria-label="تعديل">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z"/></svg>
            </button>
            <button class="icon-btn danger" type="button" data-act="wdelete" data-id="${esc(record.id)}" title="حذف" aria-label="حذف">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18"/><path d="M8 6V4h8v2"/><path d="M19 6l-1 14H6L5 6"/><path d="M10 11v5M14 11v5"/></svg>
            </button>
          </div>
        </td>
      </tr>`;
  }).join('');

  $('#washEmptyState').hidden = rows.length > 0;
  $('#washTable').hidden = rows.length === 0;
}

function setView(view) {
  const target = ['buses', 'visit', 'fleet', 'wash'].includes(view) ? view : 'diesel';
  if (document.body.dataset.view && document.body.dataset.view !== target) stopAllLocationTracking();
  if (target === 'wash') {
    state.filters.type = '';
    state.filters.status = '';
    state.filters.item = '';
    state.filters.itemStatus = '';
    ['#gType', '#gStatus', '#gItem', '#gItemStatus'].forEach((selector) => {
      const field = $(selector);
      if (field) field.value = '';
    });
    renderWash();
  }
  document.body.dataset.view = target;
  $$('.mod').forEach((button) => {
    const active = button.dataset.view === target;
    button.classList.toggle('active', active);
    button.setAttribute('aria-selected', String(active));
  });
  $('#viewVisit').hidden = target !== 'visit';
  $('#viewFleet').hidden = target !== 'fleet';
  $('#viewDiesel').hidden = target !== 'diesel';
  $('#viewBuses').hidden = target !== 'buses';
  $('#viewWash').hidden = target !== 'wash';
  const searchField = $('#gSearch');
  if (searchField) searchField.placeholder = target === 'wash' ? 'بحث: حافلة، إدارة، ملاحظات…' : 'بحث: لوحة، سائق، ملاحظات…';
  localStorage.setItem('diesel.view', target);
  syncFilterUI();
  renderViewExport();
  maybeAutoFillLocation(target);
}

/* ---------------- lightbox ---------------- */
async function openLightbox(record, index, photos) {
  state.lightbox.record = record;
  state.lightbox.photos = photos || record.photos || [];
  state.lightbox.index = index;
  $('#lightbox').showModal();
  await showLightboxPhoto();
}

async function showLightboxPhoto() {
  const { photos, index, record } = state.lightbox;
  const photo = photos[index];
  if (!photo) return;
  if (state.lightbox.url) URL.revokeObjectURL(state.lightbox.url);
  const stored = await idb.get('photos', photo.id);
  if (!stored) {
    toast('الصورة غير موجودة في التخزين');
    return;
  }
  const url = URL.createObjectURL(stored.blob);
  state.lightbox.url = url;
  $('#lbImg').src = url;
  $('#lbImg').alt = stored.name || 'مرفق';
  $('#lbCaption').textContent = `${record.plate} — ${categoryName(record)}`;
  $('#lbCounter').textContent = `${index + 1} / ${photos.length} — ${stored.name || ''}`;
  $('#lbDownload').href = url;
  $('#lbDownload').download = `${record.plate}-${index + 1}.jpg`;
  $('#lbPrev').disabled = photos.length < 2;
  $('#lbNext').disabled = photos.length < 2;
}

function closeLightbox() {
  if (state.lightbox.url) URL.revokeObjectURL(state.lightbox.url);
  state.lightbox.url = null;
  $('#lightbox').close();
}

/* ---------------- toast ---------------- */
let toastTimer = null;
function toast(message) {
  const node = $('#toast');
  node.textContent = message;
  node.hidden = false;
  requestAnimationFrame(() => node.classList.add('show'));
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    node.classList.remove('show');
    setTimeout(() => { node.hidden = true; }, 220);
  }, 2600);
}

/* ---------------- xlsx writer ---------------- */
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes) {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i += 1) crc = CRC_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function zipStore(files) {
  const encoder = new TextEncoder();
  const chunks = [];
  const central = [];
  let offset = 0;
  const now = new Date();
  const dosTime = ((now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1)) & 0xffff;
  const dosDate = (((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate()) & 0xffff;

  files.forEach((file) => {
    const name = encoder.encode(file.name);
    const data = typeof file.data === 'string' ? encoder.encode(file.data) : file.data;
    const crc = crc32(data);
    const localOffset = offset;

    const header = new Uint8Array(30 + name.length);
    const view = new DataView(header.buffer);
    view.setUint32(0, 0x04034b50, true);
    view.setUint16(4, 20, true);
    view.setUint16(6, 0x0800, true);
    view.setUint16(8, 0, true);
    view.setUint16(10, dosTime, true);
    view.setUint16(12, dosDate, true);
    view.setUint32(14, crc, true);
    view.setUint32(18, data.length, true);
    view.setUint32(22, data.length, true);
    view.setUint16(26, name.length, true);
    view.setUint16(28, 0, true);
    header.set(name, 30);

    chunks.push(header, data);
    offset += header.length + data.length;

    const centralHeader = new Uint8Array(46 + name.length);
    const centralView = new DataView(centralHeader.buffer);
    centralView.setUint32(0, 0x02014b50, true);
    centralView.setUint16(4, 20, true);
    centralView.setUint16(6, 20, true);
    centralView.setUint16(8, 0x0800, true);
    centralView.setUint16(10, 0, true);
    centralView.setUint16(12, dosTime, true);
    centralView.setUint16(14, dosDate, true);
    centralView.setUint32(16, crc, true);
    centralView.setUint32(20, data.length, true);
    centralView.setUint32(24, data.length, true);
    centralView.setUint16(28, name.length, true);
    centralView.setUint16(30, 0, true);
    centralView.setUint16(32, 0, true);
    centralView.setUint16(34, 0, true);
    centralView.setUint16(36, 0, true);
    centralView.setUint32(38, 0, true);
    centralView.setUint32(42, localOffset, true);
    centralHeader.set(name, 46);
    central.push(centralHeader);
  });

  const centralSize = central.reduce((total, part) => total + part.length, 0);
  const end = new Uint8Array(22);
  const endView = new DataView(end.buffer);
  endView.setUint32(0, 0x06054b50, true);
  endView.setUint16(8, files.length, true);
  endView.setUint16(10, files.length, true);
  endView.setUint32(12, centralSize, true);
  endView.setUint32(16, offset, true);

  return new Blob([...chunks, ...central, end], {
    type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  });
}

const columnLetter = (index) => {
  let value = '';
  let n = index + 1;
  while (n > 0) {
    const rem = (n - 1) % 26;
    value = String.fromCharCode(65 + rem) + value;
    n = Math.floor((n - 1) / 26);
  }
  return value;
};

const xmlEsc = (value) => String(value ?? '')
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;').replace(/'/g, '&apos;');

function excelSerial(date) {
  const ms = Date.UTC(date.getFullYear(), date.getMonth(), date.getDate(), date.getHours(), date.getMinutes(), date.getSeconds());
  return (ms - Date.UTC(1899, 11, 30)) / 86400000;
}

function xlsxDate(value) {
  if (!value) return '';
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? '' : date;
}

function xlsxDateOnly(value) {
  const date = xlsxDate(value);
  return date ? { dateOnly: true, date } : '';
}

function sheetXml(sheet) {
  const rows = [sheet.header, ...sheet.rows];
  if (sheet.total) rows.push(sheet.total);

  const sheetRows = rows.map((row, rowIndex) => {
    const r = rowIndex + 1;
    const style = rowIndex === 0 ? ' s="1"' : (sheet.total && rowIndex === rows.length - 1 ? ' s="2"' : '');
    const cells = row.map((value, columnIndex) => {
      const ref = `${columnLetter(columnIndex)}${r}`;
      if (value === null || value === undefined || value === '') return `<c r="${ref}"${style}/>`;
      if (value && value.dateOnly) return `<c r="${ref}" s="4"><v>${excelSerial(value.date)}</v></c>`;
      if (value instanceof Date) return `<c r="${ref}" s="3"><v>${excelSerial(value)}</v></c>`;
      if (typeof value === 'number' && Number.isFinite(value)) return `<c r="${ref}"${style}><v>${value}</v></c>`;
      return `<c r="${ref}"${style} t="inlineStr"><is><t xml:space="preserve">${xmlEsc(value)}</t></is></c>`;
    }).join('');
    return `<row r="${r}"${rowIndex === 0 ? ' ht="26" customHeight="1"' : ''}>${cells}</row>`;
  }).join('');

  const cols = sheet.widths.map((width, index) =>
    `<col min="${index + 1}" max="${index + 1}" width="${width}" customWidth="1"/>`).join('');
  const lastRef = `${columnLetter(sheet.header.length - 1)}${rows.length}`;
  const dataRef = `${columnLetter(sheet.header.length - 1)}${sheet.rows.length + 1}`;

  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
<sheetPr><tabColor rgb="FF0E7490"/></sheetPr>
<dimension ref="A1:${lastRef}"/>
<sheetViews><sheetView rightToLeft="1" tabSelected="1" workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/><selection pane="bottomLeft" activeCell="A2" sqref="A2"/></sheetView></sheetViews>
<sheetFormatPr defaultRowHeight="18"/>
<cols>${cols}</cols>
<sheetData>${sheetRows}</sheetData>
<autoFilter ref="A1:${dataRef}"/>
</worksheet>`;
}

function buildXlsx(sheets) {
  const files = [
    {
      name: '[Content_Types].xml',
      data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
<Default Extension="xml" ContentType="application/xml"/>
<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
${sheets.map((_, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join('')}
<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>
</Types>`,
    },
    {
      name: '_rels/.rels',
      data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
</Relationships>`,
    },
    {
      name: 'xl/workbook.xml',
      data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
<sheets>${sheets.map((sheet, i) => `<sheet name="${xmlEsc(sheet.name)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('')}</sheets>
</workbook>`,
    },
    {
      name: 'xl/_rels/workbook.xml.rels',
      data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
${sheets.map((_, i) => `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join('')}
<Relationship Id="rId${sheets.length + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
</Relationships>`,
    },
    {
      name: 'xl/styles.xml',
      data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
<numFmts count="2"><numFmt numFmtId="164" formatCode="dd/mm/yyyy\ hh:mm"/><numFmt numFmtId="165" formatCode="dd/mm/yyyy"/></numFmts>
<fonts count="3"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><color rgb="FFFFFFFF"/><name val="Calibri"/></font></fonts>
<fills count="4"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FFF1F5F9"/><bgColor indexed="64"/></patternFill></fill><fill><patternFill patternType="solid"><fgColor rgb="FF0E7490"/><bgColor indexed="64"/></patternFill></fill></fills>
<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>
<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
<cellXfs count="5"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="2" fillId="3" borderId="0" xfId="0" applyFont="1" applyFill="1"/><xf numFmtId="0" fontId="1" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1"/><xf numFmtId="164" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/><xf numFmtId="165" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/></cellXfs>
<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>
</styleSheet>`,
    },
    ...sheets.map((sheet, i) => ({ name: `xl/worksheets/sheet${i + 1}.xml`, data: sheetXml(sheet) })),
  ];
  return zipStore(files);
}

function download(blob, filename) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

function dieselDetailSheet(rows, name = 'جرد الديزل') {
  const consumption = consumptionMap();
  return {
    name,
    widths: [6, 18, 16, 14, 14, 16, 16, 12, 10, 12, 12, 12, 10, 34, 24, 14],
    header: ['م', 'التاريخ', 'نوع الوحدة', 'رقم الوحدة', 'السائق', 'المحطة', 'مكان الفحص', 'كمية الديزل (لتر)',
      'سعر اللتر', 'الإجمالي', 'قراءة العداد', 'الاستهلاك (ل/100كم)', 'عدد الصور', 'ملاحظات', 'الموقع الحالي', 'المستخدم'],
    rows: rows.map((record, index) => [
      index + 1,
      xlsxDate(record.date),
      categoryName(record),
      record.plate,
      record.driver || '',
      record.station || '',
      record.location || '',
      record.liters,
      record.price ?? '',
      record.total ?? '',
      record.odometer ?? '',
      consumption.get(record.id) ? Number(consumption.get(record.id).toFixed(2)) : '',
      (record.photos || []).length,
      record.notes || '',
      record.currentLocation || '',
      record.user || '',
    ]),
    total: ['', 'الإجمالي', '', `${rows.length} عملية`, '', '', '',
      Number(sum(rows, (r) => r.liters).toFixed(2)), '',
      Number(sum(rows, (r) => r.total).toFixed(2)), '', '', '', '', '', ''],
  };
}

function dieselSummarySheet(rows) {
  const consumption = consumptionMap();
  const groups = new Map();
  rows.forEach((record) => {
    if (!groups.has(record.plate)) {
      groups.set(record.plate, {
        plate: record.plate, typeName: categoryName(record),
        count: 0, liters: 0, cost: 0, lastDate: record.date, lastRecord: record, values: [],
      });
    }
    const group = groups.get(record.plate);
    group.count += 1;
    group.liters += record.liters || 0;
    group.cost += record.total || 0;
    if (compareRecords(record, group.lastRecord) >= 0) {
      group.lastRecord = record;
      group.lastDate = record.date;
      group.typeName = categoryName(record);
    }
    const value = consumption.get(record.id);
    if (value) group.values.push(value);
  });

  return {
    name: 'ملخص الوحدات',
    widths: [16, 16, 12, 16, 16, 14],
    header: ['رقم الوحدة', 'نوع الوحدة', 'عدد العمليات', 'إجمالي اللترات', 'إجمالي التكلفة', 'متوسط ل/100كم'],
    rows: [...groups.values()].sort((a, b) => b.liters - a.liters).map((group) => [
      group.plate,
      group.typeName,
      group.count,
      Number(group.liters.toFixed(2)),
      Number(group.cost.toFixed(2)),
      group.values.length ? Number((group.values.reduce((t, v) => t + v, 0) / group.values.length).toFixed(2)) : '',
    ]),
  };
}

function inspectionSheet(rows) {
  const statusLabel = (value) => (ITEM_STATUS[value] || ITEM_STATUS.ok).label;
  return {
    name: 'بيان الحافلات',
    widths: [6, 18, 16, 14, 14, 22, 16, 18, 12, 12, 14, 14, ...INSPECTION_ITEMS.map(() => 11), 12, 12, 10, 34, 14],
    header: ['م', 'التاريخ', 'نوع الحافلة', 'رقم الحافلة', 'مكان الفحص', 'الموقع الحالي', 'حالة الغسيل', 'السائق', 'كمية الديزل (لتر)', 'قراءة العداد (كم)',
      'انتهاء الاستمارة', 'انتهاء الفحص الدوري',
      ...INSPECTION_ITEMS.map((item) => item.label),
      'عدد الملاحظات', 'عدد الأعطال', 'عدد المرفقات', 'ملاحظات', 'المستخدم'],
    rows: rows.map((record, index) => {
      const values = INSPECTION_ITEMS.map((item) => record.items?.[item.key] || 'ok');
      const wash = washStatusFor(record.plate, record.date);
      return [
        index + 1,
        xlsxDate(record.date),
        categoryName(record),
        record.plate,
        record.location || '',
        record.currentLocation || '',
        `${wash.label} — ${wash.detail}`,
        record.driver || '',
        record.liters ?? '',
        record.dieselOdometer ?? '',
        xlsxDateOnly(record.formExpiry),
        xlsxDateOnly(record.inspectionExpiry),
        ...values.map(statusLabel),
        values.filter((value) => value === 'note').length,
        values.filter((value) => value === 'bad').length,
        inspectionPhotosOf(record).length,
        inspectionNoteText(record),
        record.user || '',
      ];
    }),
  };
}

function vehicleSheet(rows) {
  const stats = visitStatsByPlate();
  return {
    name: 'المركبات',
    widths: [6, 20, 18, 18, 14, 12, 26, 24],
    header: ['م', 'رقم الحافلة', 'النوع', 'السائق', 'آخر جولة', 'عدد الجولات', 'ملاحظات', 'الموقع الحالي'],
    rows: [...rows].sort(compareVehicles).map((vehicle, index) => {
      const stat = stats.get(plateKey(vehicle.plate));
      return [
        index + 1,
        vehicle.plate,
        categoryName(vehicle),
        vehicle.driver || '',
        stat ? xlsxDate(stat.date) : '',
        stat ? stat.count : 0,
        vehicle.notes || '',
        vehicle.currentLocation || '',
      ];
    }),
  };
}

function washSheet(rows) {
  return {
    name: 'متابعة الغسيل',
    widths: [6, 20, 22, 22, 22, 22, 10, 34, 24, 18, 16],
    header: ['م', 'رقم الحافلة', 'نوع الغسيل', 'إدارة التشغيل', 'إدارة التخزين', 'القائم بالمهام', 'عدد الصور', 'الملاحظات', 'الموقع الحالي', 'وقت الغسيل', 'المستخدم'],
    rows: rows.map((record, index) => [
      index + 1,
      record.plate,
      washTypesText(record),
      washMultiText(record, 'operations'),
      washMultiText(record, 'storage'),
      washWorkersText(record),
      (record.photos || []).length,
      record.notes || '',
      record.currentLocation || '',
      xlsxDate(record.washTime),
      record.user || '',
    ]),
  };
}

function exportExcel() {
  if (!can('export')) {
    toast('لا تملك صلاحية التصدير');
    return;
  }
  const dieselRows = filteredRecords();
  const inspectionRows = filteredInspections();
  const washRows = filteredWash();
  if (!dieselRows.length && !inspectionRows.length && !washRows.length) {
    toast('لا توجد بيانات للتصدير');
    return;
  }

  const sheets = [];
  if (dieselRows.length) sheets.push(dieselDetailSheet(dieselRows), dieselSummarySheet(dieselRows));
  if (inspectionRows.length) sheets.push(inspectionSheet(inspectionRows));
  if (washRows.length) sheets.push(washSheet(washRows));

  download(buildXlsx(sheets), `تقرير-فحص-المركبات-${localDateKey(new Date())}.xlsx`);
  toast('تم تصدير ملف Excel');
}

const VIEW_EXPORT = {
  fleet: { label: 'تصدير المركبات', file: 'المركبات', empty: 'لا توجد مركبات للتصدير' },
  visit: { label: 'تصدير الجولات', file: 'جولات-الحافلات', empty: 'لا توجد جولات للتصدير' },
  diesel: { label: 'تصدير الديزل', file: 'جرد-الديزل', empty: 'لا توجد سجلات للتصدير' },
  buses: { label: 'تصدير البيانات', file: 'بيان-الحافلات', empty: 'لا توجد بيانات للتصدير' },
  wash: { label: 'تصدير متابعة الغسيل', file: 'متابعة-الغسيل', empty: 'لا توجد سجلات غسيل للتصدير' },
};

function activeView() {
  return document.body.dataset.view || 'fleet';
}

function renderViewExport() {
  const view = activeView();
  const meta = VIEW_EXPORT[view] || VIEW_EXPORT.fleet;
  [['#btnViewExcel', 'Excel'], ['#btnViewPdf', 'PDF']].forEach(([selector, kind]) => {
    const button = $(selector);
    if (!button) return;
    button.dataset.view = view;
    button.title = `${meta.label} — ${kind}`;
    button.setAttribute('aria-label', `${meta.label} — ${kind}`);
  });
}

function exportViewExcel() {
  if (!can('export')) {
    toast('لا تملك صلاحية التصدير');
    return;
  }
  const view = activeView();
  const meta = VIEW_EXPORT[view] || VIEW_EXPORT.fleet;
  const stamp = localDateKey(new Date());
  let sheets = [];

  if (view === 'fleet') {
    const rows = filteredVehicles();
    if (!rows.length) {
      toast(meta.empty);
      return;
    }
    sheets = [vehicleSheet(rows)];
  } else if (view === 'visit') {
    const rows = filteredRecords().filter((record) => record.visitId);
    if (!rows.length) {
      toast(meta.empty);
      return;
    }
    sheets = [dieselDetailSheet(rows, 'جولات الحافلات')];
  } else if (view === 'diesel') {
    const rows = filteredRecords();
    if (!rows.length) {
      toast(meta.empty);
      return;
    }
    sheets = [dieselDetailSheet(rows), dieselSummarySheet(rows)];
  } else if (view === 'buses') {
    const rows = filteredInspections();
    if (!rows.length) {
      toast(meta.empty);
      return;
    }
    sheets = [inspectionSheet(rows)];
  } else {
    const rows = filteredWash();
    if (!rows.length) {
      toast(meta.empty);
      return;
    }
    sheets = [washSheet(rows)];
  }

  download(buildXlsx(sheets), `${meta.file}-${stamp}.xlsx`);
  toast(`تم ${meta.label.replace('تصدير', 'تصدير')} إلى Excel`);
}

/* ---------------- pdf report ---------------- */
function filterSummary(filters) {
  const parts = [];
  if (filters.type) parts.push(categoryOf(filters.type)?.name || '');
  if (filters.status) parts.push(ITEM_STATUS[filters.status]?.label || '');
  if (filters.item) {
    const label = INSPECTION_ITEMS.find((item) => item.key === filters.item)?.label || '';
    const value = filters.itemStatus;
    const state_ = value === 'issue' ? 'ملاحظة أو تلف' : (value === 'all' ? '' : ITEM_STATUS[value]?.label || '');
    parts.push(state_ ? `${label}: ${state_}` : label);
  }
  if (filters.from) parts.push(`من ${filters.from}`);
  if (filters.to) parts.push(`إلى ${filters.to}`);
  if (filters.q) parts.push(`بحث: ${filters.q}`);
  return parts.filter(Boolean).length ? `تصفية: ${parts.filter(Boolean).join(' — ')}` : 'جميع السجلات';
}

function pdfShell({ title, subtitle, meta, kpis, table, note, dense = INSPECTION_ITEMS.length > 16 }) {
  return `<div class="rpt">
    <header class="rpt-head">
      <div>
        <div class="rpt-title">${esc(title)}</div>
        <div class="rpt-sub">${esc(subtitle)}</div>
      </div>
      <div class="rpt-meta">${meta}</div>
    </header>
    <div class="rpt-kpis">${kpis.map(([label, value, sub]) => `
      <div class="rpt-kpi"><span>${esc(label)}</span><strong>${value}</strong><small>${esc(sub)}</small></div>`).join('')}
    </div>
    <table class="rpt-table${dense ? ' dense' : ''}">${table}</table>
    <footer class="rpt-foot"><span>${esc(note)}</span><span dir="ltr">${formatDateTime(new Date())}</span></footer>
  </div>`;
}

/* html2canvas لا يقصّ محتوى الخلايا (overflow:hidden غير مدعوم)، فنقصّ النص بأنفسنا */
function fitOneLine(root) {
  root.querySelectorAll('.rpt-table td.plate').forEach((cell) => {
    if (cell.scrollWidth <= cell.clientWidth + 1) return;
    let size = parseFloat(getComputedStyle(cell).fontSize) || 9;
    while (size > 5.4 && cell.scrollWidth > cell.clientWidth + 1) {
      size -= 0.2;
      cell.style.fontSize = `${size.toFixed(1)}px`;
    }
  });
}

function fitCellText(root) {
  root.querySelectorAll('.rpt-table td:not(.plate), .rpt-table th').forEach((cell) => {
    if (cell.children.length || !cell.textContent.trim()) return;
    if (cell.scrollWidth <= cell.clientWidth + 1) return;
    const text = cell.textContent;
    let low = 0;
    let high = text.length;
    let best = '…';
    while (low <= high) {
      const mid = (low + high) >> 1;
      cell.textContent = `${text.slice(0, mid).trimEnd()}…`;
      if (cell.scrollWidth <= cell.clientWidth + 1) {
        best = cell.textContent;
        low = mid + 1;
      } else {
        high = mid - 1;
      }
    }
    cell.textContent = best;
  });
}

function thumbsHtml(photos) {
  const list = (photos || []).slice(0, 3);
  if (!list.length) return '<span class="rpt-empty">لا يوجد</span>';
  return `<div class="rpt-thumbs">${list.map((photo) => `<img src="${esc(photo.thumb)}" alt="">`).join('')}</div>`;
}

function buildDieselReport(rows, meta) {
  const consumption = consumptionMap();
  const kpis = [
    ...state.settings.categories.map((category) => {
      const list = rows.filter((record) => record.type === category.id);
      return [category.name, `${nf.format(sum(list, (r) => r.liters))} لتر`, `${nf.format(list.length)} عملية`];
    }),
    ['إجمالي الديزل', `${nf.format(sum(rows, (r) => r.liters))} لتر`, `${nf.format(rows.length)} عملية`],
    ['إجمالي التكلفة', `${money.format(sum(rows, (r) => r.total))} ${state.settings.currency}`, 'حسب الأسعار المدخلة'],
  ];

  const body = rows.map((record, index) => `
    <tr>
      <td class="num">${index + 1}</td>
      <td class="num" dir="ltr">${formatDate(record.date)}</td>
      <td><span class="rpt-type">${esc(categoryName(record))}</span></td>
      <td class="plate">${esc(record.plate)}</td>
      <td>${esc(record.driver || '—')}</td>
      <td>${esc(record.location || '—')}</td>
      <td class="num">${nf.format(record.liters)}</td>
      <td class="num">${record.price === null || record.price === undefined ? '—' : nf.format(record.price)}</td>
      <td class="num">${record.total === null || record.total === undefined ? '—' : money.format(record.total)}</td>
      <td class="num">${record.odometer === null || record.odometer === undefined ? '—' : nf.format(record.odometer)}</td>
      <td class="num">${consumption.get(record.id) ? nf.format(consumption.get(record.id)) : '—'}</td>
      <td>${thumbsHtml(record.photos)}</td>
      <td>${esc(record.notes || '—')}</td>
    </tr>`).join('');

  const table = `
    <thead><tr>
      <th style="width:26px">م</th>
      <th style="width:66px">التاريخ</th>
      <th style="width:70px">النوع</th>
      <th style="width:112px">الوحدة</th>
      <th style="width:100px">السائق</th>
      <th style="width:64px">مكان الفحص</th>
      <th style="width:62px">الكمية (ل)</th>
      <th style="width:44px">السعر</th>
      <th style="width:58px">الإجمالي</th>
      <th style="width:58px">العداد</th>
      <th style="width:50px">ل/100كم</th>
      <th style="width:54px">الصور</th>
      <th>ملاحظات</th>
    </tr></thead>
    <tbody>${body}</tbody>
    <tfoot><tr>
      <td colspan="6">الإجمالي (${nf.format(rows.length)} عملية)</td>
      <td class="num">${nf.format(sum(rows, (r) => r.liters))}</td>
      <td></td>
      <td class="num">${money.format(sum(rows, (r) => r.total))}</td>
      <td colspan="4"></td>
    </tr></tfoot>`;

  return pdfShell({
    title: 'جرد الديزل',
    subtitle: `تقرير عمليات تعبئة الوقود — ${nf.format(rows.length)} عملية`,
    meta,
    kpis,
    table,
    note: 'بيانات محفوظة محليًا في متصفح الجهاز — التقرير للاطلاع والمشاركة.',
  });
}

function reportItemLabel(item) {
  const words = item.label.split(' ');
  if (words.length < 2) return esc(item.label);
  const perLine = Math.max(1, Math.ceil(words.length / (item.label.length > 18 ? 3 : 2)));
  const lines = [];
  for (let i = 0; i < words.length; i += perLine) lines.push(words.slice(i, i + perLine).join(' '));
  return lines.map(esc).join('<br>');
}

function reportItemWidth() {
  return 26;
}

const ITEM_GLYPH = { ok: '✓', note: '!', bad: '✗' };

function buildBusesReport(rows, meta) {
  const count = (status) => rows.filter((record) => overallStatus(record.items) === status).length;
  const kpis = [
    ['بيانات الحافلات', `${nf.format(rows.length)} بيان`, `${nf.format(new Set(rows.map((r) => r.plate)).size)} حافلة`],
    ['سليمة بالكامل', `${nf.format(count('ok'))}`, 'كل الأجزاء سليمة'],
    ['بها ملاحظات فقط', `${nf.format(count('note'))}`, 'ملاحظة بدون أعطال'],
    ['بها أعطال', `${nf.format(count('bad'))}`, 'تحتاج صيانة'],
  ];

  const body = rows.map((record, index) => {
    const expiry = [
      record.formExpiry ? `استمارة: ${formatDate(record.formExpiry)}` : '',
      record.inspectionExpiry ? `فحص دوري: ${formatDate(record.inspectionExpiry)}` : '',
    ].filter(Boolean).join(' · ');
    const location = record.location ? `مكان الفحص: ${record.location}` : '';
    const wash = washStatusFor(record.plate, record.date);
    const notes = [location, `الغسيل: ${wash.label}`, expiry, inspectionNoteText(record)].filter(Boolean).join(' — ');
    return `
    <tr>
      <td class="num">${index + 1}</td>
      <td class="num" dir="ltr">${formatDate(record.date)}</td>
      <td><span class="rpt-type">${esc(categoryName(record))}</span></td>
      <td class="plate">${esc(record.plate)}</td>
      <td>${esc(record.driver || '—')}</td>
      <td class="num">${record.liters === null || record.liters === undefined ? '—' : nf.format(record.liters)}</td>
      <td class="num">${record.dieselOdometer === null || record.dieselOdometer === undefined ? '—' : nf.format(record.dieselOdometer)}</td>
      ${INSPECTION_ITEMS.map((item) => {
        const status = ITEM_STATUS[record.items?.[item.key]] || ITEM_STATUS.ok;
        return `<td class="num"><span class="rpt-chip sym ${status.cls.replace('st-', '')}" title="${status.label}">${ITEM_GLYPH[status.cls.replace('st-', '')]}</span></td>`;
      }).join('')}
      <td>${esc(notes || '—')}</td>
      <td>${thumbsHtml(inspectionPhotosOf(record))}</td>
    </tr>`;
  }).join('');

  const table = `
    <thead><tr>
      <th style="width:20px">م</th>
      <th style="width:54px">التاريخ</th>
      <th style="width:50px">النوع</th>
      <th style="width:100px">الحافلة</th>
      <th style="width:70px">السائق</th>
      <th style="width:40px">الديزل</th>
      <th style="width:44px">العداد</th>
      ${INSPECTION_ITEMS.map((item) => `<th class="th-item" style="width:${reportItemWidth()}px">${reportItemLabel(item)}</th>`).join('')}
      <th>ملاحظات</th>
      <th style="width:36px">الصور</th>
    </tr></thead>
    <tbody>${body}</tbody>`;

  return pdfShell({
    title: 'بيان الحافلات',
    subtitle: `تقرير حالة الحافلات — ${nf.format(rows.length)} بيان`,
    meta,
    kpis,
    table,
    note: 'المفتاح: ✓ سليم · ! ملاحظة · ✗ تالف — راجع الملاحظات والصور لكل حافلة.',
  });
}

function buildWashReport(rows, meta) {
  const today = localDateKey(new Date());
  const todayCount = rows.filter((record) => localDateKey(record.washTime) === today).length;
  const last = rows[0];
  const kpis = [
    ['سجلات الغسيل', `${nf.format(rows.length)} سجل`, `${nf.format(new Set(rows.map((r) => r.plate)).size)} حافلة`],
    ['غسيل اليوم', `${nf.format(todayCount)}`, formatDate(new Date())],
    ['آخر غسيل', last ? formatTime(last.washTime) : '—', last ? formatDate(last.washTime) : 'لا يوجد'],
  ];

  const body = rows.map((record, index) => `
    <tr>
      <td class="num">${index + 1}</td>
      <td class="plate">${esc(record.plate)}</td>
      <td>${esc(washTypesText(record) || '—')}</td>
      <td>${esc(washMultiText(record, 'operations') || '—')}</td>
      <td>${esc(washMultiText(record, 'storage') || '—')}</td>
      <td>${esc(washWorkersText(record) || '—')}</td>
      <td>${esc(record.notes || '—')}</td>
      <td>${thumbsHtml(record.photos)}</td>
      <td class="num" dir="ltr">${formatDateTime(record.washTime)}</td>
    </tr>`).join('');

  const table = `
    <thead><tr>
      <th style="width:26px">م</th>
      <th style="width:120px">رقم الحافلة</th>
      <th style="width:140px">نوع الغسيل</th>
      <th style="width:130px">إدارة التشغيل</th>
      <th style="width:130px">إدارة التخزين</th>
      <th style="width:130px">القائم بالمهام</th>
      <th>الملاحظات</th>
      <th style="width:56px">الصور</th>
      <th style="width:110px">وقت الغسيل</th>
    </tr></thead>
    <tbody>${body}</tbody>`;

  return pdfShell({
    title: 'متابعة الغسيل',
    subtitle: `تقرير غسيل الحافلات — ${nf.format(rows.length)} سجل`,
    meta,
    kpis,
    table,
    note: 'سجل واحد لكل عملية غسيل — يشمل نوع الغسيل وإدارة التشغيل وإدارة التخزين والقائم بالمهام والملاحظات ووقت الغسيل.',
    dense: false,
  });
}

function buildFleetReport(rows, meta) {
  const stats = visitStatsByPlate();
  const sorted = [...rows].sort(compareVehicles);
  const kpis = [
    ['المركبات', `${nf.format(sorted.length)} مركبة`, `${nf.format(new Set(sorted.map((vehicle) => categoryName(vehicle))).size)} نوع`],
    ['لها جولات', `${nf.format(sorted.filter((vehicle) => stats.get(plateKey(vehicle.plate))).length)}`, 'تم فحصها مرة على الأقل'],
    ['بها ملاحظات', `${nf.format(sorted.filter((vehicle) => (vehicle.notes || '').trim()).length)}`, 'ملاحظات مسجلة'],
  ];

  const body = sorted.map((vehicle, index) => {
    const stat = stats.get(plateKey(vehicle.plate));
    return `<tr>
      <td class="num">${index + 1}</td>
      <td class="plate">${esc(vehicle.plate)}</td>
      <td><span class="rpt-type">${esc(categoryName(vehicle))}</span></td>
      <td>${esc(vehicle.driver || '—')}</td>
      <td class="num" dir="ltr">${stat ? formatDate(stat.date) : '—'}</td>
      <td class="num">${stat ? nf.format(stat.count) : '0'}</td>
      <td>${esc(vehicle.notes || '—')}</td>
    </tr>`;
  }).join('');

  const table = `
    <thead><tr>
      <th style="width:26px">م</th>
      <th style="width:124px">رقم الحافلة</th>
      <th style="width:112px">النوع</th>
      <th style="width:120px">السائق</th>
      <th style="width:78px">آخر جولة</th>
      <th style="width:58px">الجولات</th>
      <th>ملاحظات</th>
    </tr></thead>
    <tbody>${body}</tbody>`;

  return pdfShell({
    title: 'المركبات',
    subtitle: `قائمة المركبات — ${nf.format(sorted.length)} مركبة`,
    meta,
    kpis,
    table,
    note: 'قائمة المركبات المسجلة مع آخر جولة وعدد الجولات.',
  });
}

function buildVisitReport(rows, meta) {
  const visits = new Set(rows.map((record) => record.visitId)).size;
  const inspectionsByVisit = new Map(state.inspections.map((record) => [record.visitId, record]));
  const sorted = [...rows].sort((a, b) => new Date(a.date) - new Date(b.date));
  const kpis = [
    ['الجولات', `${nf.format(visits)} جولة`, `${nf.format(sorted.length)} عملية`],
    ['إجمالي الديزل', `${nf.format(sum(sorted, (record) => record.liters))} لتر`, 'حسب الكميات المسجلة'],
    ['إجمالي التكلفة', `${money.format(sum(sorted, (record) => record.total))} ${state.settings.currency}`, 'حسب الأسعار المدخلة'],
  ];

  const body = sorted.map((record, index) => {
    const inspection = inspectionsByVisit.get(record.visitId);
    const location = inspection?.location ? `مكان الفحص: ${inspection.location}` : '';
    const notes = [location, record.notes].filter(Boolean).join(' — ');
    return `
    <tr>
      <td class="num">${index + 1}</td>
      <td class="num" dir="ltr">${formatDate(record.date)}</td>
      <td><span class="rpt-type">${esc(categoryName(record))}</span></td>
      <td class="plate">${esc(record.plate)}</td>
      <td>${esc(record.driver || '—')}</td>
      <td class="num">${record.liters === null || record.liters === undefined ? '—' : nf.format(record.liters)}</td>
      <td class="num">${record.odometer === null || record.odometer === undefined ? '—' : nf.format(record.odometer)}</td>
      <td class="num">${record.total === null || record.total === undefined ? '—' : money.format(record.total)}</td>
      <td>${esc(notes || '—')}</td>
    </tr>`;
  }).join('');

  const table = `
    <thead><tr>
      <th style="width:26px">م</th>
      <th style="width:68px">التاريخ</th>
      <th style="width:76px">النوع</th>
      <th style="width:112px">الوحدة</th>
      <th style="width:100px">السائق</th>
      <th style="width:62px">الكمية (ل)</th>
      <th style="width:58px">العداد</th>
      <th style="width:62px">الإجمالي</th>
      <th>ملاحظات</th>
    </tr></thead>
    <tbody>${body}</tbody>
    <tfoot><tr>
      <td colspan="5">الإجمالي (${nf.format(sorted.length)} عملية)</td>
      <td class="num">${nf.format(sum(sorted, (record) => record.liters))}</td>
      <td></td>
      <td class="num">${money.format(sum(sorted, (record) => record.total))}</td>
      <td></td>
    </tr></tfoot>`;

  return pdfShell({
    title: 'جولات الحافلات',
    subtitle: `تقرير جولات الحافلة — ${nf.format(visits)} جولة`,
    meta,
    kpis,
    table,
    note: 'كل جولة تجمع بيان الفحص وجرد الديزل في سجل واحد.',
  });
}

async function exportPdf(trigger = null) {
  if (!can('export')) {
    toast('لا تملك صلاحية التصدير');
    return;
  }
  if (!window.html2canvas || !window.jspdf?.jsPDF) {
    toast('مكتبة PDF غير متوفرة');
    return;
  }

  const view = document.body.dataset.view || 'fleet';
  const rows = view === 'fleet'
    ? filteredVehicles()
    : view === 'visit'
      ? filteredRecords().filter((record) => record.visitId)
      : view === 'diesel'
        ? filteredRecords()
        : view === 'wash'
          ? filteredWash()
          : filteredInspections();
  if (!rows.length) {
    toast('لا توجد بيانات للتصدير');
    return;
  }

  const button = trigger || $('#btnPdf');
  if (button) button.disabled = true;
  toast('جارٍ إنشاء ملف PDF…');
  const host = $('#pdfReport');
  const meta = `<div>تاريخ الإصدار: <span dir="ltr">${formatDateTime(new Date())}</span></div>
    <div class="meta-filter${filtersActive() ? ' on' : ''}">${esc(filterSummary(state.filters))}</div>`;

  const builder = { fleet: buildFleetReport, visit: buildVisitReport, diesel: buildDieselReport, buses: buildBusesReport, wash: buildWashReport }[view] || buildDieselReport;
  host.innerHTML = builder(rows, meta);
  const report = host.firstElementChild;
  fitOneLine(report);
  fitCellText(report);

  try {
    await document.fonts?.ready;
    await Promise.all(Array.from(host.querySelectorAll('img')).map((img) => img.decode?.().catch(() => {})));

    const { jsPDF } = window.jspdf;
    const pdf = new jsPDF({ orientation: 'landscape', unit: 'mm', format: 'a4' });
    const margin = 7;
    const contentWidth = 297 - margin * 2;
    const contentHeight = 210 - margin * 2;

    const headEl = report.querySelector('.rpt-head');
    const kpisEl = report.querySelector('.rpt-kpis');
    const tableEl = report.querySelector('.rpt-table');
    const theadEl = tableEl?.querySelector('thead');
    const tfootEl = tableEl?.querySelector('tfoot');
    const footEl = report.querySelector('.rpt-foot');
    const noteText = footEl?.querySelector('span')?.textContent || '';
    const dense = tableEl?.classList.contains('dense') ? ' dense' : '';
    const rowEls = Array.from(tableEl?.querySelectorAll('tbody tr') || []);

    const widthPx = report.offsetWidth || 1123;
    const pagePx = Math.floor(contentHeight * (widthPx / contentWidth));
    const usable = pagePx - 56;
    const footHeight = (footEl?.offsetHeight || 0) + 12;
    const headHeight = (headEl?.offsetHeight || 0) + (kpisEl?.offsetHeight || 0) + 28;
    const theadHeight = theadEl?.offsetHeight || 0;
    const tfootHeight = tfootEl?.offsetHeight || 0;
    const firstBudget = usable - headHeight - theadHeight - footHeight - tfootHeight - 12;
    const nextBudget = usable - theadHeight - footHeight - tfootHeight - 12;

    const chunks = [];
    let current = [];
    let used = 0;
    let budget = firstBudget;
    rowEls.forEach((tr, index) => {
      const height = tr.offsetHeight;
      if (current.length && used + height > budget) {
        chunks.push(current);
        current = [];
        used = 0;
        budget = nextBudget;
      }
      current.push(index);
      used += height;
    });
    if (current.length) chunks.push(current);
    if (!chunks.length) chunks.push([]);

    const total = chunks.length;
    const pages = chunks.map((indices, pageIndex) => `<div class="rpt">
      ${pageIndex === 0 ? `${headEl?.outerHTML || ''}${kpisEl?.outerHTML || ''}` : ''}
      <table class="rpt-table${dense}">${theadEl?.outerHTML || ''}<tbody>${indices.map((i) => rowEls[i].outerHTML).join('')}</tbody>${pageIndex === total - 1 && tfootEl ? tfootEl.outerHTML : ''}</table>
      <footer class="rpt-foot"><span>${esc(noteText)}</span><span dir="ltr">${formatDateTime(new Date())} — ${pageIndex + 1} / ${total}</span></footer>
    </div>`);

    for (let index = 0; index < pages.length; index += 1) {
      host.innerHTML = pages[index];
      const pageEl = host.firstElementChild;
      fitOneLine(pageEl);
      fitCellText(pageEl);
      const canvas = await html2canvas(pageEl, { scale: 2, backgroundColor: '#ffffff', useCORS: true, logging: false });
      if (index) pdf.addPage();
      pdf.addImage(canvas.toDataURL('image/jpeg', 0.92), 'JPEG', margin, margin, contentWidth, canvas.height / (canvas.width / contentWidth));
    }

    const fileNames = { fleet: 'المركبات', visit: 'جولات-الحافلات', diesel: 'جرد-الديزل', buses: 'بيان-الحافلات', wash: 'متابعة-الغسيل' };
    pdf.save(`فحص-المركبات-${fileNames[view] || 'تقرير'}-${localDateKey(new Date())}.pdf`);
    toast('تم إنشاء ملف PDF');
  } catch (error) {
    console.error(error);
    toast('تعذر إنشاء ملف PDF');
  } finally {
    host.innerHTML = '';
    if (button) button.disabled = false;
  }
}

/* ---------------- backup / restore ---------------- */
async function exportBackup() {
  if (!can('export')) {
    toast('لا تملك صلاحية التصدير');
    return;
  }
  toast('جارٍ تجهيز النسخة الاحتياطية…');
  const photos = {};
  for (const record of [...state.records, ...state.inspections, ...state.wash]) {
    for (const photo of (record.items ? inspectionPhotosOf(record) : record.photos || [])) {
      if (photos[photo.id]) continue;
      const stored = await idb.get('photos', photo.id);
      if (stored) photos[photo.id] = { name: stored.name, data: await blobToDataURL(stored.blob) };
    }
  }
  const payload = {
    app: 'diesel-inventory', version: 4,
    exportedAt: new Date().toISOString(),
    settings: state.settings,
    records: state.records,
    inspections: state.inspections,
    vehicles: state.vehicles,
    wash: state.wash,
    photos,
  };
  download(new Blob([JSON.stringify(payload)], { type: 'application/json' }),
    `نسخة-فحص-المركبات-${localDateKey(new Date())}.json`);
  toast('تم إنشاء النسخة الاحتياطية');
}

async function backupText(file) {
  const buffer = await file.arrayBuffer();
  if (!(await isZipBuffer(file, buffer))) return decodeTextFile(buffer);
  const entries = await readZipEntries(buffer);
  const json = entries.find((entry) => /\.json$/i.test(entry.name) && zipEntryAllowed(entry.name));
  if (!json) throw new Error('الملف المضغوط لا يحتوي على ملف نسخة احتياطية (json)');
  return decodeTextFile(json.bytes.slice().buffer);
}

function backupRecordIssue(record, label) {
  if (!record || typeof record !== 'object' || Array.isArray(record)) return `${label} غير صالح`;
  if (typeof record.id !== 'string' || !record.id.trim()) return `${label} بلا معرّف`;
  if (record.photos !== undefined && !Array.isArray(record.photos)) return `${label} بصور غير صالحة`;
  return '';
}

function validateBackupPayload(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new Error('ملف غير صالح');
  if (!Array.isArray(payload.records)) throw new Error('ملف غير صالح');
  for (const [key, label] of [['records', 'سجل ديزل'], ['inspections', 'بيان حالة'], ['vehicles', 'مركبة'], ['wash', 'سجل غسيل']]) {
    if (payload[key] !== undefined && !Array.isArray(payload[key])) throw new Error(`${label} غير صالح`);
  }
  for (const [key, label] of [['records', 'سجل ديزل'], ['inspections', 'بيان حالة'], ['vehicles', 'مركبة'], ['wash', 'سجل غسيل']]) {
    for (const record of payload[key] || []) {
      const issue = backupRecordIssue(record, label);
      if (issue) throw new Error(issue);
    }
  }
  const photos = payload.photos === undefined ? {} : payload.photos;
  if (!photos || typeof photos !== 'object' || Array.isArray(photos)) throw new Error('صور النسخة غير صالحة');
  for (const [id, photo] of Object.entries(photos)) {
    if (!id || !photo || typeof photo !== 'object' || typeof photo.data !== 'string'
      || !/^data:image\/[a-z0-9.+-]+;base64,/i.test(photo.data)) {
      throw new Error('صورة غير صالحة داخل النسخة');
    }
  }
  if (payload.settings !== undefined && (!payload.settings || typeof payload.settings !== 'object')) {
    throw new Error('إعدادات النسخة غير صالحة');
  }
  return {
    records: payload.records,
    inspections: payload.inspections || [],
    vehicles: payload.vehicles || [],
    wash: payload.wash || [],
    photos,
    settings: payload.settings,
  };
}

async function importBackup(file) {
  if (!can('restore')) {
    toast('لا تملك صلاحية الاستعادة');
    return;
  }
  try {
    const payload = validateBackupPayload(JSON.parse(await backupText(file)));
    const inspectionCount = payload.inspections.length;
    const vehicleCount = payload.vehicles.length;
    const washPart = payload.wash.length ? ` و${payload.wash.length} سجل غسيل` : '';
    const message = `سيتم استبدال البيانات الحالية بـ ${payload.records.length} سجل ديزل و${inspectionCount} بيان حالة و${vehicleCount} مركبة${washPart}. متابعة؟`;
    if (!confirm(message)) return;

    // نبني كل الصور قبل فتح المعاملة كي لا تُمسح البيانات إذا كانت إحداها تالفة.
    const photoRows = Object.entries(payload.photos).map(([id, photo]) => ({
      id,
      blob: dataURLToBlob(photo.data),
      name: String(photo.name || 'صورة'),
    }));
    await idb.replaceAll({
      records: payload.records,
      photos: photoRows,
      inspections: payload.inspections,
      vehicles: payload.vehicles,
      wash: payload.wash,
    });
    if (payload.settings) {
      const incoming = payload.settings;
      if (Array.isArray(incoming.categories) && incoming.categories.length) {
        state.settings = {
          categories: incoming.categories,
          currency: incoming.currency || state.settings.currency,
          price: Number.isFinite(incoming.price) && incoming.price > 0 ? incoming.price : state.settings.price,
          workers: Array.isArray(incoming.workers)
            ? [...new Set(incoming.workers.map((name) => cleanWashWorkerName(name)).filter(Boolean))]
            : state.settings.workers,
          location: normalizeLocationSettings(incoming.location || state.settings.location),
        };
      } else {
        state.settings.categories = state.settings.categories.map((category) => {
          if (category.id === 'A' && incoming.A) return { ...category, name: incoming.A };
          if (category.id === 'B' && incoming.B) return { ...category, name: incoming.B };
          return category;
        });
        state.settings.currency = incoming.currency || state.settings.currency;
        state.settings.location = normalizeLocationSettings(incoming.location || state.settings.location);
        if (Array.isArray(incoming.workers)) {
          state.settings.workers = [...new Set(incoming.workers.map((name) => cleanWashWorkerName(name)).filter(Boolean))];
        }
      }
      saveSettings();
      applySettings();
      renderWashWorkers();
    }
    resetForm();
    resetInspectionForm();
    await refresh();
    scheduleSync();
    toast('تمت استعادة النسخة الاحتياطية');
  } catch (error) {
    console.error(error);
    toast('تعذرت الاستعادة — تأكد من الملف');
  }
}

/* ---------------- events ---------------- */
function wireWash() {
  $('#washForm')?.addEventListener('submit', saveWash);
  $('#washPlate')?.addEventListener('input', renderWashType);
  $('#washTime')?.addEventListener('input', () => setWashTimeMode(true));
  $('#washNow')?.addEventListener('click', setWashTimeNow);
  $('#washTypes')?.addEventListener('click', (event) => {
    const button = event.target.closest('.wash-type');
    if (!button) return;
    const key = button.dataset.washType;
    if (state.washTypeDraft.has(key)) state.washTypeDraft.delete(key);
    else state.washTypeDraft.add(key);
    renderWashTypeDraft();
  });
  $('#washReset')?.addEventListener('click', resetWashForm);
  $('#washWorkerAdd')?.addEventListener('click', addWashWorker);
  $('#washWorkersAll')?.addEventListener('change', (event) => {
    const boxes = $$('#washWorkerList input[type="checkbox"]');
    boxes.forEach((box) => {
      if (event.target.checked) state.washWorkerDraft.add(box.value);
      else state.washWorkerDraft.delete(box.value);
    });
    renderWashWorkers();
  });
  $('#washWorkerList')?.addEventListener('change', (event) => {
    const box = event.target.closest('input[type="checkbox"]');
    if (!box) return;
    if (box.checked) state.washWorkerDraft.add(box.value);
    else state.washWorkerDraft.delete(box.value);
    syncWashWorkersAll();
  });
  $('#washWorkerList')?.addEventListener('click', (event) => {
    const edit = event.target.closest('[data-worker-edit]');
    if (edit) {
      editWashWorker(edit.dataset.workerEdit);
      return;
    }
    const remove = event.target.closest('[data-worker-del]');
    if (remove) deleteWashWorker(remove.dataset.workerDel);
  });
  $('#washCancelEdit')?.addEventListener('click', () => {
    resetWashForm();
    window.scrollTo({ top: 0, behavior: 'smooth' });
  });

  $('#washBody')?.addEventListener('click', async (event) => {
    const button = event.target.closest('[data-act]');
    if (!button) return;
    const record = state.wash.find((item) => item.id === button.dataset.id);
    if (!record) return;

    if (button.dataset.act === 'wphoto') {
      openLightbox(record, Number(button.dataset.index), record.photos || []);
      return;
    }

    if (button.dataset.act === 'wedit') {
      if (!can('edit')) {
        toast('لا تملك صلاحية التعديل');
        return;
      }
      setWashEditing(record);
      $('#washForm')?.closest('.card')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      $('#washPlate')?.focus({ preventScroll: true });
    } else if (button.dataset.act === 'wdelete') {
      if (!can('delete')) {
        toast('لا تملك صلاحية الحذف');
        return;
      }
      if (!confirm(`حذف سجل غسيل ${record.plate} — ${formatDateTime(record.washTime)}؟`)) return;
      await deletePhotos(record.photos);
      await idb.del('wash', record.id);
      if (state.editingWashId === record.id) resetWashForm();
      await refresh();
      toast('تم الحذف');
    }
  });
}

function wireEvents() {
  const form = $('#entryForm');

  document.addEventListener('click', (event) => {
    if (event.target.closest('input[type="file"], .part-add, .part-gallery, .vpart-add, .plate-scan-btn, #washCamera, #inspCamera')) {
      markSessionHandoff();
    }
  }, true);

  form.addEventListener('submit', saveRecord);
  $('#plate').addEventListener('input', renderTypeChips);
  $('#inspPlate').addEventListener('input', renderInspTypeChips);
  $('#inspDate').addEventListener('input', renderInspWashStatus);
  $('#inspDate').addEventListener('change', renderInspWashStatus);
  $('#liters').addEventListener('input', updateTotal);
  $('#visitLiters').addEventListener('input', () => {
    if (visit.step === 3) renderVisitSummary();
  });
  $('#globalPrice').addEventListener('input', onPriceInput);
  $('#btnReset').addEventListener('click', resetForm);
  $('#btnCancelEdit').addEventListener('click', () => {
    resetForm();
    window.scrollTo({ top: 0, behavior: 'smooth' });
  });

  // table actions
  $('#recordsBody').addEventListener('click', async (event) => {
    const button = event.target.closest('[data-act]');
    if (!button) return;
    const record = state.records.find((item) => item.id === button.dataset.id);
    if (!record) return;

    if (button.dataset.act === 'edit') {
      if (!can('edit')) {
        toast('لا تملك صلاحية التعديل');
        return;
      }
      setEditing(record);
      $('#entryForm').closest('.card')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      $('#plate').focus({ preventScroll: true });
    } else if (button.dataset.act === 'delete') {
      if (!can('delete')) {
        toast('لا تملك صلاحية الحذف');
        return;
      }
      const label = `${record.plate} — ${formatDateTime(record.date)}`;
      if (!confirm(`حذف عملية ${label}؟\nسيتم حذف صورها أيضًا.`)) return;
      for (const photo of record.photos || []) await idb.del('photos', photo.id);
      await idb.del('records', record.id);
      if (state.editingId === record.id) resetForm();
      await refresh();
      toast('تم الحذف');
    } else if (button.dataset.act === 'photo') {
      await openLightbox(record, Number(button.dataset.index), inspectionPhotosOf(record));
    }
  });

  // global filters (all screens + reports)
  let filterTimer = null;
  $('#gSearch').addEventListener('input', (event) => {
    clearTimeout(filterTimer);
    filterTimer = setTimeout(() => {
      state.filters.q = event.target.value;
      applyFilters();
    }, 140);
  });
  $('#gType').addEventListener('change', (event) => {
    state.filters.type = event.target.value;
    applyFilters();
  });
  $('#gStatus').addEventListener('change', (event) => {
    state.filters.status = event.target.value;
    applyFilters();
  });
  $('#gItem').addEventListener('change', (event) => {
    state.filters.item = event.target.value;
    state.filters.itemStatus = state.filters.item ? (state.filters.itemStatus || 'issue') : '';
    applyFilters();
  });
  $('#gItemStatus').addEventListener('change', (event) => {
    state.filters.itemStatus = event.target.value;
    applyFilters();
  });
  $('#gFrom').addEventListener('change', (event) => {
    state.filters.from = event.target.value;
    applyFilters();
  });
  $('#gTo').addEventListener('change', (event) => {
    state.filters.to = event.target.value;
    applyFilters();
  });
  $('#gClear').addEventListener('click', clearFilters);
  $$('[data-clear-filter]').forEach((chip) => chip.addEventListener('click', clearFilters));
  $('#filterToggle').addEventListener('click', () => {
    const bar = $('#filterBar');
    bar.classList.toggle('open');
    $('#filterToggle').setAttribute('aria-expanded', String(bar.classList.contains('open')));
  });

  // tabs
  $$('.tab').forEach((tab) => tab.addEventListener('click', () => {
    state.tab = tab.dataset.tab;
    $$('.tab').forEach((item) => {
      item.classList.toggle('active', item === tab);
      item.setAttribute('aria-selected', String(item === tab));
    });
    $('#tabRecords').hidden = state.tab !== 'records';
    $('#tabBuses').hidden = state.tab !== 'buses';
  }));

  // lightbox
  $('#lbClose').addEventListener('click', closeLightbox);
  $('#lightbox').addEventListener('close', () => {
    if (state.lightbox.url) URL.revokeObjectURL(state.lightbox.url);
    state.lightbox.url = null;
  });
  $('#lbPrev').addEventListener('click', async () => {
    const { photos } = state.lightbox;
    state.lightbox.index = (state.lightbox.index - 1 + photos.length) % photos.length;
    await showLightboxPhoto();
  });
  $('#lbNext').addEventListener('click', async () => {
    const { photos } = state.lightbox;
    state.lightbox.index = (state.lightbox.index + 1) % photos.length;
    await showLightboxPhoto();
  });
  document.addEventListener('keydown', (event) => {
    if (!$('#lightbox').open) return;
    if (event.key === 'ArrowLeft') $('#lbNext').click();
    if (event.key === 'ArrowRight') $('#lbPrev').click();
  });

  // settings
  $('#btnSettings').addEventListener('click', () => {
    if (!can('settings')) {
      toast('لا تملك صلاحية الإعدادات');
      return;
    }
    renderSettingsCategories();
    $('#currency').value = state.settings.currency;
    $('#settingsDialog').showModal();
  });

  $('#btnAddCat').addEventListener('click', () => {
    const row = document.createElement('div');
    row.className = 'cat-row';
    row.dataset.id = uid();
    row.innerHTML = `<input class="cat-name" type="text" maxlength="30" placeholder="اسم الوحدة" aria-label="اسم الوحدة" required>
      <label class="cat-bus"><input type="checkbox"> حافلة</label>
      <button class="icon-btn danger" type="button" data-act="del-cat" aria-label="حذف الوحدة" title="حذف">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18"/><path d="M8 6V4h8v2"/><path d="M19 6l-1 14H6L5 6"/><path d="M10 11v5M14 11v5"/></svg>
      </button>`;
    $('#catList').appendChild(row);
    row.querySelector('.cat-name').focus();
  });

  $('#catList').addEventListener('click', (event) => {
    const button = event.target.closest('[data-act="del-cat"]');
    if (!button) return;
    if ($$('#catList .cat-row').length === 1) {
      toast('يجب أن تبقى وحدة واحدة على الأقل');
      return;
    }
    button.closest('.cat-row').remove();
  });

  $('#settingsForm').addEventListener('submit', (event) => {
    if (event.submitter?.value !== 'save') return;
    const rows = $$('#catList .cat-row');
    const categories = rows.map((row) => ({
      id: row.dataset.id || uid(),
      name: $('.cat-name', row).value.trim(),
      bus: $('input[type="checkbox"]', row).checked,
    }));
    if (!categories.length || categories.some((category) => !category.name)) {
      event.preventDefault();
      toast('أدخل اسمًا لكل وحدة');
      return;
    }
    state.settings = {
      categories,
      currency: $('#currency').value.trim() || 'ر.س',
      price: state.settings.price,
      workers: state.settings.workers,
      location: state.settings.location,
    };
    saveSettings();
    applySettings();
    renderAll();
    renderInspectionsAll();
    toast('تم حفظ الإعدادات');
  });

  // navigation
  $$('.mod').forEach((button) => button.addEventListener('click', () => setView(button.dataset.view)));
  $('#btnViewExcel')?.addEventListener('click', exportViewExcel);
  $('#btnViewPdf')?.addEventListener('click', (event) => exportPdf(event.currentTarget));

  // inspection form
  $('#inspectionForm').addEventListener('submit', saveInspection);
  $('#partsGrid').addEventListener('change', async (event) => {
    const part = event.target.closest('.part');
    if (!part) return;
    const key = part.dataset.key;
    if (event.target.matches('.part-file, .part-gallery-file')) {
      const files = Array.from(event.target.files || []);
      event.target.value = '';
      await addInspectionPartPhotos(key, files);
      return;
    }
    if (!event.target.name?.startsWith('part-')) return;
    const value = event.target.value;
    if (!ITEM_STATUS[value]) return;
    partStatusChanged = true;
    setTimeout(() => { partStatusChanged = false; }, 0);
    inspectionDraft.status[key] = value;
    if (value === 'ok') {
      delete inspectionDraft.notes[key];
      delete inspectionDraft.photos[key];
      if (inspectionDraft.openKey === key) inspectionDraft.openKey = null;
    } else {
      inspectionDraft.openKey = key;
    }
    buildPartsGrid();
    if (value !== 'ok') {
      $(`#partsGrid .part[data-key="${key}"] .part-note`)?.focus({ preventScroll: true });
    }
  });
  $('#partsGrid').addEventListener('click', (event) => {
    const part = event.target.closest('.part');
    if (!part) return;
    const key = part.dataset.key;
    if (event.target.closest('.part-add')) {
      part.querySelector('.part-file')?.click();
      return;
    }
    if (event.target.closest('.part-gallery')) {
      part.querySelector('.part-gallery-file')?.click();
      return;
    }
    const remove = event.target.closest('.part-photos .del');
    if (remove) {
      inspectionDraft.photos[key]?.splice(Number(remove.dataset.index), 1);
      buildPartsGrid();
      return;
    }
    const label = event.target.closest('.segmented label');
    if (!label) return;
    if (partStatusChanged) return;
    const value = label.querySelector('input')?.value;
    if (!value || value === 'ok' || inspectionDraft.status[key] !== value) return;
    inspectionDraft.openKey = inspectionDraft.openKey === key ? null : key;
    buildPartsGrid();
  });
  $('#partsGrid').addEventListener('input', (event) => {
    if (!event.target.classList.contains('part-note')) return;
    const part = event.target.closest('.part');
    if (part) inspectionDraft.notes[part.dataset.key] = event.target.value;
  });
  $('#inspReset').addEventListener('click', resetInspectionForm);
  $('#inspCancelEdit').addEventListener('click', () => {
    resetInspectionForm();
    window.scrollTo({ top: 0, behavior: 'smooth' });
  });

  $('#inspectionsBody').addEventListener('click', async (event) => {
    const button = event.target.closest('[data-act]');
    if (!button) return;
    const record = state.inspections.find((item) => item.id === button.dataset.id);
    if (!record) return;

    if (button.dataset.act === 'iedit') {
      if (!can('inspect') && !can('edit')) {
        toast('لا تملك صلاحية التعديل');
        return;
      }
      setInspEditing(record);
      const itemKey = button.dataset.item;
      if (itemKey && inspectionDraft.status[itemKey] !== 'ok') {
        inspectionDraft.openKey = itemKey;
        buildPartsGrid();
      }
      const target = itemKey
        ? $(`#partsGrid .part[data-key="${itemKey}"]`)
        : $('#inspectionForm').closest('.card');
      target?.scrollIntoView({ behavior: 'smooth', block: 'center' });
      $('#inspPlate').focus({ preventScroll: true });
    } else if (button.dataset.act === 'idelete') {
      if (!can('delete')) {
        toast('لا تملك صلاحية الحذف');
        return;
      }
      if (!confirm(`حذف بيان ${record.plate} — ${formatDateTime(record.date)}؟\nسيتم حذف صوره أيضًا.`)) return;
      await deletePhotos(inspectionPhotosOf(record));
      await idb.del('inspections', record.id);
      queueSyncDelete(SUPABASE_INSPECTIONS_TABLE, record.id);
      if (state.editingInspId === record.id) resetInspectionForm();
      await refresh();
      toast('تم الحذف');
    } else if (button.dataset.act === 'iphoto') {
      await openLightbox(record, Number(button.dataset.index));
    }
  });


  // export / backup / print
  $('#btnExport').addEventListener('click', exportExcel);
  $('#btnPdf').addEventListener('click', (event) => exportPdf(event.currentTarget));
  $('#btnBackup').addEventListener('click', exportBackup);
  $('#btnRestore').addEventListener('click', () => $('#fileRestore').click());
  $('#fileRestore').addEventListener('change', async (event) => {
    const file = event.target.files?.[0];
    if (file) await importBackup(file);
    event.target.value = '';
  });
  $('#btnPrint').addEventListener('click', () => {
    closeDrawer();
    setTimeout(() => window.print(), 80);
  });
}

/* ---------------- visit wizard ---------------- */
const MAX_PART_PHOTOS = 3;

const visit = {
  id: '',
  step: 1,
  type: '',
  odometerPhoto: null,
  parts: {},
  missing: [],
  headerSaving: false,
};

function itemPhotosOf(record) {
  const result = [];
  Object.values(record.itemPhotos || {}).forEach((list) => {
    (list || []).forEach((photo) => result.push(photo));
  });
  return result;
}

function inspectionPhotosOf(record) {
  return [...(record.photos || []), ...itemPhotosOf(record)];
}

function inspectionNoteText(record) {
  const parts = INSPECTION_ITEMS
    .filter((item) => record.itemNotes?.[item.key])
    .map((item) => `${item.label}: ${record.itemNotes[item.key]}`);
  return [record.notes, ...parts].filter(Boolean).join(' | ');
}

function resetVisitState(keepType) {
  stopAllLocationTracking();
  const list = state.settings.categories;
  visit.id = uid();
  visit.step = 1;
  visit.type = list.some((category) => category.id === keepType) ? keepType : list[0]?.id || '';
  visit.keepType = keepType || '';
  visit.odometerPhoto = null;
  visit.missing = [];
  visit.headerSaving = false;
  visit.parts = Object.fromEntries(
    INSPECTION_ITEMS.map((item) => [item.key, { status: 'ok', note: '', photos: [] }]),
  );
  $('#visitPlate').value = '';
  $('#visitDriver').value = '';
  $('#visitLocation').value = '';
  setLocationInputValue($('#visitCurrentLocation'), '', '');
  $('#visitLiters').value = '';
  $('#visitOdometer').value = '';
  $('#visitNotes').value = '';
  $('#visitInspNotes').value = '';
  visit.dateManual = false;
  $('#visitDate').value = nowInputValue();
  const hint = $('#visitDateHint');
  if (hint) {
    hint.textContent = 'تلقائي';
    hint.classList.remove('manual');
  }
  const label = $('#visitDateLabel');
  if (label) label.textContent = `اليوم: ${formatDate(new Date())}`;
  renderVisitTypeChips();
  renderVisitParts();
  renderOdoPreview();
  setVisitStep(1, false);
}

function visitWashReference() {
  const value = $('#visitDate')?.value;
  const date = value ? new Date(value) : new Date();
  return Number.isNaN(date.getTime()) ? new Date() : date;
}

function renderVisitTypeChips() {
  const plate = $('#visitPlate')?.value || '';
  visit.type = derivedType(plate);
  paintTypeNote('#visitTypeNote', plate);
  paintWashStatus('#visitWashStatus', plate, visitWashReference());
}

function renderVisitParts() {
  const host = $('#visitParts');
  if (!host) return;
  host.innerHTML = INSPECTION_ITEMS.map((item) => {
    const part = visit.parts[item.key];
    const flagged = part.status !== 'ok';
    const buttons = ['ok', 'note', 'bad'].map((value) => `
      <label><input type="radio" name="vp-${item.key}" value="${value}"${part.status === value ? ' checked' : ''}><span>${ITEM_STATUS[value].label}</span></label>`).join('');
    const thumbs = part.photos.map((photo, index) => `
      <figure><img src="${esc(photo.thumb)}" alt=""><button class="del" type="button" data-index="${index}" aria-label="حذف الصورة">×</button></figure>`).join('');
    const bad = part.status === 'bad';
    return `<div class="vpart${flagged ? ' flagged' : ''}${bad ? ' bad' : ''}" data-vpart="${item.key}">
      <div class="vpart-head">
        <strong>${item.label}</strong>
        <div class="segmented sm status" role="radiogroup" aria-label="${item.label}">${buttons}</div>
      </div>
      <div class="vpart-detail"${flagged ? '' : ' hidden'}>
        <input class="vpart-note" type="text" maxlength="120" placeholder="وصف الضرر…" value="${esc(part.note)}">
        <div class="vpart-photos">${thumbs}</div>
        <div class="vpart-actions">
          <button class="btn ghost sm part-add" type="button">إضافة صورة للضرر</button>
          <span class="muted" style="font-size:11.5px">${part.photos.length} / ${MAX_PART_PHOTOS}</span>
        </div>
        <input class="vpart-file" type="file" accept="image/*" capture="environment" hidden>
      </div>
    </div>`;
  }).join('');
}

function renderOdoPreview() {
  const box = $('#visitOdoPreview');
  const clear = $('#visitOdoClear');
  if (!box || !clear) return;
  if (!visit.odometerPhoto) {
    box.innerHTML = '<span class="shot-empty">لم تُضف صورة بعد</span>';
    clear.hidden = true;
    return;
  }
  box.innerHTML = `<img src="${esc(visit.odometerPhoto.thumb)}" alt="صورة العداد">`;
  clear.hidden = false;
}

async function handleOdoFile(file) {
  if (!file || !file.type.startsWith('image/')) return;
  try {
    visit.odometerPhoto = await processImage(file);
    renderOdoPreview();
  } catch (error) {
    console.error(error);
    toast('تعذر معالجة الصورة');
  }
}

async function addPartPhotos(key, fileList) {
  const part = visit.parts[key];
  const files = Array.from(fileList || []).filter((file) => file.type.startsWith('image/'));
  for (const file of files) {
    if (part.photos.length >= MAX_PART_PHOTOS) {
      toast(`الحد الأقصى ${MAX_PART_PHOTOS} صور للجزء`);
      break;
    }
    try {
      part.photos.push(await processImage(file));
    } catch (error) {
      console.error(error);
      toast('تعذر معالجة الصورة');
    }
  }
  renderVisitParts();
}

function setVisitStep(step, scroll = true) {
  visit.step = step;
  [1, 2, 3].forEach((index) => {
    const panel = $(`#visitStep${index}`);
    if (panel) panel.hidden = index !== step;
  });
  $$('#visitStepper li').forEach((li) => {
    const index = Number(li.dataset.step);
    li.classList.toggle('on', index === step);
    li.classList.toggle('done', index < step);
  });
  if (step === 2) renderVisitBrief();
  if (step === 3) renderVisitSummary();
  if (scroll) {
    const card = $('#viewVisit .visit');
    const header = $('.topbar');
    if (card) {
      const offset = (header?.getBoundingClientRect().height || 0) + 14;
      window.scrollTo({ top: card.getBoundingClientRect().top + window.scrollY - offset, behavior: 'smooth' });
    }
  }
}

function visitTotals() {
  const liters = parseFloat($('#visitLiters').value) || 0;
  const price = globalPrice();
  return {
    liters,
    price,
    total: price === null ? null : Math.round(liters * price * 100) / 100,
  };
}

async function saveVisitHeader() {
  const plate = $('#visitPlate').value.trim();
  const driver = $('#visitDriver').value.trim();
  const currentLocation = $('#visitCurrentLocation').value.trim();
  const { liters, price, total } = visitTotals();
  const existing = state.records.find((record) => record.visitId === visit.id) || null;

  if (plate) await upsertVehicle(plate, visit.type, driver, currentLocation);

  if (!plate || !(liters > 0)) {
    if (existing) {
      await deletePhotos(existing.photos);
      await idb.del('records', existing.id);
      const index = state.records.findIndex((record) => record.id === existing.id);
      if (index >= 0) state.records.splice(index, 1);
      if (visit.odometerPhoto?.id) {
        visit.odometerPhoto = null;
        renderOdoPreview();
      }
    }
    return null;
  }

  const odometerValue = $('#visitOdometer').value;
  const odometer = odometerValue === '' ? null : parseFloat(odometerValue);
  const photos = await persistPhotos(visit.odometerPhoto ? [visit.odometerPhoto] : [], existing?.photos || []);
  visit.odometerPhoto = photos[0] || null;
  const now = new Date().toISOString();
  const locationChanged = Boolean(currentLocation && currentLocation !== (existing?.currentLocation || ''));
  const record = {
    id: existing?.id || uid(),
    visitId: visit.id,
    type: visit.type,
    typeName: categoryOf(visit.type)?.name || '',
    plate,
    driver,
    station: '',
    location: $('#visitLocation').value.trim(),
    date: new Date(visit.dateManual && $('#visitDate').value ? $('#visitDate').value : Date.now()).toISOString(),
    liters,
    price,
    total,
    odometer: Number.isFinite(odometer) ? odometer : null,
    notes: $('#visitNotes').value.trim(),
    currentLocation,
    currentLocationAt: currentLocation ? (locationChanged ? now : existing?.currentLocationAt || now) : '',
    photos,
    user: existing?.user || currentUserName(),
    createdAt: existing?.createdAt || now,
    updatedAt: now,
  };
  if (existing) record.updatedBy = currentUserName();
  await idb.put('records', record);
  const index = state.records.findIndex((item) => item.id === record.id);
  if (index >= 0) state.records[index] = record;
  else state.records.push(record);
  return record;
}

function renderVisitBrief() {
  const host = $('#visitBrief');
  if (!host) return;
  const plate = $('#visitPlate').value.trim();
  const driver = $('#visitDriver').value.trim();
  const { liters } = visitTotals();
  const record = state.records.find((item) => item.visitId === visit.id) || null;
  const dateValue = visit.dateManual && $('#visitDate').value ? new Date($('#visitDate').value) : new Date();
  let status;
  if (!plate) status = ['warn', 'بانتظار رقم الحافلة'];
  else if (record) status = ['ok', 'بيانات الحافلة والديزل محفوظة'];
  else if (liters > 0) status = ['warn', 'لم تُحفظ بيانات الديزل بعد'];
  else status = ['note', 'بيانات الحافلة محفوظة — بدون كمية ديزل'];
  const warning = visit.missing?.length
    ? `<p class="visit-brief-warn">ناقص: ${esc(visit.missing.join('، '))} — يمكنك إكماله لاحقًا قبل الحفظ.</p>`
    : '';
  host.innerHTML = `
    <div class="visit-brief-head">
      <strong>بيانات الجولة</strong>
      <span class="visit-brief-state ${status[0]}">${status[1]}</span>
      <button class="btn ghost sm" type="button" id="visitBriefEdit">تعديل البيانات</button>
    </div>
    <div class="visit-brief-grid">
      <div><span>الحافلة</span><strong>${esc(plate || '—')}</strong></div>
      <div><span>السائق</span><strong>${esc(driver || '—')}</strong></div>
      <div><span>الديزل</span><strong>${liters > 0 ? `${nf.format(liters)} لتر` : 'لم يُسجل'}</strong></div>
      <div><span>الوقت</span><strong dir="ltr">${formatDateTime(record?.date || dateValue.toISOString())}</strong></div>
      <div><span>مكان الفحص</span><strong>${esc($('#visitLocation').value || '—')}</strong></div>
      <div><span>الموقع الحالي</span><strong>${esc($('#visitCurrentLocation').value || '—')}</strong></div>
      <div><span>حالة الغسيل</span><strong>${plate ? washStatusInline(plate, dateValue) : '—'}</strong></div>
    </div>
    ${warning}`;
  host.querySelector('#visitBriefEdit')?.addEventListener('click', () => setVisitStep(1));
}

function renderVisitSummary() {
  const host = $('#visitSummary');
  if (!host) return;
  const { liters, total } = visitTotals();
  const odometerValue = $('#visitOdometer').value;
  const flagged = INSPECTION_ITEMS.filter((item) => visit.parts[item.key].status !== 'ok');
  const rows = flagged.map((item) => {
    const part = visit.parts[item.key];
    const status = ITEM_STATUS[part.status];
    return `<div class="sp-row">
      <span class="st ${status.cls}">${status.label}</span>
      <strong>${item.label}</strong>
      <span class="v-meta">${esc(part.note || '')}</span>
      <span class="v-meta">${part.photos.length ? `${part.photos.length} صورة` : ''}</span>
    </div>`;
  }).join('');

  host.innerHTML = `
    ${$('#visitPlate').value.trim()
      ? '<p class="v-meta">بيانات الخطوة الأولى محفوظة — حفظ الجولة يكمل الفحص فقط.</p>'
      : '<p class="v-meta">رقم الحافلة غير مُدخل — ارجع للخطوة الأولى وأكمله قبل الحفظ.</p>'}
    <div class="summary-grid">
      <div><span>الحافلة</span><strong>${esc($('#visitPlate').value.trim() || '—')}</strong></div>
      <div><span>النوع</span><strong>${esc(categoryOf(visit.type)?.name || '—')}</strong></div>
      <div><span>الديزل</span><strong>${liters > 0 ? `${nf.format(liters)} لتر` : 'لم يُسجّل'}</strong></div>
      <div><span>الإجمالي</span><strong>${total === null ? '—' : `${money.format(total)} ${state.settings.currency}`}</strong></div>
      <div><span>العداد</span><strong>${odometerValue === '' ? '—' : nf.format(parseFloat(odometerValue))}</strong></div>
      <div><span>مكان الفحص</span><strong>${esc($('#visitLocation').value || '—')}</strong></div>
      <div><span>الموقع الحالي</span><strong>${esc($('#visitCurrentLocation').value || '—')}</strong></div>
      <div><span>حالة الغسيل</span><strong>${$('#visitPlate').value.trim() ? washStatusInline($('#visitPlate').value.trim(), visitWashReference()) : '—'}</strong></div>
      <div><span>صورة العداد</span><strong>${visit.odometerPhoto ? 'مرفقة ✓' : 'غير مرفقة'}</strong></div>
    </div>
    <div class="summary-parts">
      <p class="v-meta">وقت الجولة: ${formatDateTime(visit.dateManual && $('#visitDate').value ? new Date($('#visitDate').value).toISOString() : new Date().toISOString())}</p>
      ${$('#visitNotes').value.trim() ? `<p class="v-meta">ملاحظات التعبئة: ${esc($('#visitNotes').value.trim())}</p>` : ''}
      ${flagged.length ? rows : '<p class="muted">كل الأجزاء سليمة ✓</p>'}
      ${$('#visitInspNotes').value.trim() ? `<p class="v-meta">ملاحظة عامة: ${esc($('#visitInspNotes').value.trim())}</p>` : ''}
    </div>`;
}

async function saveVisit() {
  if (!can('add')) {
    toast('لا تملك صلاحية الإضافة');
    return;
  }
  const plate = $('#visitPlate').value.trim();
  if (!plate) {
    setVisitStep(1);
    $('#visitPlate').focus();
    toast('أدخل رقم الحافلة للحفظ');
    return;
  }

  const button = $('#visitSave');
  button.disabled = true;
  button.textContent = 'جارٍ الحفظ…';
  try {
    const diesel = await saveVisitHeader();
    const liters = diesel?.liters ?? (parseFloat($('#visitLiters').value) || 0);
    const odometerValue = $('#visitOdometer').value;
    const odometer = diesel?.odometer ?? (odometerValue === '' ? null : parseFloat(odometerValue));
    const dateISO = diesel?.date || new Date(visit.dateManual && $('#visitDate').value ? $('#visitDate').value : Date.now()).toISOString();
    const currentLocation = diesel?.currentLocation ?? $('#visitCurrentLocation').value.trim();
    const currentLocationAt = diesel?.currentLocationAt || (currentLocation ? new Date().toISOString() : '');
    const type = diesel?.type || visit.type;
    const typeName = diesel?.typeName || categoryOf(type)?.name || '';
    const driver = diesel?.driver || $('#visitDriver').value.trim();
    const location = diesel?.location || $('#visitLocation').value.trim();
    const hasDiesel = Boolean(diesel && diesel.liters > 0);

    const items = {};
    const itemNotes = {};
    const itemPhotos = {};
    for (const item of INSPECTION_ITEMS) {
      const part = visit.parts[item.key];
      items[item.key] = part.status;
      if (part.status === 'ok') continue;
      if (part.note.trim()) itemNotes[item.key] = part.note.trim();
      if (part.photos.length) itemPhotos[item.key] = await persistPhotos(part.photos, []);
    }

    const existingInspection = state.inspections.find((record) => record.visitId === visit.id) || null;
    const inspection = {
      id: existingInspection?.id || uid(),
      visitId: visit.id,
      type,
      typeName,
      plate,
      driver,
      location,
      date: dateISO,
      liters,
      dieselOdometer: odometer,
      items,
      itemNotes,
      itemPhotos,
      notes: $('#visitInspNotes').value.trim(),
      currentLocation,
      currentLocationAt,
      photos: [],
      user: existingInspection?.user || currentUserName(),
      createdAt: existingInspection?.createdAt || new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    if (existingInspection) inspection.updatedBy = currentUserName();
    await idb.put('inspections', inspection);

    const keptType = visit.type;
    await refresh();
    scheduleSync();
    resetVisitState(keptType);
    const banner = $('#visitSaved');
    banner.innerHTML = `<strong>تم حفظ جولة الحافلة ${esc(plate)}</strong><span>${hasDiesel ? 'يمكنك بدء جولة جديدة الآن' : 'حُفظت بدون كمية ديزل — يمكنك بدء جولة جديدة'}</span>`;
    banner.hidden = false;
    toast(hasDiesel ? `تم حفظ جولة الحافلة ${plate}` : `تم حفظ جولة الحافلة ${plate} — بدون كمية ديزل`);
  } catch (error) {
    console.error(error);
    toast('تعذر حفظ الجولة');
  } finally {
    button.disabled = false;
    button.textContent = 'حفظ الجولة';
  }
}

function visitPairs() {
  const byVisit = new Map();
  state.records.forEach((record) => {
    if (record.visitId) byVisit.set(record.visitId, record);
  });
  return state.inspections
    .filter((record) => record.visitId)
    .map((inspection) => ({ inspection, diesel: byVisit.get(inspection.visitId) || null }))
    .sort((a, b) => new Date(b.inspection.date) - new Date(a.inspection.date));
}

function renderTodayVisits() {
  const list = $('#visitTodayList');
  if (!list) return;
  const today = localDateKey(new Date().toISOString());
  const rows = visitPairs().filter(({ inspection }) => localDateKey(inspection.date) === today);
  $('#visitTodayCount').textContent = rows.length ? `${nf.format(rows.length)} جولة` : '';
  if (!rows.length) {
    list.innerHTML = `<p class="visit-empty">${can('add') ? 'لا توجد جولات اليوم بعد — ابدأ بجولة جديدة من الأعلى.' : 'لا توجد جولات مسجّلة اليوم.'}</p>`;
    return;
  }
  list.innerHTML = rows.map(({ inspection, diesel }) => {
    const status = ITEM_STATUS[overallStatus(inspection.items)];
    const photoCount = inspectionPhotosOf(inspection).length + (diesel?.photos?.length || 0);
    return `<div class="visit-row">
      <span class="v-time" dir="ltr">${formatTime(inspection.date)}</span>
      <span class="v-plate">${esc(inspection.plate)}</span>
      ${categoryChip(inspection)}
      <span class="v-meta">${diesel ? `${nf.format(diesel.liters)} لتر` : '—'}</span>
      <span class="st ${status.cls}">${status.label}</span>
      ${washStatusBadge(inspection.plate, inspection.date)}
      <span class="v-meta">${photoCount} صورة</span>
      <span class="v-spacer"></span>
      <button class="btn ghost sm" type="button" data-act="visit-view" data-id="${esc(inspection.id)}">تفاصيل</button>
    </div>`;
  }).join('');
}

function openVisitDetails(id) {
  const inspection = state.inspections.find((record) => record.id === id);
  if (!inspection) return;
  const diesel = state.records.find((record) => record.visitId === inspection.visitId) || null;
  const status = ITEM_STATUS[overallStatus(inspection.items)];
  const partRows = INSPECTION_ITEMS.map((item) => {
    const value = inspection.items?.[item.key] || 'ok';
    const partStatus = ITEM_STATUS[value];
    const photos = inspection.itemPhotos?.[item.key] || [];
    return `<div class="sp-row">
      <span class="st ${partStatus.cls}">${partStatus.label}</span>
      <strong>${item.label}</strong>
      <span class="v-meta">${esc(inspection.itemNotes?.[item.key] || '')}</span>
      <span class="v-meta">${photos.length ? `${photos.length} صورة` : ''}</span>
    </div>`;
  }).join('');
  const photos = [...(diesel?.photos || []), ...inspectionPhotosOf(inspection)];
  const gallery = photos.length ? `<div class="summary-gallery">${photos.map((photo, index) => `
    <button type="button" data-act="visit-photo" data-id="${esc(inspection.id)}" data-index="${index}">
      <img src="${esc(photo.thumb)}" alt="">
    </button>`).join('')}</div>` : '';

  $('#visitDialogBody').innerHTML = `
    <div class="summary-grid">
      <div><span>الحافلة</span><strong>${esc(inspection.plate)}</strong></div>
      <div><span>الوقت</span><strong dir="ltr">${formatDateTime(inspection.date)}</strong></div>
      <div><span>مكان الفحص</span><strong>${esc(inspection.location || '—')}</strong></div>
      <div><span>الموقع الحالي</span><strong>${locationCell(inspection.currentLocation || diesel?.currentLocation, inspection.currentLocationAt || diesel?.currentLocationAt, inspection.plate || diesel?.plate || '')}</strong></div>
      <div><span>الديزل</span><strong>${diesel ? `${nf.format(diesel.liters)} لتر` : '—'}</strong></div>
      <div><span>التكلفة</span><strong>${diesel?.total ? `${money.format(diesel.total)} ${state.settings.currency}` : '—'}</strong></div>
      <div><span>العداد</span><strong>${inspection.dieselOdometer === null || inspection.dieselOdometer === undefined ? '—' : nf.format(inspection.dieselOdometer)}</strong></div>
      <div><span>حالة الغسيل</span><strong>${washStatusInline(inspection.plate, inspection.date)}</strong></div>
      <div><span>الحالة</span><strong><span class="st ${status.cls}">${status.label}</span></strong></div>
    </div>
    <div class="summary-parts">${partRows}</div>
    ${gallery}`;
  $('#visitDialog').showModal();
}

function wireVisit() {
  $('#visitDate').addEventListener('input', () => {
    visit.dateManual = true;
    const hint = $('#visitDateHint');
    if (hint) {
      hint.textContent = 'معدّل يدويًا';
      hint.classList.add('manual');
    }
    renderVisitTypeChips();
  });
  setInterval(() => {
    const input = $('#visitDate');
    if (!input || visit.dateManual || document.hidden || !$('#viewVisit')?.offsetParent) return;
    input.value = nowInputValue();
  }, 30000);
  $('#visitNext1').addEventListener('click', async () => {
    if (visit.headerSaving) return;
    $('#visitSaved').hidden = true;
    visit.type = derivedType($('#visitPlate').value);
    const plate = $('#visitPlate').value.trim();
    visit.missing = [];
    if (!plate) visit.missing.push('رقم الحافلة');
    visit.headerSaving = true;
    try {
      const record = await saveVisitHeader();
      await refresh();
      if (record) toast('تم حفظ بيانات الحافلة والديزل — أكمل الفحص');
      else if (plate) toast('حُفظت بيانات الحافلة — بدون كمية ديزل');
      else toast('أدخل رقم الحافلة لإكمال حفظ الجولة');
    } catch (error) {
      console.error(error);
      toast('تعذر حفظ بيانات الجولة — يمكنك المحاولة عند الحفظ النهائي');
    } finally {
      visit.headerSaving = false;
    }
    setVisitStep(2);
  });
  $('#visitNext2').addEventListener('click', () => setVisitStep(3));
  $('#visitBack2').addEventListener('click', () => setVisitStep(1));
  $('#visitBack3').addEventListener('click', () => setVisitStep(2));
  $('#visitSave').addEventListener('click', saveVisit);

  $('#visitOdoCamera').addEventListener('click', () => $('#visitOdoFile').click());
  $('#visitOdoPick').addEventListener('click', () => $('#visitOdoPickFile').click());
  ['#visitOdoFile', '#visitOdoPickFile'].forEach((selector) => {
    $(selector).addEventListener('change', async (event) => {
      await handleOdoFile(event.target.files[0]);
      event.target.value = '';
    });
  });
  $('#visitOdoClear').addEventListener('click', () => {
    visit.odometerPhoto = null;
    renderOdoPreview();
  });

  $('#visitParts').addEventListener('change', async (event) => {
    const card = event.target.closest('.vpart');
    if (!card) return;
    const key = card.dataset.vpart;
    if (event.target.name === `vp-${key}`) {
      const part = visit.parts[key];
      part.status = event.target.value;
      if (part.status === 'ok') {
        part.note = '';
        part.photos = [];
      }
      renderVisitParts();
    } else if (event.target.classList.contains('vpart-file')) {
      await addPartPhotos(key, event.target.files);
      event.target.value = '';
    }
  });
  $('#visitParts').addEventListener('input', (event) => {
    if (!event.target.classList.contains('vpart-note')) return;
    const card = event.target.closest('.vpart');
    if (card) visit.parts[card.dataset.vpart].note = event.target.value;
  });
  $('#visitParts').addEventListener('click', (event) => {
    const card = event.target.closest('.vpart');
    if (!card) return;
    const key = card.dataset.vpart;
    if (event.target.closest('.vpart-add')) {
      card.querySelector('.vpart-file').click();
      return;
    }
    const remove = event.target.closest('.vpart-photos .del');
    if (remove) {
      visit.parts[key].photos.splice(Number(remove.dataset.index), 1);
      renderVisitParts();
    }
  });

  $('#visitTodayList').addEventListener('click', (event) => {
    const button = event.target.closest('[data-act="visit-view"]');
    if (button) openVisitDetails(button.dataset.id);
  });
  $('#visitDialogClose').addEventListener('click', () => $('#visitDialog').close());
  $('#visitDialogBody').addEventListener('click', (event) => {
    const button = event.target.closest('[data-act="visit-photo"]');
    if (!button) return;
    const inspection = state.inspections.find((record) => record.id === button.dataset.id);
    if (!inspection) return;
    const diesel = state.records.find((record) => record.visitId === inspection.visitId) || null;
    const photos = [...(diesel?.photos || []), ...inspectionPhotosOf(inspection)];
    openLightbox({ plate: inspection.plate, photos }, Number(button.dataset.index), photos);
  });
}

/* ---------------- fleet (vehicles) ---------------- */
const FLEET_PAGE = 120;
const MAX_IMPORT_ROWS = 5000;

const normalizeArabic = (value) => normalizeDigits(value)
  .replace(/[\u064B-\u065F\u0670\u0640]/g, '')
  .replace(/[أإآ]/g, 'ا')
  .replace(/ى/g, 'ي')
  .replace(/ة/g, 'ه')
  .replace(/\s+/g, ' ')
  .trim();

const plateKey = (value) => normalizeArabic(value).replace(/\s+/g, '').toLowerCase();

function resolveVehicleType(raw) {
  const value = normalizeArabic(raw);
  if (!value) return '';
  const categories = state.settings.categories;
  const byId = categories.find((category) => normalizeArabic(category.id) === value);
  if (byId) return byId.id;
  const byName = categories.find((category) => normalizeArabic(category.name) === value);
  if (byName) return byName.id;
  const byPart = categories.find((category) => {
    const name = normalizeArabic(category.name);
    return value.includes(name) || name.includes(value);
  });
  if (byPart) return byPart.id;
  const keywords = [
    [/كوتش|كويتش|فاخر|vip/i, 'كوتش'],
    [/سيتي|مدين|city/i, 'سيتي'],
    [/فيات|fiat/i, 'ورشة مجهزة فيات'],
    [/تويوتا|toyota/i, 'ورشة تويوتا'],
    [/تانك|صهريج|خزان|تعبئه/i, 'سيارة تانك ديزل'],
    [/ونش|اوناش|وناش/i, 'أوناش حافلات'],
  ];
  for (const [pattern, name] of keywords) {
    if (!pattern.test(value)) continue;
    const category = categories.find((item) => normalizeArabic(item.name) === normalizeArabic(name));
    if (category) return category.id;
  }
  return '';
}

function derivedType(plate, explicit, list = state.settings.categories) {
  const allowed = (id) => list.some((category) => category.id === id);
  if (explicit && allowed(explicit)) return explicit;
  const key = plateKey(plate);
  const vehicle = key ? state.vehicles.find((item) => item.plateKey === key) : null;
  if (vehicle?.type && allowed(vehicle.type)) return vehicle.type;
  const guessed = resolveVehicleType(plate);
  if (guessed && allowed(guessed)) return guessed;
  return list[0]?.id || '';
}

function typeNoteHtml(plate, list = state.settings.categories) {
  const type = derivedType(plate, '', list);
  const name = categoryOf(type)?.name || 'غير محدد';
  const key = plateKey(plate);
  const vehicle = key ? state.vehicles.find((item) => item.plateKey === key) : null;
  let source = 'افتراضي';
  if (vehicle && vehicle.type === type) source = 'من قائمة المركبات';
  else if (resolveVehicleType(plate) === type) source = 'من اسم الحافلة';
  return `<b>${esc(name)}</b><span>${source}</span>`;
}

function paintTypeNote(selector, plate, list) {
  const element = $(selector);
  if (!element) return;
  if (!String(plate || '').trim()) {
    element.hidden = true;
    element.textContent = '';
    return;
  }
  element.innerHTML = typeNoteHtml(plate, list);
  element.hidden = false;
}

function parseFleetRows(rows) {
  const clean = rows.filter((row) => row.some((cell) => String(cell ?? '').trim() !== ''));
  if (!clean.length) return [];
  const header = clean[0].map((cell) => normalizeArabic(cell));
  const hasHeader = header.some((cell) => /لوحه|حافله|مركبه|نوع|سائق|قائد/.test(cell));
  const columns = { plate: 0, type: 1, driver: 2, notes: 3 };
  let data = clean;
  if (hasHeader) {
    data = clean.slice(1);
    header.forEach((cell, index) => {
      if (/سائق|قائد/.test(cell)) columns.driver = index;
      else if (/نوع|طراز|فئه/.test(cell)) columns.type = index;
      else if (/ملاحظ|بيان|وصف/.test(cell)) columns.notes = index;
      else if (/لوحه|حافله|مركبه|رقم/.test(cell)) columns.plate = index;
    });
  }
  return data.slice(0, MAX_IMPORT_ROWS).map((row) => ({
    plate: String(row[columns.plate] ?? '').trim(),
    type: String(row[columns.type] ?? '').trim(),
    driver: String(row[columns.driver] ?? '').trim(),
    notes: String(row[columns.notes] ?? '').trim(),
  })).filter((row) => row.plate && !/^(م|رقم)$/.test(normalizeArabic(row.plate)));
}

function mergeUnknownType(notes, type, rawType) {
  if (type || !rawType) return notes || '';
  const tag = `النوع الأصلي: ${rawType}`;
  return notes ? `${notes} | ${tag}` : tag;
}

function showFleetResult(summary, warn = false) {
  const box = $('#fleetResult');
  if (!box) return;
  const parts = [
    `<strong>${warn ? 'لم تكتمل الإضافة' : 'تم تحديث قائمة المركبات'}</strong>`,
    `<span>أُضيفت ${nf.format(summary.added)} · حُدِّثت ${nf.format(summary.updated)} · تُخطّي ${nf.format(summary.skipped)}</span>`,
  ];
  if (summary.errors?.length) {
    parts.push(`<ul>${summary.errors.slice(0, 8).map((line) => `<li>${esc(line)}</li>`).join('')}</ul>`);
  }
  box.innerHTML = parts.join('');
  box.classList.toggle('warn', warn);
  box.hidden = false;
}

function decodeTextFile(buffer) {
  const bytes = new Uint8Array(buffer);
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    return new TextDecoder('utf-8').decode(bytes.subarray(3));
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    try {
      return new TextDecoder('windows-1256').decode(bytes);
    } catch {
      return new TextDecoder('utf-8').decode(bytes);
    }
  }
}

const ZIP_ENTRY = /\.(xlsx|xls|csv)$/i;

function isZipName(name) {
  return /\.zip$/i.test(name || '');
}

async function isZipBuffer(file, buffer) {
  const name = file?.name || '';
  if (isZipName(name)) return true;
  // ملفات xlsx هي أرشيف zip داخليًا، فلا تُعامَل كأرشيف مركّب.
  if (/\.(xlsx|xls|csv|txt|tsv)$/i.test(name)) return false;
  const head = new Uint8Array(buffer, 0, Math.min(4, buffer.byteLength));
  return head.length === 4 && head[0] === 0x50 && head[1] === 0x4b && (head[2] === 3 || head[2] === 5);
}

async function inflateRaw(bytes) {
  if (typeof DecompressionStream === 'undefined') {
    throw new Error('المتصفح لا يدعم فك ضغط zip — حدّث المتصفح أو أرسل الملف بصيغة xlsx');
  }
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

async function readZipEntries(buffer) {
  const view = new DataView(buffer);
  const bytes = new Uint8Array(buffer);
  let eocd = -1;
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 66000); i -= 1) {
    if (view.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('ملف مضغوط غير صالح أو تالف');
  const count = view.getUint16(eocd + 10, true);
  if (count === 0xffff) throw new Error('الملف المضغوط كبير جدًا (zip64) — فك الضغط وأرسل الملف مباشرة');
  let offset = view.getUint32(eocd + 16, true);
  const decoder = new TextDecoder('utf-8');
  const entries = [];
  for (let i = 0; i < count && offset + 46 <= bytes.length; i += 1) {
    if (view.getUint32(offset, true) !== 0x02014b50) break;
    const method = view.getUint16(offset + 10, true);
    const compressedSize = view.getUint32(offset + 20, true);
    const nameLength = view.getUint16(offset + 28, true);
    const extraLength = view.getUint16(offset + 30, true);
    const commentLength = view.getUint16(offset + 32, true);
    const localOffset = view.getUint32(offset + 42, true);
    const name = decoder.decode(bytes.subarray(offset + 46, offset + 46 + nameLength));
    offset += 46 + nameLength + extraLength + commentLength;
    if (name.endsWith('/') || view.getUint32(localOffset, true) !== 0x04034b50) continue;
    const dataStart = localOffset + 30 + view.getUint16(localOffset + 26, true) + view.getUint16(localOffset + 28, true);
    const raw = bytes.subarray(dataStart, dataStart + compressedSize);
    if (method === 0) entries.push({ name, bytes: raw });
    else if (method === 8) entries.push({ name, bytes: await inflateRaw(raw) });
  }
  return entries;
}

function zipEntryPath(name) {
  return name.replace(/\\/g, '/');
}

function zipEntryAllowed(name) {
  const path = zipEntryPath(name);
  return !/(^|\/)(__MACOSX|\.[^/]*$)/.test(path) && !/(^|\/)Thumbs\.db$/i.test(path);
}

async function fleetRowsFromFile(name, buffer) {
  const isText = /\.(csv|txt|tsv)$/i.test(name || '');
  const workbook = isText
    ? XLSX.read(decodeTextFile(buffer), { type: 'string', raw: false })
    : XLSX.read(buffer, { type: 'array' });
  const sheet = workbook.Sheets[workbook.SheetNames[0]];
  if (!sheet) return [];
  return parseFleetRows(XLSX.utils.sheet_to_json(sheet, { header: 1, raw: false, defval: '' }));
}

async function fleetRowsFromUpload(file, buffer) {
  if (!(await isZipBuffer(file, buffer))) return fleetRowsFromFile(file.name, buffer);
  const entries = (await readZipEntries(buffer)).filter((entry) => ZIP_ENTRY.test(entry.name) && zipEntryAllowed(entry.name));
  if (!entries.length) throw new Error('الملف المضغوط لا يحتوي على ملفات مدعومة (xlsx أو xls أو csv)');
  const rows = [];
  for (const entry of entries) rows.push(...await fleetRowsFromFile(entry.name, entry.bytes.slice().buffer));
  return rows;
}

async function importFleetFile(file) {
  if (!can('import')) {
    toast('لا تملك صلاحية استيراد ملف المركبات');
    return;
  }
  const summary = { added: 0, updated: 0, skipped: 0, errors: [] };
  try {
    const parsed = await fleetRowsFromUpload(file, await file.arrayBuffer());
    if (!parsed.length) {
      summary.errors.push('لم يتم العثور على أرقام مركبات — تأكد من وجود عمود «رقم الحافلة».');
      showFleetResult(summary, true);
      return;
    }

    const existing = new Map(state.vehicles.map((vehicle) => [vehicle.plateKey, vehicle]));
    const unknownTypes = new Map();
    const batch = [];
    const now = new Date().toISOString();
    for (const row of parsed) {
      const key = plateKey(row.plate);
      if (!key) {
        summary.skipped += 1;
        continue;
      }
      const type = resolveVehicleType(row.type);
      const current = existing.get(key);
      if (current) {
        const next = {
          ...current,
          type: type || current.type,
          typeName: categoryOf(type || current.type)?.name || current.typeName || '',
          driver: row.driver || current.driver || '',
          notes: mergeUnknownType(row.notes || current.notes || '', type, row.type),
          updatedAt: now,
        };
        batch.push(next);
        existing.set(key, next);
        summary.updated += 1;
      } else {
        const fallback = busCategories()[0]?.id || state.settings.categories[0]?.id || '';
        const record = {
          id: uid(),
          plate: row.plate,
          plateKey: key,
          type: type || fallback,
          typeName: categoryOf(type || fallback)?.name || '',
          driver: row.driver,
          notes: mergeUnknownType(row.notes, type, row.type),
          createdAt: now,
          updatedAt: now,
        };
        batch.push(record);
        existing.set(key, record);
        summary.added += 1;
      }
      if (!type && row.type) unknownTypes.set(row.type, (unknownTypes.get(row.type) || 0) + 1);
    }

    unknownTypes.forEach((total, name) => {
      summary.errors.push(`النوع «${name}» غير معروف في ${nf.format(total)} مركبة — استُخدم النوع الافتراضي`);
    });
    await idb.putMany('vehicles', batch);
    await refresh();
    scheduleSync();
    showFleetResult(summary, false);
    toast(`تم استيراد ${nf.format(summary.added + summary.updated)} مركبة`);
  } catch (error) {
    console.error(error);
    summary.errors.push(error?.message || 'تعذر قراءة الملف');
    showFleetResult(summary, true);
    toast('تعذر استيراد الملف');
  }
}

function downloadFleetTemplate() {
  const data = [
    ['رقم الحافلة', 'النوع', 'السائق', 'ملاحظات'],
    ['1234 أ ب ج', 'كوتش', 'محمد أحمد', ''],
    ['5678 د ه و', 'سيتي', 'سعيد علي', ''],
    ['9012 ح ط ي', 'ورشة مجهزة فيات', '', 'ورشة'],
  ];
  const sheet = XLSX.utils.aoa_to_sheet(data);
  sheet['!cols'] = [{ wch: 20 }, { wch: 20 }, { wch: 18 }, { wch: 24 }];
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, sheet, 'المركبات');
  XLSX.writeFile(workbook, 'قالب-المركبات.xlsx');
}

function exportFleet() {
  if (!can('export')) {
    toast('لا تملك صلاحية التصدير');
    return;
  }
  if (!state.vehicles.length) {
    toast('لا توجد مركبات للتصدير');
    return;
  }
  const stats = visitStatsByPlate();
  const rows = [['م', 'رقم الحافلة', 'النوع', 'السائق', 'آخر جولة', 'عدد الجولات', 'ملاحظات', 'الموقع الحالي']];
  [...state.vehicles]
    .sort(compareVehicles)
    .forEach((vehicle, index) => {
      const stat = stats.get(plateKey(vehicle.plate));
      rows.push([
        index + 1,
        vehicle.plate,
        categoryName(vehicle),
        vehicle.driver || '',
        stat ? formatDate(stat.date) : '',
        stat ? stat.count : 0,
        vehicle.notes || '',
        vehicle.currentLocation || '',
      ]);
    });
  const sheet = XLSX.utils.aoa_to_sheet(rows);
  sheet['!cols'] = [{ wch: 6 }, { wch: 20 }, { wch: 18 }, { wch: 18 }, { wch: 14 }, { wch: 12 }, { wch: 26 }, { wch: 24 }];
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, sheet, 'المركبات');
  XLSX.writeFile(workbook, `المركبات-${localDateKey(new Date())}.xlsx`);
}

function visitStatsByPlate() {
  const stats = new Map();
  state.inspections.forEach((record) => {
    const key = plateKey(record.plate);
    if (!key) return;
    const current = stats.get(key);
    if (!current) {
      stats.set(key, { date: record.date, count: 1 });
      return;
    }
    current.count += 1;
    if (new Date(record.date) > new Date(current.date)) current.date = record.date;
  });
  return stats;
}

async function updateVehicleLocation(plate, location) {
  const key = plateKey(plate);
  const value = String(location || '').trim();
  if (!key || !value) return;
  const existing = state.vehicles.find((vehicle) => plateKey(vehicle.plate) === key);
  if (!existing || existing.currentLocation === value) return;
  const now = new Date().toISOString();
  await idb.put('vehicles', {
    ...existing,
    currentLocation: value,
    currentLocationAt: now,
    updatedAt: now,
  });
  scheduleSync();
}

async function upsertVehicle(plate, type, driver, location = '') {
  const key = plateKey(plate);
  if (!key) return;
  const existing = state.vehicles.find((vehicle) => plateKey(vehicle.plate) === key);
  const now = new Date().toISOString();
  const currentLocation = String(location || '').trim();
  if (existing) {
    const locationChanged = currentLocation && currentLocation !== existing.currentLocation;
    if ((type && type !== existing.type) || (driver && driver !== existing.driver) || locationChanged) {
      await idb.put('vehicles', {
        ...existing,
        type: type || existing.type,
        typeName: categoryOf(type || existing.type)?.name || existing.typeName || '',
        driver: driver || existing.driver || '',
        currentLocation: currentLocation || existing.currentLocation || '',
        currentLocationAt: locationChanged ? now : existing.currentLocationAt || '',
        updatedAt: now,
      });
      scheduleSync();
    }
    return;
  }
  const fallback = busCategories()[0]?.id || state.settings.categories[0]?.id || '';
  await idb.put('vehicles', {
    id: uid(),
    plate: plate.trim(),
    plateKey: key,
    type: type || fallback,
    typeName: categoryOf(type || fallback)?.name || '',
    driver: driver || '',
    notes: '',
    currentLocation,
    currentLocationAt: currentLocation ? now : '',
    createdAt: now,
    updatedAt: now,
  });
  scheduleSync();
}

const FLEET_TYPE_RANK = [
  /كوتش|كويتش|فاخر|vip/,
  /سيتي|مدين|city/,
  /تويوتا|toyota/,
  /فيات|fiat/,
  /ونش|اوناش|وناش|crane/,
  /تانك|شاحن|خزان|صهريج|تعبئه|truck/,
];

function typeRank(type) {
  const name = normalizeArabic(categoryOf(type)?.name || type || '');
  const index = FLEET_TYPE_RANK.findIndex((pattern) => pattern.test(name));
  return index < 0 ? FLEET_TYPE_RANK.length : index;
}

const compareVehicles = (a, b) => (Number(a.order) || 0) - (Number(b.order) || 0)
  || typeRank(a.type) - typeRank(b.type)
  || String(a.plate).localeCompare(String(b.plate), 'ar');

async function resetFleetOrder() {
  const changed = state.vehicles.filter((vehicle) => Number(vehicle.order) > 0);
  if (!changed.length) return;
  await idb.putMany('vehicles', changed.map((vehicle) => ({ ...vehicle, order: 0 })));
  await refresh();
  scheduleSync();
  toast('تم إرجاع الترتيب الأبجدي');
}

function fleetVisitedToday() {
  const today = localDateKey(new Date().toISOString());
  return new Set(
    state.inspections.filter((record) => localDateKey(record.date) === today).map((record) => plateKey(record.plate)),
  );
}

function fleetBaseVehicles() {
  const query = normalizeArabic(state.filters.q);
  return [...state.vehicles].sort(compareVehicles).filter((vehicle) => {
    if (state.filters.type && vehicle.type !== state.filters.type) return false;
    if (!query) return true;
    return normalizeArabic(vehicle.plate).includes(query) || normalizeArabic(vehicle.driver).includes(query) || normalizeArabic(vehicle.currentLocation).includes(query);
  });
}

function filteredVehicles() {
  const rows = fleetBaseVehicles();
  const focus = state.fleetFocus;
  if (focus?.kind === 'type') return rows.filter((vehicle) => (vehicle.type || '') === focus.type);
  if (focus?.kind === 'unvisited') {
    const visitedToday = fleetVisitedToday();
    return rows.filter((vehicle) => !visitedToday.has(plateKey(vehicle.plate)));
  }
  return rows;
}

function renderFleet() {
  const body = $('#fleetBody');
  if (!body) return;
  const rows = filteredVehicles();
  const baseRows = fleetBaseVehicles();
  const visibleIds = new Set(rows.map((vehicle) => vehicle.id));
  for (const id of [...state.fleetSelected]) {
    if (!visibleIds.has(id)) state.fleetSelected.delete(id);
  }
  const stats = visitStatsByPlate();
  const visitedToday = fleetVisitedToday();
  const byType = new Map();
  baseRows.forEach((vehicle) => {
    const type = vehicle.type || '';
    byType.set(type, (byType.get(type) || 0) + 1);
  });
  const focus = state.fleetFocus;
  const activeType = focus?.kind === 'type' ? focus.type : null;

  $('#fleetCount').textContent = state.vehicles.length
    ? `${nf.format(rows.length)} من ${nf.format(state.vehicles.length)} مركبة`
    : '';
  $('#fleetKpis').innerHTML = `
    <button class="fchip${focus ? '' : ' is-active'}" type="button" data-fleet-focus="all" aria-pressed="${focus ? 'false' : 'true'}" title="عرض كل المركبات">
      <span>إجمالي المركبات</span><strong>${nf.format(state.vehicles.length)}</strong>
    </button>
    ${[...byType.entries()].map(([type, count]) => `
      <button class="fchip${activeType === type ? ' is-active' : ''}" type="button" data-fleet-focus="type" data-type="${esc(type)}" aria-pressed="${activeType === type ? 'true' : 'false'}" title="عرض مركبات ${esc(categoryOf(type)?.name || 'غير محدد')}">
        <span>${esc(categoryOf(type)?.name || 'غير محدد')}</span><strong>${nf.format(count)}</strong>
      </button>`).join('')}
    <button class="fchip${focus?.kind === 'unvisited' ? ' is-active' : ''}" type="button" data-fleet-focus="unvisited" aria-pressed="${focus?.kind === 'unvisited' ? 'true' : 'false'}" title="عرض المركبات التي لم تُزر اليوم">
      <span>لم تُزار اليوم</span><strong>${nf.format(baseRows.filter((vehicle) => !visitedToday.has(plateKey(vehicle.plate))).length)}</strong>
    </button>`;

  const visible = rows.slice(0, state.fleetPage);
  body.innerHTML = visible.map((vehicle, index) => {
    const stat = stats.get(plateKey(vehicle.plate));
    const selected = state.fleetSelected.has(vehicle.id);
    return `<tr data-id="${esc(vehicle.id)}"${selected ? ' class="is-selected"' : ''}>
      <td class="num select-col" data-label="تحديد"><input class="fleet-select" type="checkbox" data-id="${esc(vehicle.id)}" aria-label="تحديد ${esc(vehicle.plate)}"${selected ? ' checked' : ''}></td>
      <td class="num idx hide-sm">${nf.format(index + 1)}</td>
      <td class="plate"><span class="idx-badge">${nf.format(index + 1)}</span>${esc(vehicle.plate)}</td>
      <td>${categoryChip(vehicle)}</td>
      <td class="hide-sm">${vehicle.driver ? esc(vehicle.driver) : '—'}</td>
      <td class="hide-sm">${stat ? `<span dir="ltr">${formatDate(stat.date)}</span>` : '—'}</td>
      <td class="num">${stat ? nf.format(stat.count) : '0'}</td>
      <td class="hide-md">${vehicle.notes ? esc(vehicle.notes) : '—'}</td>
      <td data-label="الموقع الحالي">${locationCell(vehicle.currentLocation, vehicle.currentLocationAt, vehicle.plate)}</td>
      <td>
        <div class="row-actions">
          <button class="icon-btn" type="button" data-act="veh-visit" data-id="${esc(vehicle.id)}" title="بدء جولة" aria-label="بدء جولة">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M8 5v14l11-7z"/></svg>
          </button>
          <button class="icon-btn" type="button" data-act="veh-track" data-id="${esc(vehicle.id)}" title="سجل التتبع" aria-label="سجل التتبع">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 6h6l2 3h8"/><path d="M4 6v12h16V9"/><circle cx="9" cy="14" r="2"/><path d="M9 12V9"/></svg>
          </button>
          <button class="icon-btn" type="button" data-act="veh-edit" data-id="${esc(vehicle.id)}" title="تعديل" aria-label="تعديل">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z"/></svg>
          </button>
          <button class="icon-btn danger" type="button" data-act="veh-del" data-id="${esc(vehicle.id)}" title="حذف" aria-label="حذف">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18"/><path d="M8 6V4h8v2"/><path d="M19 6l-1 14H6L5 6"/><path d="M10 11v5M14 11v5"/></svg>
          </button>
        </div>
      </td>
    </tr>`;
  }).join('');

  const reordered = state.vehicles.some((vehicle) => Number(vehicle.order) > 0);
  $('#fleetResetOrder').hidden = !reordered;
  const fleetEmpty = $('#fleetEmpty');
  const emptyParts = [];
  if (can('import')) emptyParts.push('استوردها من «إضافة المركبات» في القائمة');
  if (can('fleet')) emptyParts.push('أضف مركبة');
  fleetEmpty.textContent = emptyParts.length
    ? `لا توجد مركبات مطابقة — ${emptyParts.join(' أو ')}.`
    : 'لا توجد مركبات مطابقة.';
  fleetEmpty.hidden = rows.length > 0;
  $('#fleetTable').hidden = rows.length === 0;
  $('#fleetMore').hidden = rows.length <= state.fleetPage;
  syncFleetSelection();
}

function syncFleetSelection() {
  const rows = filteredVehicles();
  const ids = rows.map((vehicle) => vehicle.id);
  $$('.fleet-select').forEach((box) => {
    const checked = state.fleetSelected.has(box.dataset.id);
    box.checked = checked;
    box.closest('tr')?.classList.toggle('is-selected', checked);
  });
  const all = $('#fleetSelectAll');
  const allSelected = ids.length > 0 && ids.every((id) => state.fleetSelected.has(id));
  if (all) {
    const selected = ids.filter((id) => state.fleetSelected.has(id)).length;
    all.checked = allSelected;
    all.indeterminate = selected > 0 && selected < ids.length;
    all.disabled = ids.length === 0;
  }
  const allButton = $('#fleetSelectAllBtn');
  if (allButton) {
    allButton.textContent = allSelected ? 'إلغاء تحديد الكل' : 'تحديد الكل';
    allButton.hidden = ids.length === 0;
  }
  const count = state.fleetSelected.size;
  const label = $('#fleetSelectedCount');
  if (label) label.textContent = nf.format(count);
  const button = $('#fleetDeleteSelected');
  if (button) {
    button.hidden = count === 0;
    button.disabled = count === 0;
  }
}

async function deleteSelectedVehicles() {
  if (!can('delete')) {
    toast('لا تملك صلاحية الحذف');
    return;
  }
  const ids = [...state.fleetSelected];
  if (!ids.length) return;
  if (!confirm(`حذف ${nf.format(ids.length)} مركبة من القائمة؟`)) return;
  try {
    await idb.delMany('vehicles', ids);
  } catch (error) {
    console.error(error);
    toast('تعذر حذف المركبات — حاول مرة أخرى');
    return;
  }
  ids.forEach((id) => queueSyncDelete(SUPABASE_VEHICLES_TABLE, id));
  state.fleetSelected.clear();
  await refresh();
  scheduleSync();
  toast(`تم حذف ${nf.format(ids.length)} مركبة`);
}

function renderFleetDatalists() {
  const fill = (selector, values) => {
    const element = $(selector);
    if (!element) return;
    element.innerHTML = values.slice(0, 1500).map((value) => `<option value="${esc(value)}"></option>`).join('');
  };
  fill('#plateList', state.vehicles.map((vehicle) => vehicle.plate));
  fill('#driverList', [...new Set(state.vehicles.map((vehicle) => vehicle.driver).filter(Boolean))]);
}

function renderFleetOptions() {
  const options = [...state.settings.categories]
    .sort((a, b) => typeRank(a.id) - typeRank(b.id))
    .map((category) => `<option value="${esc(category.id)}">${esc(category.name)}</option>`).join('');
  const select = $('#vehType');
  if (select) select.innerHTML = options;
}

function openVehicleDialog(vehicle) {
  state.editingVehicleId = vehicle ? vehicle.id : null;
  $('#vehicleDialogTitle').textContent = vehicle ? 'تعديل مركبة' : 'إضافة مركبة';
  $('#vehPlate').value = vehicle?.plate || '';
  $('#vehType').value = vehicle?.type || busCategories()[0]?.id || '';
  $('#vehDriver').value = vehicle?.driver || '';
  $('#vehNotes').value = vehicle?.notes || '';
  setLocationInputValue($('#vehCurrentLocation'), vehicle?.currentLocation, vehicle?.currentLocationAt);
  $('#vehicleDialog').showModal();
  $('#vehPlate').focus();
}

async function saveVehicle(event) {
  event.preventDefault();
  const previous = state.vehicles.find((vehicle) => vehicle.id === state.editingVehicleId);
  if (!can(previous ? 'edit' : 'add')) {
    toast(previous ? 'لا تملك صلاحية التعديل' : 'لا تملك صلاحية الإضافة');
    return;
  }
  const plate = $('#vehPlate').value.trim();
  if (!plate) {
    toast('أدخل رقم الحافلة');
    $('#vehPlate').focus();
    return;
  }
  const key = plateKey(plate);
  const duplicate = state.vehicles.find((vehicle) => vehicle.plateKey === key && vehicle.id !== state.editingVehicleId);
  if (duplicate) {
    toast('هذه الحافلة مسجلة مسبقًا');
    return;
  }
  const type = $('#vehType').value || busCategories()[0]?.id || '';
  const now = new Date().toISOString();
  const currentLocation = $('#vehCurrentLocation').value.trim();
  const locationChanged = currentLocation !== (previous?.currentLocation || '');
  try {
    await idb.put('vehicles', {
      id: previous?.id || uid(),
      plate,
      plateKey: key,
      type,
      typeName: categoryOf(type)?.name || '',
      driver: $('#vehDriver').value.trim(),
      notes: $('#vehNotes').value.trim(),
      currentLocation,
      currentLocationAt: locationChanged && currentLocation ? now : previous?.currentLocationAt || '',
      createdAt: previous?.createdAt || now,
      updatedAt: now,
    });
    $('#vehicleDialog').close();
    await refresh();
    scheduleSync();
    toast(previous ? 'تم حفظ التعديلات' : 'تمت إضافة المركبة');
  } catch (error) {
    console.error(error);
    toast('تعذر حفظ المركبة');
  }
}

function startVisitFor(vehicle) {
  setView('visit');
  resetVisitState(vehicle.type);
  $('#visitPlate').value = vehicle.plate;
  $('#visitDriver').value = vehicle.driver || '';
  $('#visitSaved').hidden = true;
  renderVisitTypeChips();
  window.scrollTo({ top: 0, behavior: 'smooth' });
  $('#visitLiters').focus();
}

function wireFleet() {
  if (!$('#fleetAdd')) return;
  $('#fleetAdd').addEventListener('click', () => openVehicleDialog(null));
  $('#fleetResetOrder').addEventListener('click', resetFleetOrder);
  $('#fleetKpis').addEventListener('click', (event) => {
    const card = event.target.closest('[data-fleet-focus]');
    if (!card) return;
    const kind = card.dataset.fleetFocus;
    if (kind === 'all') state.fleetFocus = null;
    else if (kind === 'unvisited') state.fleetFocus = state.fleetFocus?.kind === 'unvisited' ? null : { kind: 'unvisited' };
    else if (kind === 'type') {
      const type = card.dataset.type || '';
      state.fleetFocus = state.fleetFocus?.kind === 'type' && state.fleetFocus.type === type ? null : { kind: 'type', type };
    }
    state.fleetPage = FLEET_PAGE;
    renderFleet();
    const table = $('#fleetTable');
    if (table && !table.hidden) table.scrollIntoView({ behavior: 'smooth', block: 'start' });
  });
  $('#fleetDeleteSelected').addEventListener('click', deleteSelectedVehicles);
  $('#fleetSelectAllBtn').addEventListener('click', () => {
    if (!can('delete')) {
      toast('لا تملك صلاحية الحذف');
      return;
    }
    const ids = filteredVehicles().map((vehicle) => vehicle.id);
    const allSelected = ids.length > 0 && ids.every((id) => state.fleetSelected.has(id));
    if (allSelected) state.fleetSelected.clear();
    else ids.forEach((id) => state.fleetSelected.add(id));
    syncFleetSelection();
  });
  $('#fleetSelectAll').addEventListener('change', (event) => {
    if (!can('delete')) {
      event.target.checked = false;
      toast('لا تملك صلاحية الحذف');
      return;
    }
    const ids = filteredVehicles().map((vehicle) => vehicle.id);
    if (event.target.checked) ids.forEach((id) => state.fleetSelected.add(id));
    else state.fleetSelected.clear();
    syncFleetSelection();
  });
  $('#fleetBody').addEventListener('change', (event) => {
    const box = event.target.closest('.fleet-select');
    if (!box) return;
    if (!can('delete')) {
      box.checked = false;
      toast('لا تملك صلاحية الحذف');
      return;
    }
    if (box.checked) state.fleetSelected.add(box.dataset.id);
    else state.fleetSelected.delete(box.dataset.id);
    syncFleetSelection();
  });
  $('#fleetMore').addEventListener('click', () => {
    state.fleetPage += 200;
    renderFleet();
  });
  $('#fleetBody').addEventListener('click', async (event) => {
    const button = event.target.closest('[data-act]');
    if (!button) return;
    const vehicle = state.vehicles.find((item) => item.id === button.dataset.id);
    if (!vehicle) return;
    if (button.dataset.act === 'veh-visit') {
      startVisitFor(vehicle);
      return;
    }
    if (button.dataset.act === 'veh-track') {
      openTracking(vehicle.plate);
      return;
    }
    if (button.dataset.act === 'veh-edit') {
      if (!can('edit')) {
        toast('لا تملك صلاحية التعديل');
        return;
      }
      openVehicleDialog(vehicle);
      return;
    }
    if (button.dataset.act === 'veh-del') {
      if (!can('delete')) {
        toast('لا تملك صلاحية الحذف');
        return;
      }
      if (!confirm(`حذف المركبة ${vehicle.plate} من القائمة؟`)) return;
      await idb.del('vehicles', vehicle.id);
      queueSyncDelete(SUPABASE_VEHICLES_TABLE, vehicle.id);
      await refresh();
      scheduleSync();
      toast('تم حذف المركبة');
    }
  });

  const drop = $('#fleetDrop');
  drop.addEventListener('click', () => $('#fleetFile').click());
  drop.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      $('#fleetFile').click();
    }
  });
  ['dragenter', 'dragover'].forEach((type) => drop.addEventListener(type, (event) => {
    event.preventDefault();
    drop.classList.add('dragover');
  }));
  ['dragleave', 'drop'].forEach((type) => drop.addEventListener(type, (event) => {
    event.preventDefault();
    drop.classList.remove('dragover');
  }));
  drop.addEventListener('drop', (event) => {
    const file = event.dataTransfer?.files?.[0];
    if (file) importFleetFile(file);
  });
  $('#fleetPick').addEventListener('click', () => $('#fleetFile').click());
  $('#fleetFile').addEventListener('change', async (event) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (file) await importFleetFile(file);
  });
  $('#fleetTemplate').addEventListener('click', downloadFleetTemplate);
  $('#fleetExport').addEventListener('click', exportFleet);

  $('#vehicleCancel').addEventListener('click', () => $('#vehicleDialog').close());
  $('#vehicleForm').addEventListener('submit', saveVehicle);
}

function renderVisitSuggest() {
  const box = $('#visitSuggest');
  const input = $('#visitPlate');
  if (!box || !input) return;
  const query = normalizeArabic(input.value);
  if (!query) {
    box.hidden = true;
    return;
  }
  const matches = state.vehicles
    .filter((vehicle) => normalizeArabic(vehicle.plate).includes(query) || normalizeArabic(vehicle.driver).includes(query))
    .sort((a, b) => Number(plateExactMatch(b, input.value)) - Number(plateExactMatch(a, input.value)))
    .slice(0, 6);
  if (!matches.length) {
    box.hidden = true;
    return;
  }
  box.innerHTML = matches.map((vehicle) => {
    const exact = plateExactMatch(vehicle, input.value);
    return `
    <button type="button" class="${exact ? 'is-exact' : ''}" data-plate="${esc(vehicle.plate)}">
      <span class="s-plate">${esc(vehicle.plate)}</span>
      <span class="s-meta">${esc(categoryName(vehicle))}</span>
      ${vehicle.driver ? `<span class="s-meta">${esc(vehicle.driver)}</span>` : ''}
      ${exact ? '<span class="s-exact">مطابقة فورية</span>' : ''}
    </button>`;
  }).join('');
  box.hidden = false;
}

function pickVehicle(plate) {
  const vehicle = state.vehicles.find((item) => item.plate === plate);
  $('#visitPlate').value = plate;
  if (vehicle?.driver && !$('#visitDriver').value.trim()) $('#visitDriver').value = vehicle.driver;
  renderVisitTypeChips();
  $('#visitSuggest').hidden = true;
}

function plateExactMatch(vehicle, value) {
  const key = plateKey(value);
  if (!key) return false;
  if (plateKey(vehicle.plate) === key) return true;
  const digits = normalizeDigits(value).replace(/\D/g, '');
  return Boolean(digits) && digits === normalizeDigits(vehicle.plate).replace(/\D/g, '');
}

function plateSuggestMatches(input) {
  const query = normalizeArabic(input?.value);
  if (!query) return [];
  return state.vehicles
    .filter((vehicle) => normalizeArabic(vehicle.plate).includes(query)
      || normalizeArabic(vehicle.driver).includes(query))
    .sort((a, b) => Number(plateExactMatch(b, input.value)) - Number(plateExactMatch(a, input.value)))
    .slice(0, 6);
}

function renderPlateSuggest(inputSelector, boxSelector) {
  const input = $(inputSelector);
  const box = $(boxSelector);
  if (!input || !box) return;
  const matches = plateSuggestMatches(input);
  if (!matches.length) {
    box.hidden = true;
    box.innerHTML = '';
    return;
  }
  box.innerHTML = matches.map((vehicle) => {
    const exact = plateExactMatch(vehicle, input.value);
    return `
    <button type="button" class="${exact ? 'is-exact' : ''}" data-plate="${esc(vehicle.plate)}">
      <span class="s-plate">${esc(vehicle.plate)}</span>
      <span class="s-meta">${esc(categoryName(vehicle))}</span>
      ${vehicle.driver ? `<span class="s-meta">${esc(vehicle.driver)}</span>` : ''}
      ${exact ? '<span class="s-exact">مطابقة فورية</span>' : ''}
    </button>`;
  }).join('');
  box.hidden = false;
}

function wirePlateSuggest(inputSelector, boxSelector) {
  const input = $(inputSelector);
  const box = $(boxSelector);
  if (!input || !box) return;
  const render = () => renderPlateSuggest(inputSelector, boxSelector);
  input.addEventListener('input', render);
  input.addEventListener('change', render);
  input.addEventListener('focus', render);
  input.addEventListener('blur', () => {
    setTimeout(() => {
      if (document.activeElement !== input) box.hidden = true;
    }, 180);
  });
  const pick = (event) => {
    const button = event.target.closest('button[data-plate]');
    if (!button) return;
    event.preventDefault();
    input.value = button.dataset.plate;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
    box.hidden = true;
  };
  box.addEventListener('pointerdown', pick);
  box.addEventListener('click', pick);
}

function wirePlateSuggestions() {
  wirePlateSuggest('#plate', '#dieselSuggest');
  wirePlateSuggest('#inspPlate', '#inspSuggest');
  wirePlateSuggest('#washPlate', '#washSuggest');
  wirePlateSuggest('#vehPlate', '#vehSuggest');
}

function autofillVisitVehicle() {
  const key = plateKey($('#visitPlate').value);
  const vehicle = key ? state.vehicles.find((item) => plateKey(item.plate) === key) : null;
  if (!vehicle) return;
  if (!$('#visitDriver').value.trim() && vehicle.driver) $('#visitDriver').value = vehicle.driver;
  renderVisitTypeChips();
}

function wireVisitVehicles() {
  const input = $('#visitPlate');
  if (!input) return;
  input.addEventListener('input', () => {
    renderVisitSuggest();
    renderVisitTypeChips();
  });
  input.addEventListener('change', () => {
    autofillVisitVehicle();
    renderVisitSuggest();
    renderVisitTypeChips();
  });
  input.addEventListener('blur', () => {
    setTimeout(() => {
      const box = $('#visitSuggest');
      if (box) box.hidden = true;
    }, 120);
  });
  const pickVisit = (event) => {
    const button = event.target.closest('button[data-plate]');
    if (!button) return;
    event.preventDefault();
    pickVehicle(button.dataset.plate);
  };
  $('#visitSuggest').addEventListener('pointerdown', pickVisit);
  $('#visitSuggest').addEventListener('click', pickVisit);
}


/* ---------------- مزامنة Supabase ---------------- */
function loadSyncSession() {
  try {
    const parsed = JSON.parse(localStorage.getItem(SYNC_STORAGE_KEY) || 'null');
    if (parsed && parsed.access_token && parsed.refresh_token) sync.session = parsed;
  } catch {
    sync.session = null;
  }
  if (sync.session?.lastSync) sync.lastSync = sync.session.lastSync;
}

function saveSyncSession() {
  try {
    if (!sync.session) localStorage.removeItem(SYNC_STORAGE_KEY);
    else localStorage.setItem(SYNC_STORAGE_KEY, JSON.stringify({ ...sync.session, lastSync: sync.lastSync }));
  } catch {
    /* التخزين ممتلئ أو محظور */
  }
}

function syncErrorMessage(error) {
  return String(error?.message || error || 'تعذر الاتصال بالسحابة');
}

function syncTime(value) {
  const time = Date.parse(String(value || ''));
  return Number.isFinite(time) ? time : 0;
}

function loadAutoSyncSetting() {
  try {
    const saved = localStorage.getItem(SYNC_AUTO_KEY);
    sync.auto = saved !== '0';
  } catch {
    sync.auto = true;
  }
}

function saveAutoSyncSetting() {
  try {
    localStorage.setItem(SYNC_AUTO_KEY, sync.auto ? '1' : '0');
  } catch {
    /* التخزين ممتلئ أو محظور */
  }
}

function autoSyncEligible() {
  return Boolean(sync.session?.access_token || sync.session?.refresh_token);
}

function autoSyncActive() {
  return sync.auto && autoSyncEligible();
}

function autoSyncDue() {
  if (!sync.lastSync) return true;
  return Date.now() - syncTime(sync.lastSync) >= SYNC_AUTO_INTERVAL;
}

function autoSyncNow() {
  if (!autoSyncActive() || !sync.ready || !navigator.onLine) return;
  if (sync.busy) {
    sync.pending = true;
    return;
  }
  syncNow({ silent: true }).catch(() => {});
}

function stopAutoSyncTimer() {
  if (sync.autoTimer) clearInterval(sync.autoTimer);
  sync.autoTimer = null;
}

function startAutoSyncTimer() {
  stopAutoSyncTimer();
  if (!autoSyncActive() || !sync.ready) return;
  sync.autoTimer = setInterval(() => {
    if (!navigator.onLine || sync.busy || !autoSyncDue()) return;
    autoSyncNow();
  }, SYNC_AUTO_INTERVAL);
}

let swReadyPromise = null;

function serviceWorkerReady() {
  if (!navigator.serviceWorker || !/^https?:$/.test(location.protocol)) return Promise.resolve(null);
  swReadyPromise = swReadyPromise || navigator.serviceWorker.ready.catch(() => null);
  return swReadyPromise;
}

/* مزامنة في الخلفية عبر عامل الخدمة: تُنبّه الصفحة عند عودة الاتصال أو حسب
   الفاصل الذي يسمح به المتصفح، ثم تتولى الصفحة المزامنة الفعلية. */
async function registerBackgroundSync() {
  const registration = await serviceWorkerReady();
  if (!registration || !autoSyncActive()) return;
  try {
    await registration.sync?.register(SYNC_BG_TAG);
  } catch {
    /* Background Sync غير مدعوم أو مرفوض */
  }
  try {
    if (registration.periodicSync) {
      const permissions = navigator.permissions;
      const status = permissions
        ? await permissions.query({ name: 'periodic-background-sync' }).catch(() => null)
        : null;
      if (!status || status.state === 'granted') {
        await registration.periodicSync.register(SYNC_PERIODIC_TAG, { minInterval: SYNC_AUTO_INTERVAL });
      }
    }
  } catch {
    /* Periodic Background Sync يحتاج تثبيت التطبيق وموافقة المتصفح */
  }
}

async function unregisterBackgroundSync() {
  const registration = await serviceWorkerReady();
  if (!registration) return;
  try {
    await registration.sync?.unregister(SYNC_BG_TAG);
  } catch {
    /* غير مسجّل أصلًا */
  }
  try {
    await registration.periodicSync?.unregister(SYNC_PERIODIC_TAG);
  } catch {
    /* غير مسجّل أصلًا */
  }
}

function refreshAutoSync() {
  startAutoSyncTimer();
  syncRenderDialog();
  if (autoSyncActive()) registerBackgroundSync();
  else unregisterBackgroundSync();
}

function syncApiHeaders(token) {
  return {
    apikey: SUPABASE_PUBLISHABLE_KEY,
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
  };
}

async function syncLogin(email, password) {
  const response = await fetch(`${SUPABASE_URL}/auth/v1/token?grant_type=password`, {
    method: 'POST',
    headers: {
      apikey: SUPABASE_PUBLISHABLE_KEY,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ email: email.trim(), password }),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || !data.access_token) {
    throw new Error(data.error_description || data.msg || 'بيانات حساب المزامنة غير صحيحة');
  }
  sync.session = {
    access_token: data.access_token,
    refresh_token: data.refresh_token,
    expires_at: data.expires_at || Math.floor(Date.now() / 1000) + Number(data.expires_in || 3600),
    email: data.user?.email || email.trim(),
  };
  saveSyncSession();
}

async function syncAccessToken() {
  if (!sync.session) throw new Error('لم يتم تفعيل المزامنة');
  if (sync.session.access_token && sync.session.expires_at * 1000 > Date.now() + 60000) {
    return sync.session.access_token;
  }
  if (!sync.session.refresh_token) throw new Error('انتهت جلسة المزامنة — أعد الاتصال');
  const response = await fetch(`${SUPABASE_URL}/auth/v1/token?grant_type=refresh_token`, {
    method: 'POST',
    headers: {
      apikey: SUPABASE_PUBLISHABLE_KEY,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ refresh_token: sync.session.refresh_token }),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || !data.access_token) {
    sync.session = null;
    saveSyncSession();
    stopAutoSyncTimer();
    unregisterBackgroundSync();
    throw new Error('انتهت جلسة المزامنة — أعد الاتصال');
  }
  sync.session = {
    ...sync.session,
    access_token: data.access_token,
    refresh_token: data.refresh_token || sync.session.refresh_token,
    expires_at: data.expires_at || Math.floor(Date.now() / 1000) + Number(data.expires_in || 3600),
  };
  saveSyncSession();
  return sync.session.access_token;
}

async function syncSelect(table) {
  const token = await syncAccessToken();
  const page = 1000;
  const rows = [];
  for (let from = 0; ; from += page) {
    const response = await fetch(`${SUPABASE_URL}/rest/v1/${table}?select=*`, {
      headers: {
        ...syncApiHeaders(token),
        Range: `${from}-${from + page - 1}`,
        'Range-Unit': 'items',
      },
    });
    if (!response.ok) {
      const detail = await response.text().catch(() => '');
      throw new Error(`قراءة ${table} فشلت (${response.status})${detail ? ` — ${detail.slice(0, 120)}` : ''}`);
    }
    const batch = await response.json();
    if (!Array.isArray(batch) || !batch.length) break;
    rows.push(...batch);
    if (batch.length < page) break;
  }
  return rows;
}

async function syncUpsert(table, rows) {
  if (!rows.length) return;
  const token = await syncAccessToken();
  const response = await fetch(`${SUPABASE_URL}/rest/v1/${table}?on_conflict=id`, {
    method: 'POST',
    headers: {
      ...syncApiHeaders(token),
      Prefer: 'resolution=merge-duplicates,return=minimal',
    },
    body: JSON.stringify(rows),
  });
  if (!response.ok) {
    const detail = await response.text().catch(() => '');
    throw new Error(`كتابة ${table} فشلت (${response.status})${detail ? ` — ${detail.slice(0, 120)}` : ''}`);
  }
}

function missingLocationColumns(error) {
  const text = syncErrorMessage(error);
  return /current_location/i.test(text)
    && /PGRST204|column|schema cache|does not exist/i.test(text);
}

function withoutLocationColumns(rows) {
  return rows.map(({ current_location, current_location_at, ...row }) => row);
}

async function syncUpsertLocationSafe(table, rows) {
  try {
    await syncUpsert(table, rows);
  } catch (error) {
    if (!missingLocationColumns(error)) throw error;
    sync.lastWarning = 'أعمدة الموقع غير مفعّلة — نفّذ supabase-location-migration.sql';
    await syncUpsert(table, withoutLocationColumns(rows));
  }
}

async function syncDeleteRemote(table, id) {
  const token = await syncAccessToken();
  const response = await fetch(`${SUPABASE_URL}/rest/v1/${table}?id=eq.${encodeURIComponent(id)}`, {
    method: 'PATCH',
    headers: { ...syncApiHeaders(token), Prefer: 'return=minimal' },
    body: JSON.stringify({ deleted_at: new Date().toISOString() }),
  });
  if (!response.ok) {
    const detail = await response.text().catch(() => '');
    throw new Error(`حذف ${table} فشل (${response.status})${detail ? ` — ${detail.slice(0, 120)}` : ''}`);
  }
}

function syncableUser(user) {
  return Boolean(user) && !isAdminRecord(user) && user.role !== 'admin';
}

function syncUserRow(user) {
  return {
    id: user.id,
    name: user.name,
    role: user.role,
    active: user.active !== false,
    perms: user.perms || {},
    pin_hash: user.pinHash || null,
    pin_salt: user.pinSalt || null,
    ...(user.phone ? { phone: user.phone } : {}),
    updated_at: user.updatedAt || new Date().toISOString(),
  };
}

function syncUserFromRow(row) {
  return normalizeUser({
    id: row.id,
    name: row.name,
    role: row.role,
    active: row.active,
    perms: row.perms,
    pinHash: row.pin_hash,
    pinSalt: row.pin_salt,
    phone: row.phone,
    updatedAt: row.updated_at || '',
  });
}

function normalizePhone(value) {
  let phone = String(value || '').trim().replace(/[\s().-]/g, '');
  if (!phone) return '';
  if (phone.startsWith('00')) phone = `+${phone.slice(2)}`;
  if (phone.startsWith('+')) return `+${phone.slice(1).replace(/\D/g, '')}`;
  return phone.replace(/\D/g, '');
}

function phoneValid(phone) {
  return /^\+[1-9]\d{7,14}$/.test(normalizePhone(phone));
}

function phoneOtpMessage(data, fallback) {
  const text = String(data?.msg || data?.message || data?.error_description || data?.error || '');
  if (/phone.*(disabled|not enabled)|signups?.*disabled|unsupported.*phone/i.test(text)) {
    return 'التحقق بالهاتف غير مفعّل في Supabase — فعّل Phone provider وTwilio أولًا';
  }
  if (/rate|too many|limit/i.test(text)) return 'تم إرسال رموز كثيرة — انتظر قليلًا ثم حاول مجددًا';
  return text || fallback;
}

async function phoneAuthEnabled() {
  try {
    const response = await fetch(`${SUPABASE_URL}/auth/v1/settings`, {
      headers: { apikey: SUPABASE_PUBLISHABLE_KEY },
    });
    if (!response.ok) return true;
    const settings = await response.json();
    return settings?.external?.phone === true;
  } catch {
    return true;
  }
}

async function phoneSendOtp(rawPhone) {
  const phone = normalizePhone(rawPhone);
  if (!phoneValid(phone)) throw new Error('أدخل رقم هاتف دوليًا صحيحًا مثل +966501234567');
  if (!(await phoneAuthEnabled())) {
    throw new Error('التحقق بالهاتف غير مفعّل في Supabase — فعّل Phone provider وTwilio أولًا');
  }
  const response = await fetch(`${SUPABASE_URL}/auth/v1/otp`, {
    method: 'POST',
    headers: { apikey: SUPABASE_PUBLISHABLE_KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify({ phone, channel: 'sms', create_user: true }),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(phoneOtpMessage(data, 'تعذّر إرسال رمز التحقق'));
  return { phone };
}

async function phoneVerifyOtp(phone, token) {
  const response = await fetch(`${SUPABASE_URL}/auth/v1/verify`, {
    method: 'POST',
    headers: { apikey: SUPABASE_PUBLISHABLE_KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify({ phone: normalizePhone(phone), token: String(token || '').trim(), type: 'sms' }),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(phoneOtpMessage(data, 'رمز التحقق غير صحيح أو منتهي'));
  return data;
}

function syncInspectionRow(record) {
  return {
    id: record.id,
    visit_id: record.visitId || null,
    type: record.type || null,
    type_name: record.typeName || categoryName(record),
    plate: record.plate,
    driver: record.driver || null,
    location: record.location || null,
    current_location: record.currentLocation || null,
    current_location_at: record.currentLocationAt || null,
    date: record.date,
    liters: record.liters ?? null,
    diesel_odometer: record.dieselOdometer ?? null,
    form_expiry: record.formExpiry || null,
    inspection_expiry: record.inspectionExpiry || null,
    items: record.items || {},
    item_notes: record.itemNotes || {},
    item_photos: record.itemPhotos || {},
    notes: record.notes || null,
    photos: record.photos || [],
    user_name: record.user || null,
    created_at: record.createdAt || record.updatedAt || new Date().toISOString(),
    updated_at: record.updatedAt || new Date().toISOString(),
    updated_by: record.updatedBy || null,
  };
}

function syncInspectionFromRow(row) {
  return {
    id: row.id,
    visitId: row.visit_id || undefined,
    type: row.type || '',
    typeName: row.type_name || '',
    plate: row.plate,
    driver: row.driver || '',
    location: row.location || '',
    currentLocation: row.current_location || '',
    currentLocationAt: row.current_location_at || '',
    date: row.date,
    liters: row.liters,
    dieselOdometer: row.diesel_odometer,
    formExpiry: row.form_expiry || '',
    inspectionExpiry: row.inspection_expiry || '',
    items: row.items || {},
    itemNotes: row.item_notes || {},
    itemPhotos: row.item_photos || {},
    notes: row.notes || '',
    photos: Array.isArray(row.photos) ? row.photos : [],
    user: row.user_name || '',
    createdAt: row.created_at || '',
    updatedAt: row.updated_at || '',
    updatedBy: row.updated_by || undefined,
  };
}

function syncVehicleRow(vehicle) {
  return {
    id: vehicle.id,
    plate: vehicle.plate,
    plate_key: vehicle.plateKey || plateKey(vehicle.plate),
    type: vehicle.type || null,
    type_name: vehicle.typeName || categoryName(vehicle),
    driver: vehicle.driver || null,
    notes: vehicle.notes || null,
    current_location: vehicle.currentLocation || null,
    current_location_at: vehicle.currentLocationAt || null,
    vehicle_order: Number(vehicle.order) || 0,
    created_at: vehicle.createdAt || vehicle.updatedAt || new Date().toISOString(),
    updated_at: vehicle.updatedAt || new Date().toISOString(),
  };
}

function syncVehicleFromRow(row) {
  return {
    id: row.id,
    plate: row.plate,
    plateKey: row.plate_key || plateKey(row.plate),
    type: row.type || '',
    typeName: row.type_name || '',
    driver: row.driver || '',
    notes: row.notes || '',
    currentLocation: row.current_location || '',
    currentLocationAt: row.current_location_at || '',
    order: Number(row.vehicle_order) || 0,
    createdAt: row.created_at || '',
    updatedAt: row.updated_at || '',
  };
}

function loadSyncDeletes() {
  try {
    const parsed = JSON.parse(localStorage.getItem(SYNC_DELETES_KEY) || '[]');
    return Array.isArray(parsed) ? parsed.filter((item) => item && item.table && item.id) : [];
  } catch {
    return [];
  }
}

function saveSyncDeletes(list) {
  try {
    localStorage.setItem(SYNC_DELETES_KEY, JSON.stringify(list));
  } catch {
    /* تجاهل */
  }
}

function queueSyncDelete(table, id) {
  if (!sync.session || !id) return;
  const list = loadSyncDeletes();
  if (!list.some((item) => item.table === table && item.id === id)) {
    list.push({ table, id });
    saveSyncDeletes(list);
  }
  scheduleSync(0);
}

async function flushSyncDeletes() {
  const list = loadSyncDeletes();
  if (!list.length) return;
  const remaining = [];
  for (const item of list) {
    try {
      await syncDeleteRemote(item.table, item.id);
    } catch {
      remaining.push(item);
    }
  }
  saveSyncDeletes(remaining);
}

async function syncPullUsers() {
  const rows = await syncSelect(SUPABASE_USERS_TABLE);
  sync.pulling = true;
  try {
    let changed = false;
    for (const row of rows) {
      if (!syncableUser(row)) continue;
      if (row.deleted_at) {
        const index = usersState.users.findIndex((user) => user.id === row.id);
        if (index >= 0) {
          usersState.users.splice(index, 1);
          changed = true;
        }
        continue;
      }
      const remote = syncUserFromRow(row);
      const local = usersState.users.find((user) => user.id === remote.id);
      if (!local) {
        usersState.users.push(remote);
        changed = true;
      } else if (!local.updatedAt || syncTime(remote.updatedAt) > syncTime(local.updatedAt)) {
        Object.assign(local, remote);
        changed = true;
      }
    }
    if (changed) {
      if (usersState.currentId && !usersState.users.some((user) => user.id === usersState.currentId && user.active)) {
        usersState.currentId = '';
      }
      saveUsers();
      renderUserList();
      applyPermissions();
      if (lockRequest?.mode === 'login' && !lockRequest.user) renderLockScreen();
    }
  } finally {
    sync.pulling = false;
  }
}

async function syncPullInspections() {
  const rows = await syncSelect(SUPABASE_INSPECTIONS_TABLE);
  let changed = false;
  for (const row of rows) {
    if (!row.id) continue;
    if (row.deleted_at) {
      if (state.inspections.some((record) => record.id === row.id)) {
        await idb.del('inspections', row.id);
        changed = true;
      }
      continue;
    }
    if (!row.plate) continue;
    const remote = syncInspectionFromRow(row);
    const local = state.inspections.find((record) => record.id === remote.id);
    if (!local || !local.updatedAt || syncTime(remote.updatedAt) > syncTime(local.updatedAt)) {
      await idb.put('inspections', remote);
      changed = true;
    }
  }
  if (changed) await refresh();
}

async function syncPushUsers() {
  const rows = usersState.users.filter(syncableUser).map(syncUserRow);
  for (let index = 0; index < rows.length; index += 200) {
    await syncUpsert(SUPABASE_USERS_TABLE, rows.slice(index, index + 200));
  }
}

async function syncPushInspections() {
  const rows = state.inspections.map(syncInspectionRow);
  for (let index = 0; index < rows.length; index += 100) {
    await syncUpsertLocationSafe(SUPABASE_INSPECTIONS_TABLE, rows.slice(index, index + 100));
  }
}

function missingVehiclesTable(error) {
  const text = syncErrorMessage(error);
  return /app_vehicles/.test(text)
    && /404|PGRST205|42P01|does not exist|could not find/i.test(text);
}

async function syncPullVehicles() {
  let rows;
  try {
    rows = await syncSelect(SUPABASE_VEHICLES_TABLE);
  } catch (error) {
    if (missingVehiclesTable(error)) {
      sync.vehiclesReady = false;
      sync.lastWarning = 'جدول المركبات غير مفعّل — نفّذ supabase-vehicles-migration.sql';
      return;
    }
    throw error;
  }
  sync.vehiclesReady = true;
  let changed = false;
  for (const row of rows) {
    if (!row.id) continue;
    if (row.deleted_at) {
      if (state.vehicles.some((vehicle) => vehicle.id === row.id)) {
        await idb.del('vehicles', row.id);
        changed = true;
      }
      continue;
    }
    if (!row.plate) continue;
    const remote = syncVehicleFromRow(row);
    const local = state.vehicles.find((vehicle) => vehicle.id === remote.id);
    if (!local || !local.updatedAt || syncTime(remote.updatedAt) > syncTime(local.updatedAt)) {
      await idb.put('vehicles', remote);
      changed = true;
    }
  }
  if (changed) await refresh();
}

async function syncPushVehicles() {
  if (sync.vehiclesReady === false) return;
  const rows = state.vehicles.map(syncVehicleRow);
  for (let index = 0; index < rows.length; index += 100) {
    await syncUpsertLocationSafe(SUPABASE_VEHICLES_TABLE, rows.slice(index, index + 100));
  }
}

function scheduleSync(delay = 1200) {
  if (!autoSyncActive() || !sync.ready || sync.pulling) return;
  if (sync.busy) {
    sync.pending = true;
    return;
  }
  clearTimeout(sync.timer);
  sync.timer = setTimeout(() => {
    autoSyncNow();
  }, delay);
}

async function syncNow(options = {}) {
  if (!sync.session) throw new Error('المزامنة غير مفعّلة');
  if (!sync.ready) throw new Error('جارٍ تهيئة التطبيق — أعد المحاولة بعد لحظات');
  if (sync.busy) {
    sync.pending = true;
    return;
  }
  sync.busy = true;
  sync.pending = false;
  sync.lastError = '';
  sync.lastWarning = '';
  syncRenderDialog();
  try {
    await syncAccessToken();
    await flushSyncDeletes();
    await syncPullUsers();
    await syncPullInspections();
    await syncPullVehicles();
    await syncPushUsers();
    await syncPushInspections();
    await syncPushVehicles();
    sync.lastSync = new Date().toISOString();
    saveSyncSession();
    if (!options.silent) toast('تمت المزامنة');
  } catch (error) {
    sync.lastError = syncErrorMessage(error);
    throw error;
  } finally {
    sync.busy = false;
    syncRenderDialog();
    if (!sync.session) {
      stopAutoSyncTimer();
      unregisterBackgroundSync();
    }
    if (sync.pending) {
      sync.pending = false;
      if (autoSyncActive()) scheduleSync(0);
    }
  }
}

function syncRenderDialog() {
  const connected = Boolean(sync.session);
  const disconnected = $('#syncDisconnected');
  const active = $('#syncConnected');
  if (disconnected) disconnected.hidden = connected;
  if (active) active.hidden = !connected;
  const error = $('#syncError');
  if (error && !connected) error.hidden = !error.textContent;
  if (!connected) return;
  const autoToggle = $('#syncAuto');
  if (autoToggle) {
    autoToggle.checked = sync.auto;
    autoToggle.disabled = !autoSyncEligible();
  }
  const autoNote = $('#syncAutoNote');
  if (autoNote) {
    autoNote.textContent = !autoSyncEligible()
      ? 'اتصل بحساب المزامنة أولًا لتفعيل المزامنة التلقائية.'
      : sync.auto
        ? 'تتم المزامنة عند فتح التطبيق، بعد كل تغيير، وكل 5 دقائق أثناء فتح التبويب.'
        : 'المزامنة التلقائية متوقفة — يبقى زر «مزامنة الآن» متاحًا.';
  }
  const status = $('#syncStatus');
  if (status) {
    const autoText = sync.auto ? 'المزامنة التلقائية مفعّلة' : 'المزامنة التلقائية متوقفة';
    status.textContent = sync.busy
      ? 'تتم المزامنة…'
      : sync.lastError
        ? `تعذرت المزامنة: ${sync.lastError}`
        : sync.lastWarning
          ? `متصل بحساب ${sync.session.email || 'المزامنة'} — ${sync.lastWarning}`
          : `متصل بحساب ${sync.session.email || 'المزامنة'} — ${autoText}`;
    status.classList.toggle('error', Boolean(sync.lastError));
  }
  const last = $('#syncLast');
  if (last) {
    last.textContent = sync.lastSync
      ? `آخر مزامنة: ${formatDateTime(sync.lastSync)}`
      : 'لم تتم مزامنة بعد';
  }
  const now = $('#syncNow');
  if (now) now.disabled = sync.busy;
  const disconnect = $('#syncDisconnect');
  if (disconnect) disconnect.disabled = sync.busy;
}

function openSyncGateIfNeeded() {
  if (document.body.classList.contains('public-mode')) return;
  if (!sync.gatePending || sync.session || adminHasPin()) return;
  sync.gatePending = false;
  syncOpenDialog({ guest: true });
}

function syncOpenDialog(options = {}) {
  const guest = options.guest === true;
  if (!guest && !isAdminUser()) {
    toast('المزامنة السحابية متاحة لمدير النظام فقط');
    return;
  }
  if (guest && adminHasPin()) return;
  syncShowError('');
  syncRenderDialog();
  const dialog = $('#syncDialog');
  if (dialog && !dialog.open) dialog.showModal();
}

function syncCloseDialog() {
  const dialog = $('#syncDialog');
  if (dialog?.open) dialog.close();
}

function syncShowError(message) {
  const error = $('#syncError');
  if (!error) return;
  error.hidden = !message;
  error.textContent = message || '';
}

function wireSync() {
  $('#btnSync')?.addEventListener('click', () => {
    closeDrawer();
    syncOpenDialog();
  });
  $('#syncForm')?.addEventListener('submit', (event) => event.preventDefault());
  $('#syncClose')?.addEventListener('click', syncCloseDialog);
  $('#syncDialog')?.addEventListener('click', (event) => {
    if (event.target === event.currentTarget) syncCloseDialog();
  });
  $('#syncConnect')?.addEventListener('click', async () => {
    const email = $('#syncEmail')?.value.trim() || '';
    const password = $('#syncPassword')?.value || '';
    if (!email || !password) {
      syncShowError('أدخل بريد وكلمة مرور حساب المزامنة');
      return;
    }
    const button = $('#syncConnect');
    if (button) button.disabled = true;
    syncShowError('');
    try {
      const guestSetup = !adminHasPin();
      await syncLogin(email, password);
      $('#syncPassword').value = '';
      await syncNow({ silent: true });
      refreshAutoSync();
      toast('تم تفعيل المزامنة');
      if (guestSetup) {
        sync.gatePending = false;
        syncCloseDialog();
        renderLockScreen();
      }
    } catch (error) {
      syncShowError(syncErrorMessage(error));
    } finally {
      if (button) button.disabled = false;
      syncRenderDialog();
      if (sync.session && !adminHasPin() && lockRequest?.mode === 'login' && !lockRequest.user) renderLockScreen();
    }
  });
  $('#syncNow')?.addEventListener('click', async () => {
    try {
      await syncNow();
    } catch (error) {
      toast(syncErrorMessage(error));
    }
  });
  $('#syncAuto')?.addEventListener('change', (event) => {
    sync.auto = event.target.checked;
    saveAutoSyncSetting();
    refreshAutoSync();
    if (sync.auto) autoSyncNow();
  });
  $('#syncDisconnect')?.addEventListener('click', () => {
    if (!confirm('قطع اتصال المزامنة على هذا الجهاز؟\nلن تُحذف البيانات المحلية أو السحابية.')) return;
    sync.session = null;
    sync.lastSync = '';
    sync.lastError = '';
    sync.lastWarning = '';
    sync.vehiclesReady = null;
    stopAutoSyncTimer();
    unregisterBackgroundSync();
    saveSyncSession();
    syncShowError('');
    syncRenderDialog();
    if (lockRequest?.mode === 'login' && !lockRequest.user) renderLockScreen();
    toast('تم قطع اتصال المزامنة');
  });
  window.addEventListener('online', () => {
    if (!autoSyncActive()) return;
    registerBackgroundSync();
    autoSyncNow();
  });
  document.addEventListener('visibilitychange', () => {
    if (document.hidden || !autoSyncActive()) return;
    if (autoSyncDue()) autoSyncNow();
  });
  navigator.serviceWorker?.addEventListener('message', (event) => {
    if (event.data?.type === SYNC_SW_MESSAGE) autoSyncNow();
  });
}

/* ---------------- init ---------------- */
async function init() {
  const sharedCode = new URLSearchParams(location.search).get('loc');
  if (sharedCode) {
    const sharedRows = await decodePublicLocations(sharedCode);
    if (sharedRows?.length) renderPublicLocations(sharedRows);
  }
  loadSettings();
  applySettings();
  wireDrawer();
  wireNewUser();
  wireSupport();
  wireFleetImport();
  loadSyncSession();
  loadAutoSyncSetting();
  await setupUsers();
  wireSync();
  buildPartsGrid();
  buildInspectionsHead();
  fillLocationOptions();
  resetVisitState();
  wireVisit();
  wireVisitVehicles();
  wirePlateSuggestions();
  wireFleet();
  wireLocation();
  enhanceLocationInputs();
  wireWash();
  wirePlateScan();
  wirePlateDrops();
  wireExpiryTones();
  startWashClock();
  dieselPhotos = new PhotoPicker({
    dropzone: '#dropzone', input: '#filePhotos', cameraButton: '#btnCamera', cameraInput: '#fileCamera',
    list: '#photoList', count: '#photoCount',
  });
  inspectionPhotos = new PhotoPicker({
    dropzone: '#inspDropzone', input: '#inspPhotos', cameraButton: '#inspCamera', cameraInput: '#inspCameraInput',
    list: '#inspPhotoList', count: '#inspPhotoCount',
  });
  washPhotos = new PhotoPicker({
    dropzone: '#washDropzone', input: '#washPhotos', cameraButton: '#washCamera', cameraInput: '#washCameraInput',
    list: '#washPhotoList', count: '#washPhotoCount',
  });
  wireEvents();
  syncStickyTop();
  watchStickyTopline();
  $('#date').value = nowInputValue();
  $('#inspDate').value = nowInputValue();
  resetWashForm();
  const printedAt = `<span dir="ltr">${formatDateTime(new Date())}</span>`;
  $('#printDate').innerHTML = `تاريخ الطباعة: ${printedAt}`;
  $('#printDateBuses').innerHTML = `تاريخ الطباعة: ${printedAt}`;
  $('#printDateWash').innerHTML = `تاريخ الطباعة: ${printedAt}`;
  const requestedView = new URLSearchParams(location.search).get('view');
  const knownViews = ['visit', 'fleet', 'diesel', 'buses', 'wash'];
  setView(knownViews.includes(requestedView) ? requestedView : (localStorage.getItem('diesel.view') || 'fleet'));
  setupPwa();

  try {
    state.db = await openDB();
    await refresh();
    inferPriceFromRecords();
    sync.ready = true;
    openSyncGateIfNeeded();
    refreshAutoSync();
    if (autoSyncActive()) setTimeout(() => autoSyncNow(), 800);
  } catch (error) {
    console.error(error);
    toast('تعذر فتح التخزين المحلي — قد يكون المتصفح في وضع خاص');
  }
}

/* ---------------- قائمة الإعدادات والتحكم ---------------- */
function openDrawer() {
  const drawer = $('#controlMenu');
  const backdrop = $('#drawerBackdrop');
  if (!drawer) return;
  drawer.classList.add('open');
  drawer.setAttribute('aria-hidden', 'false');
  backdrop?.classList.add('show');
  $('#btnMenu')?.setAttribute('aria-expanded', 'true');
  document.body.classList.add('drawer-open');
  const first = [...drawer.querySelectorAll('.drawer-item')].find((item) => item.offsetParent !== null);
  setTimeout(() => first?.focus(), 140);
}

function closeDrawer() {
  const drawer = $('#controlMenu');
  if (!drawer || !drawer.classList.contains('open')) return;
  drawer.classList.remove('open');
  drawer.setAttribute('aria-hidden', 'true');
  $('#drawerBackdrop')?.classList.remove('show');
  $('#btnMenu')?.setAttribute('aria-expanded', 'false');
  document.body.classList.remove('drawer-open');
}

function wireDrawer() {
  $('#btnMenu')?.addEventListener('click', openDrawer);
  $('#btnDrawerClose')?.addEventListener('click', closeDrawer);
  $('#drawerBackdrop')?.addEventListener('click', closeDrawer);
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') closeDrawer();
  });
  $('#controlMenu')?.addEventListener('click', (event) => {
    if (event.target.closest('.drawer-item')) setTimeout(closeDrawer, 80);
  });
}

function openFleetImportDialog() {
  if (!can('import')) {
    toast('لا تملك صلاحية استيراد المركبات');
    return;
  }
  const dialog = $('#fleetImportDialog');
  if (!dialog) return;
  if (!dialog.open) dialog.showModal();
  setTimeout(() => $('#fleetDrop')?.focus(), 60);
}

function closeFleetImportDialog() {
  const dialog = $('#fleetImportDialog');
  if (dialog?.open) dialog.close();
}

function wireFleetImport() {
  $('#btnFleetImport')?.addEventListener('click', () => {
    closeDrawer();
    setView('fleet');
    openFleetImportDialog();
  });
  $$('.fleet-import-close').forEach((button) => button.addEventListener('click', closeFleetImportDialog));
  $('#fleetImportDialog')?.addEventListener('click', (event) => {
    if (event.target === event.currentTarget) closeFleetImportDialog();
  });
}

function creatableRoles() {
  const user = currentUser();
  return Object.entries(ROLES).filter(([key]) => key !== 'admin' && (isAdminRecord(user) || key !== 'fleet'));
}

function openNewUserDialog() {
  if (!canCreateUsers()) {
    toast('إنشاء الحسابات متاح لمدير النظام ومدير الأسطول فقط');
    return;
  }
  const dialog = $('#newUserDialog');
  const form = $('#newUserForm');
  if (!dialog || !form) return;
  form.reset();
  const select = $('#newUserRole');
  if (select) {
    select.innerHTML = creatableRoles()
      .map(([key, role]) => `<option value="${key}"${key === DEFAULT_ROLE ? ' selected' : ''}>${esc(role.label)}</option>`)
      .join('');
  }
  if (!dialog.open) dialog.showModal();
  setTimeout(() => $('#newUserName')?.focus(), 60);
}

function closeNewUserDialog() {
  const dialog = $('#newUserDialog');
  if (dialog?.open) dialog.close();
}

async function createNewUser(event) {
  event.preventDefault();
  if (!canCreateUsers()) {
    toast('إنشاء الحسابات متاح لمدير النظام ومدير الأسطول فقط');
    return;
  }
  const name = $('#newUserName')?.value.trim() || '';
  const role = $('#newUserRole')?.value || '';
  const phoneInput = $('#newUserPhone')?.value.trim() || '';
  const phone = normalizePhone(phoneInput);
  const pin = $('#newUserPin')?.value.trim() || '';
  if (name.length < 2) {
    toast('اكتب اسمًا من حرفين على الأقل');
    $('#newUserName')?.focus();
    return;
  }
  if (phoneInput && !phoneValid(phone)) {
    toast('رقم الهاتف غير صحيح — اكتبه دوليًا مثل +966501234567 أو اتركه فارغًا');
    $('#newUserPhone')?.focus();
    return;
  }
  if (usersState.users.some((user) => normalizeArabic(user.name) === normalizeArabic(name))) {
    toast('يوجد مستخدم بهذا الاسم');
    $('#newUserName')?.focus();
    return;
  }
  if (!creatableRoles().some(([key]) => key === role)) {
    toast('هذا الدور غير متاح لك');
    return;
  }
  const pinIssue = userPinIssue(pin);
  if (pinIssue) {
    toast(pinIssue);
    $('#newUserPin')?.focus();
    return;
  }
  const user = normalizeUser({ id: uid(), name, role, phone });
  user.perms = rolePerms(role);
  user.pinSalt = randomSalt();
  user.pinHash = await hashPin(pin, user.pinSalt);
  usersState.users.push(user);
  saveUsers();
  applyPermissions();
  closeNewUserDialog();
  toast(`تم إنشاء حساب ${user.name}`);
}

function wireNewUser() {
  $('#newUserCancel')?.addEventListener('click', closeNewUserDialog);
  $('#newUserForm')?.addEventListener('submit', createNewUser);
  $('#newUserDialog')?.addEventListener('click', (event) => {
    if (event.target === event.currentTarget) closeNewUserDialog();
  });
}

function openSupportDialog() {
  const dialog = $('#supportDialog');
  if (!dialog) return;
  if (!dialog.open) dialog.showModal();
  setTimeout(() => $('#supportClose')?.focus(), 60);
}

function closeSupportDialog() {
  const dialog = $('#supportDialog');
  if (dialog?.open) dialog.close();
}

function wireSupport() {
  $('#btnSupport')?.addEventListener('click', () => {
    closeDrawer();
    openSupportDialog();
  });
  $('#supportClose')?.addEventListener('click', closeSupportDialog);
  $('#supportDone')?.addEventListener('click', closeSupportDialog);
  $('#supportDialog')?.addEventListener('click', (event) => {
    if (event.target === event.currentTarget) closeSupportDialog();
  });
}

/* ---------------- المستخدمون والصلاحيات ---------------- */
const USERS_KEY = 'diesel.users.v1';
const LOCK_KEY = 'diesel.locked.v1';
const SESSION_KEY = 'diesel.session.v1';
const ADMIN_SESSION_KEY = 'diesel.admin.v1';
const SESSION_HANDOFF_KEY = 'diesel.session.handoff.v1';
const SESSION_HANDOFF_TTL = 10 * 60 * 1000;

const PERMS = {
  add: { label: 'إضافة', group: 'data', hint: 'تسجيل الجولات وسجلات الديزل' },
  edit: { label: 'تعديل', group: 'data', hint: 'تعديل السجلات والبيانات' },
  delete: { label: 'حذف', group: 'data', hint: 'حذف السجلات والمركبات' },
  fleet: { label: 'المركبات', group: 'data', hint: 'إضافة وتعديل مركبة واحدة' },
  import: { label: 'استيراد المركبات', group: 'data', hint: 'رفع ملف Excel/CSV لإضافة المركبات دفعة واحدة' },
  inspect: { label: 'بيان الحافلات', group: 'data', hint: 'تسجيل بيانات حالة الحافلات وتعديلها' },
  export: { label: 'تصدير', group: 'reports', hint: 'Excel و PDF والنسخ الاحتياطي' },
  print: { label: 'طباعة', group: 'reports', hint: 'طباعة التقارير الورقية' },
  price: { label: 'سعر اللتر', group: 'admin', hint: 'تعديل تكلفة سعر اللتر لكل السجلات' },
  settings: { label: 'الإعدادات', group: 'admin', hint: 'الوحدات والعملة والتثبيت' },
  users: { label: 'المستخدمون', group: 'admin', hint: 'إدارة الحسابات والصلاحيات' },
  restore: { label: 'استعادة', group: 'admin', hint: 'استعادة نسخة احتياطية' },
};

const PERM_GROUPS = [
  { key: 'data', label: 'البيانات' },
  { key: 'reports', label: 'التقارير' },
  { key: 'admin', label: 'الإدارة' },
];

const ROLES = {
  admin: {
    label: 'مدير',
    hint: 'كل الصلاحيات: إضافة وتعديل وحذف وإعدادات ومستخدمون واستعادة وتصدير',
    can: { add: true, edit: true, delete: true, fleet: true, import: true, inspect: true, export: true, print: true, price: true, settings: true, users: true, restore: true },
  },
  fleet: {
    label: 'مدير الأسطول',
    hint: 'إدارة المركبات: إضافة وتعديل وحذف وتصدير — بلا إعدادات أو مستخدمين',
    can: { add: true, edit: true, delete: true, fleet: true, import: true, inspect: true, export: true, print: true, price: true, settings: false, users: false, restore: false },
  },
  supervisor: {
    label: 'مشرف',
    hint: 'إضافة وتعديل وتصدير وطباعة — بلا حذف أو إعدادات',
    can: { add: true, edit: true, delete: false, fleet: true, import: true, inspect: true, export: true, print: true, price: true, settings: false, users: false, restore: false },
  },
  inspector: {
    label: 'فاحص حافلات',
    hint: 'بيان الحافلات فقط: تسجيل بيانات الحالة وطباعتها — بلا جرد ديزل أو جولات أو إعدادات',
    can: { add: false, edit: false, delete: false, fleet: false, import: false, inspect: true, export: false, print: true, price: false, settings: false, users: false, restore: false },
  },
  user: {
    label: 'مستخدم / فاحص',
    hint: 'الدور الافتراضي للحسابات الجديدة: جولات الديزل وبيانات الفحص بلا إعدادات أو مستخدمين أو تصدير',
    can: { add: true, edit: false, delete: false, fleet: false, import: false, inspect: true, export: false, print: true, price: false, settings: false, users: false, restore: false },
  },
  entry: {
    label: 'مدخل بيانات',
    hint: 'إضافة الجولات والسجلات فقط',
    can: { add: true, edit: false, delete: false, fleet: false, import: false, inspect: true, export: false, print: true, price: false, settings: false, users: false, restore: false },
  },
  tech: {
    label: 'فني',
    hint: 'إضافة الجولات وبيانات الفحص وتعديلها — بلا حذف أو إعدادات',
    can: { add: true, edit: true, delete: false, fleet: false, import: false, inspect: true, export: false, print: true, price: false, settings: false, users: false, restore: false },
  },
  viewer: {
    label: 'مشاهدة',
    hint: 'عرض البيانات والطباعة فقط — بلا إضافة أو تعديل أو حذف',
    can: { add: false, edit: false, delete: false, fleet: false, import: false, inspect: false, export: false, print: true, price: false, settings: false, users: false, restore: false },
  },
};

function roleOf(role) {
  return ROLES[role] || ROLES.entry;
}

function rolePerms(role) {
  return { ...roleOf(role).can };
}

function normalizePerms(role, raw) {
  const base = rolePerms(role);
  const out = {};
  Object.keys(PERMS).forEach((key) => {
    out[key] = raw && typeof raw[key] === 'boolean' ? raw[key] : Boolean(base[key]);
  });
  return out;
}

function hasCustomPerms(user) {
  const base = rolePerms(user.role);
  return visiblePermKeys().some((key) => Boolean(user.perms?.[key]) !== Boolean(base[key]));
}

const ADMIN_GROUP = 'admin';

function isAdminUser() {
  return currentUser()?.role === 'admin';
}

function visiblePermKeys() {
  const keys = Object.keys(PERMS);
  return isAdminUser() ? keys : keys.filter((key) => PERMS[key].group !== ADMIN_GROUP);
}

function visiblePermGroups() {
  return isAdminUser() ? PERM_GROUPS : PERM_GROUPS.filter((group) => group.key !== ADMIN_GROUP);
}

function adminPermsOf(user) {
  const out = {};
  Object.keys(PERMS).forEach((key) => {
    if (PERMS[key].group === ADMIN_GROUP) out[key] = Boolean(user.perms?.[key]);
  });
  return out;
}

function permSummary(user) {
  const on = visiblePermKeys().filter((key) => user.perms?.[key]).map((key) => PERMS[key].label);
  return on.length ? on.join(' · ') : 'عرض فقط';
}

function userInitials(name) {
  const clean = String(name || '').trim();
  return clean ? clean.slice(0, 1) : '؟';
}

const usersState = { currentId: '', users: [] };
const sync = {
  session: null,
  busy: false,
  pending: false,
  timer: null,
  autoTimer: null,
  auto: true,
  pulling: false,
  vehiclesReady: null,
  lastError: '',
  lastWarning: '',
  lastSync: '',
  gatePending: false,
  ready: false,
};
let lockRequest = null;
let lockNotice = '';
let lockErrorText = '';
let totpDraft = null;
let totpRecoveryPlain = [];

/* ---------------- أرقام سرية مشفّرة (SHA-256) ---------------- */
const PIN_MAX = 40;

const USER_PIN_LENGTH = 6;
const USER_PIN_RE = /^[\p{L}\p{N}]{6}$/u;

const ADMIN_USER_ID = 'u-owner';
/* البصمة الافتراضية لمدير النظام تبقى مدمجة كخطة بديلة. بعد تغيير الرقم
   يُخزَّن الرقم المخصص مشفّرًا في سجل u-owner المحلي. */
const ADMIN_PIN_SALT = '3e09f4aeb3208d3f13bca118';
const ADMIN_PIN_HASH = 'f007fa5114fea59ccb52bab11b66823c47b3bed54502663ee07668e8ddd4fed3';
const ADMIN_PIN_MIN = 12;
const ADMIN_WEAK_PINS = new Set([
  'admin@2026', '202720', 'password', 'passw0rd', 'qwerty123',
  'password1234', 'qwerty123456', '123456789012', '1234567890', '0123456789',
]);
const DEFAULT_ROLE = 'user';

function adminPinIssue(pin, confirm) {
  const value = String(pin || '').trim();
  if (value.length < ADMIN_PIN_MIN) {
    return { field: 'pin', message: `رقم مدير النظام يجب أن يكون ${ADMIN_PIN_MIN} حرفًا على الأقل` };
  }
  if (value.length > PIN_MAX) {
    return { field: 'pin', message: `رقم مدير النظام ${PIN_MAX} حرفًا كحد أقصى` };
  }
  const hasLetter = /\p{L}/u.test(value);
  const hasDigit = /\p{N}/u.test(value);
  if (!hasDigit) {
    return { field: 'pin', message: 'أضف أرقامًا إلى رقم مدير النظام' };
  }
  if (!hasLetter && value.length < 16) {
    return { field: 'pin', message: 'استخدم 16 رقمًا على الأقل، أو 12 حرفًا مع أرقام' };
  }
  if (ADMIN_WEAK_PINS.has(value.toLowerCase())) {
    return { field: 'pin', message: 'هذا الرقم معروف أو ضعيف — اختر رقمًا آخر' };
  }
  if (/^(.)\1+$/u.test(value)) {
    return { field: 'pin', message: 'لا تستخدم حرفًا واحدًا مكررًا' };
  }
  if (confirm !== undefined && confirm !== value) {
    return { field: 'confirm', message: 'تأكيد الرقم السري لا يطابق الرقم' };
  }
  return null;
}

function userPinIssue(pin) {
  const value = String(pin || '').trim();
  if (!USER_PIN_RE.test(value)) {
    return `الرقم السري يجب أن يكون ${USER_PIN_LENGTH} أحرف أو أرقام فقط`;
  }
  return '';
}

const rotr = (value, shift) => (value >>> shift) | (value << (32 - shift));

function sha256Bytes(bytes) {
  const K = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
  ];
  const H = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19];
  const size = bytes.length;
  const padded = new Uint8Array((((size + 8) >> 6) + 1) << 6);
  padded.set(bytes);
  padded[size] = 0x80;
  const bits = size * 8;
  const view = new DataView(padded.buffer);
  view.setUint32(padded.length - 8, Math.floor(bits / 4294967296));
  view.setUint32(padded.length - 4, bits >>> 0);
  const w = new Uint32Array(64);
  for (let offset = 0; offset < padded.length; offset += 64) {
    for (let i = 0; i < 16; i += 1) w[i] = view.getUint32(offset + i * 4);
    for (let i = 16; i < 64; i += 1) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let a = H[0]; let b = H[1]; let c = H[2]; let d = H[3];
    let e = H[4]; let f = H[5]; let g = H[6]; let h = H[7];
    for (let i = 0; i < 64; i += 1) {
      const s1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const t1 = (h + s1 + ch + K[i] + w[i]) >>> 0;
      const s0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (s0 + maj) >>> 0;
      h = g; g = f; f = e; e = (d + t1) >>> 0;
      d = c; c = b; b = a; a = (t1 + t2) >>> 0;
    }
    H[0] = (H[0] + a) >>> 0; H[1] = (H[1] + b) >>> 0; H[2] = (H[2] + c) >>> 0; H[3] = (H[3] + d) >>> 0;
    H[4] = (H[4] + e) >>> 0; H[5] = (H[5] + f) >>> 0; H[6] = (H[6] + g) >>> 0; H[7] = (H[7] + h) >>> 0;
  }
  const out = new Uint8Array(32);
  const outView = new DataView(out.buffer);
  H.forEach((value, index) => outView.setUint32(index * 4, value));
  return out;
}

const hexOf = (bytes) => [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('');

/* ---------------- TOTP (RFC 6238) — يعمل دون إنترنت ---------------- */
const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const TOTP_PERIOD = 30;
const TOTP_DIGITS = 6;

function rotl(value, shift) {
  return ((value << shift) | (value >>> (32 - shift))) >>> 0;
}

function sha1Bytes(bytes) {
  const H = [0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476, 0xc3d2e1f0];
  const size = bytes.length;
  const padded = new Uint8Array((((size + 8) >> 6) + 1) << 6);
  padded.set(bytes);
  padded[size] = 0x80;
  const bits = size * 8;
  const view = new DataView(padded.buffer);
  view.setUint32(padded.length - 4, bits >>> 0);
  view.setUint32(padded.length - 8, Math.floor(bits / 0x100000000));
  const w = new Uint32Array(80);
  for (let offset = 0; offset < padded.length; offset += 64) {
    for (let i = 0; i < 16; i += 1) w[i] = view.getUint32(offset + i * 4);
    for (let i = 16; i < 80; i += 1) w[i] = rotl(w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16], 1);
    let a = H[0], b = H[1], c = H[2], d = H[3], e = H[4];
    for (let i = 0; i < 80; i += 1) {
      let f, k;
      if (i < 20) { f = (b & c) | (~b & d); k = 0x5a827999; }
      else if (i < 40) { f = b ^ c ^ d; k = 0x6ed9eba1; }
      else if (i < 60) { f = (b & c) | (b & d) | (c & d); k = 0x8f1bbcdc; }
      else { f = b ^ c ^ d; k = 0xca62c1d6; }
      const temp = (rotl(a, 5) + f + e + k + w[i]) >>> 0;
      e = d; d = c; c = rotl(b, 30); b = a; a = temp;
    }
    H[0] = (H[0] + a) >>> 0; H[1] = (H[1] + b) >>> 0; H[2] = (H[2] + c) >>> 0;
    H[3] = (H[3] + d) >>> 0; H[4] = (H[4] + e) >>> 0;
  }
  const out = new Uint8Array(20);
  const outView = new DataView(out.buffer);
  H.forEach((value, index) => outView.setUint32(index * 4, value));
  return out;
}

function hmacSha1Bytes(keyBytes, messageBytes) {
  const key = keyBytes.length > 64 ? sha1Bytes(keyBytes) : keyBytes;
  const block = new Uint8Array(64);
  block.set(key);
  const inner = new Uint8Array(64 + messageBytes.length);
  for (let i = 0; i < 64; i += 1) inner[i] = block[i] ^ 0x36;
  inner.set(messageBytes, 64);
  const innerHash = sha1Bytes(inner);
  const outer = new Uint8Array(64 + innerHash.length);
  for (let i = 0; i < 64; i += 1) outer[i] = block[i] ^ 0x5c;
  outer.set(innerHash, 64);
  return sha1Bytes(outer);
}

async function hmacSha1(keyBytes, messageBytes) {
  if (globalThis.crypto?.subtle) {
    try {
      const key = await crypto.subtle.importKey('raw', keyBytes, { name: 'HMAC', hash: 'SHA-1' }, false, ['sign']);
      return new Uint8Array(await crypto.subtle.sign('HMAC', key, messageBytes));
    } catch {
      /* بيئة غير آمنة (file://) — نستخدم البديل المحلي */
    }
  }
  return hmacSha1Bytes(keyBytes, messageBytes);
}

function base32Encode(bytes) {
  let bits = 0, value = 0, out = '';
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

function base32Decode(text) {
  const clean = String(text || '').toUpperCase().replace(/[^A-Z2-7]/g, '');
  let bits = 0, value = 0;
  const out = [];
  for (const char of clean) {
    value = (value << 5) | BASE32_ALPHABET.indexOf(char);
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return new Uint8Array(out);
}

function randomTotpSecret() {
  const bytes = new Uint8Array(20);
  if (globalThis.crypto?.getRandomValues) crypto.getRandomValues(bytes);
  else for (let i = 0; i < bytes.length; i += 1) bytes[i] = Math.floor(Math.random() * 256);
  return base32Encode(bytes);
}

function totpUri(secret, account = 'مدير النظام') {
  const issuer = 'فحص المركبات';
  const label = encodeURIComponent(`${issuer}:${account}`);
  return `otpauth://totp/${label}?secret=${secret}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=${TOTP_DIGITS}&period=${TOTP_PERIOD}`;
}

async function totpCode(secret, step) {
  const key = base32Decode(secret);
  const counter = new Uint8Array(8);
  let value = step;
  for (let i = 7; i >= 0; i -= 1) {
    counter[i] = value & 0xff;
    value = Math.floor(value / 256);
  }
  const mac = await hmacSha1(key, counter);
  const offset = mac[mac.length - 1] & 0x0f;
  const binary = ((mac[offset] & 0x7f) << 24) | ((mac[offset + 1] & 0xff) << 16)
    | ((mac[offset + 2] & 0xff) << 8) | (mac[offset + 3] & 0xff);
  return String(binary % 10 ** TOTP_DIGITS).padStart(TOTP_DIGITS, '0');
}

async function verifyTotp(secret, code) {
  const value = String(code || '').replace(/\D/g, '');
  if (!secret || value.length !== TOTP_DIGITS) return false;
  const step = Math.floor(Date.now() / 1000 / TOTP_PERIOD);
  for (let offset = -1; offset <= 1; offset += 1) {
    if (await totpCode(secret, step + offset) === value) return true;
  }
  return false;
}

function randomRecoveryCode() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = new Uint8Array(10);
  if (globalThis.crypto?.getRandomValues) crypto.getRandomValues(bytes);
  else for (let i = 0; i < bytes.length; i += 1) bytes[i] = Math.floor(Math.random() * 256);
  const raw = [...bytes].map((byte) => alphabet[byte % alphabet.length]).join('');
  return `${raw.slice(0, 5)}-${raw.slice(5)}`;
}

async function buildRecoveryCodes(count = 8) {
  const codes = [];
  const stored = [];
  for (let i = 0; i < count; i += 1) {
    const code = randomRecoveryCode();
    const salt = randomSalt();
    stored.push({ salt, hash: await hashPin(code.replace(/-/g, ''), salt) });
    codes.push(code);
  }
  return { codes, stored };
}

const normalizeRecoveryCode = (code) => String(code || '').toUpperCase().replace(/[^A-Z0-9]/g, '');

async function verifyRecoveryCode(admin, code) {
  const value = normalizeRecoveryCode(code);
  if (!value || !Array.isArray(admin?.totp?.recovery)) return false;
  for (let i = 0; i < admin.totp.recovery.length; i += 1) {
    const entry = admin.totp.recovery[i];
    if (!entry?.salt || !entry?.hash) continue;
    if (await hashPin(value, entry.salt) === entry.hash) {
      admin.totp.recovery.splice(i, 1);
      saveUsers();
      return true;
    }
  }
  return false;
}

async function sha256Hex(text) {
  const bytes = new TextEncoder().encode(text);
  if (globalThis.crypto?.subtle) {
    try {
      return hexOf(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)));
    } catch {
      /* بيئة غير آمنة (file://) — نستخدم البديل المحلي */
    }
  }
  return hexOf(sha256Bytes(bytes));
}

function randomSalt() {
  const bytes = new Uint8Array(12);
  if (globalThis.crypto?.getRandomValues) crypto.getRandomValues(bytes);
  else for (let i = 0; i < bytes.length; i += 1) bytes[i] = Math.floor(Math.random() * 256);
  return hexOf(bytes);
}

const hashPin = (pin, salt) => sha256Hex(`${salt}:${String(pin).trim()}`);

const sessionValue = (key) => {
  try {
    return sessionStorage.getItem(key) || '';
  } catch {
    return '';
  }
};
const setSessionValue = (key, value) => {
  try {
    sessionStorage.setItem(key, value);
  } catch {
    /* تجاهل */
  }
};
const removeSessionValue = (key) => {
  try {
    sessionStorage.removeItem(key);
  } catch {
    /* تجاهل */
  }
};

function clearSessionHandoff() {
  try {
    localStorage.removeItem(SESSION_HANDOFF_KEY);
  } catch {
    /* تجاهل */
  }
}

function markSessionHandoff() {
  const user = currentUser();
  if (!user?.active) return;
  try {
    localStorage.setItem(SESSION_HANDOFF_KEY, JSON.stringify({
      id: user.id,
      at: Date.now(),
    }));
  } catch {
    /* تجاهل */
  }
}

function restoreSessionHandoff() {
  if (sessionValue(SESSION_KEY) || sessionValue(LOCK_KEY)) return null;
  try {
    const raw = localStorage.getItem(SESSION_HANDOFF_KEY);
    if (!raw) return null;
    localStorage.removeItem(SESSION_HANDOFF_KEY);
    const data = JSON.parse(raw);
    if (!data?.id || Date.now() - Number(data.at || 0) > SESSION_HANDOFF_TTL) return null;
    const user = usersState.users.find((item) => item.id === data.id && item.active);
    if (!user) return null;
    usersState.currentId = user.id;
    setSessionValue(SESSION_KEY, user.id);
    if (isAdminRecord(user)) setSessionValue(ADMIN_SESSION_KEY, '1');
    return user;
  } catch {
    return null;
  }
}

const adminSessionOn = () => sessionValue(ADMIN_SESSION_KEY) === '1';

function isAdminRecord(user) {
  return Boolean(user) && user.id === ADMIN_USER_ID;
}

function adminHasPin() {
  return Boolean(ADMIN_PIN_HASH && ADMIN_PIN_SALT);
}

function adminUserRecord(raw = {}) {
  const customPin = raw.pinCustom === true
    && /^[0-9a-f]{64}$/i.test(String(raw.pinHash || ''))
    && /^[0-9a-f]{16,}$/i.test(String(raw.pinSalt || ''));
  const user = {
    id: ADMIN_USER_ID,
    name: String(raw.name || 'مدير النظام').slice(0, 30),
    role: 'admin',
    phone: normalizePhone(raw.phone),
    pinHash: customPin ? String(raw.pinHash) : ADMIN_PIN_HASH,
    pinSalt: customPin ? String(raw.pinSalt) : ADMIN_PIN_SALT,
    pinCustom: customPin,
    pinUpdatedAt: customPin ? String(raw.pinUpdatedAt || '') : '',
    active: true,
    perms: rolePerms('admin'),
  };
  if (raw.totp && typeof raw.totp.secret === 'string' && /^[A-Z2-7]{16,}$/.test(raw.totp.secret)) {
    user.totp = {
      secret: raw.totp.secret,
      enabledAt: String(raw.totp.enabledAt || ''),
      recovery: Array.isArray(raw.totp.recovery)
        ? raw.totp.recovery.filter((entry) => entry && typeof entry.salt === 'string' && /^[0-9a-f]{16,}$/i.test(entry.hash || ''))
        : [],
    };
  }
  if (raw.bio && typeof raw.bio.id === 'string' && raw.bio.id) {
    user.bio = { id: raw.bio.id, rp: String(raw.bio.rp || ''), at: String(raw.bio.at || '') };
  }
  return user;
}

function defaultUsers() {
  return { currentId: '', users: [adminUserRecord()] };
}

function normalizeUser(raw) {
  if (raw.id === ADMIN_USER_ID) return adminUserRecord(raw);
  const role = raw.role && raw.role !== 'admin' && ROLES[raw.role] ? raw.role : DEFAULT_ROLE;
  const pinHash = typeof raw.pinHash === 'string' ? raw.pinHash : '';
  const legacyPin = !pinHash && typeof raw.pin === 'string' ? raw.pin.trim() : '';
  const user = {
    id: raw.id || uid(),
    name: String(raw.name || 'مستخدم').slice(0, 30),
    role,
    phone: normalizePhone(raw.phone),
    pinHash,
    pinSalt: pinHash ? String(raw.pinSalt || '') : '',
    active: raw.active !== false,
    perms: normalizePerms(role, raw.perms),
    updatedAt: String(raw.updatedAt || ''),
  };
  if (raw.bio && typeof raw.bio.id === 'string' && raw.bio.id) {
    user.bio = { id: raw.bio.id, rp: String(raw.bio.rp || ''), at: String(raw.bio.at || '') };
  }
  if (legacyPin) user.legacyPin = legacyPin;
  return user;
}

async function migratePins() {
  let changed = false;
  for (const user of usersState.users) {
    if (!user.legacyPin) continue;
    user.pinSalt = randomSalt();
    user.pinHash = await hashPin(user.legacyPin, user.pinSalt);
    delete user.legacyPin;
    changed = true;
  }
  if (!usersState.pinMigrated) {
    usersState.pinMigrated = true;
    changed = true;
  }
  if (changed) saveUsers();
}

function loadUsers() {
  let parsed = null;
  try {
    parsed = JSON.parse(localStorage.getItem(USERS_KEY) || 'null');
  } catch {
    parsed = null;
  }
  if (parsed && Array.isArray(parsed.users) && parsed.users.length) {
    usersState.users = parsed.users.map(normalizeUser);
    usersState.currentId = parsed.currentId || '';
    usersState.pinMigrated = Boolean(parsed.pinMigrated);
  } else {
    const fresh = defaultUsers();
    usersState.users = fresh.users.map(normalizeUser);
    usersState.currentId = fresh.currentId;
  }
  if (!usersState.users.some((user) => isAdminRecord(user))) {
    usersState.users.unshift(adminUserRecord());
  }
  if (!usersState.users.some((user) => user.id === usersState.currentId && user.active)) {
    const fallback = usersState.users.find((user) => user.active && !isAdminRecord(user));
    usersState.currentId = fallback ? fallback.id : '';
  }
  if (isAdminRecord(currentUser())) usersState.currentId = '';
  saveUsers();
}

function saveUsers() {
  const now = new Date().toISOString();
  let previous = null;
  try {
    previous = JSON.parse(localStorage.getItem(USERS_KEY) || 'null');
  } catch {
    previous = null;
  }
  if (previous && Array.isArray(previous.users) && !sync.pulling) {
    for (const user of usersState.users) {
      const old = previous.users.find((item) => item.id === user.id);
      if (!old) {
        if (!user.updatedAt) user.updatedAt = now;
        continue;
      }
      const a = { ...user };
      const b = { ...old };
      delete a.updatedAt;
      delete b.updatedAt;
      if (JSON.stringify(a) !== JSON.stringify(b)) user.updatedAt = now;
    }
  }
  try {
    localStorage.setItem(USERS_KEY, JSON.stringify(usersState));
  } catch {
    /* التخزين ممتلئ أو محظور — نتابع دون حفظ */
  }
  if (!sync.pulling) scheduleSync();
}

function currentUser() {
  return usersState.users.find((user) => user.id === usersState.currentId) || null;
}

function currentRole() {
  return roleOf(currentUser()?.role);
}

function can(action) {
  const perms = currentUser()?.perms;
  if (perms && typeof perms[action] === 'boolean') return perms[action];
  return Boolean(currentRole().can[action]);
}

function canCreateUsers() {
  const user = currentUser();
  return Boolean(user) && (isAdminRecord(user) || user.role === 'fleet');
}

function activeUsersWithPerm(perm, exceptId = '') {
  return usersState.users.filter((user) => user.active && user.id !== exceptId && user.perms?.[perm]).length;
}

function currentUserName() {
  return currentUser()?.name || 'مستخدم';
}

function otherActiveAdmins(userId) {
  return usersState.users.filter((user) => user.active && user.role === 'admin' && user.id !== userId).length;
}

function renderUserChip() {
  const name = $('#userName');
  const role = $('#userRole');
  if (name) name.textContent = currentUserName();
  if (role) role.textContent = `${currentRole().label}${hasCustomPerms(currentUser() || {}) ? ' · مخصص' : ''}`;
  const chip = $('#userChip');
  if (chip) chip.dataset.role = currentUser()?.role || 'entry';
  const welcomeName = $('#welcomeName');
  if (welcomeName) welcomeName.textContent = currentUserName();
  const welcomeRole = $('#welcomeRole');
  if (welcomeRole) welcomeRole.textContent = role.textContent;
  const welcomeAvatar = $('#welcomeAvatar');
  if (welcomeAvatar) welcomeAvatar.textContent = userInitials(currentUserName());
}

function applyPermissions() {
  const role = currentRole();
  const inspectAllowed = can('inspect');
  document.body.dataset.canAdd = can('add') ? '1' : '0';
  document.body.dataset.canInspect = inspectAllowed ? '1' : '0';
  $$('[data-when-add]').forEach((el) => { el.hidden = !can('add'); });
  $$('[data-when-view]').forEach((el) => { el.hidden = can('add'); });
  $$('[data-when-inspect]').forEach((el) => { el.hidden = !inspectAllowed; });
  $$('[data-when-view-inspect]').forEach((el) => { el.hidden = inspectAllowed; });
  document.body.dataset.canEdit = can('edit') ? '1' : '0';
  document.body.dataset.canDelete = can('delete') ? '1' : '0';
  document.body.dataset.canSettings = can('settings') ? '1' : '0';
  document.body.dataset.canUsers = can('users') ? '1' : '0';
  document.body.dataset.canCreateUser = canCreateUsers() ? '1' : '0';
  document.body.dataset.canRestore = can('restore') ? '1' : '0';
  document.body.dataset.canExport = can('export') ? '1' : '0';
  document.body.dataset.canPrint = can('print') ? '1' : '0';
  const priceAllowed = can('price');
  document.body.dataset.canPrice = priceAllowed ? '1' : '0';
  const priceInput = $('#globalPrice');
  if (priceInput) {
    priceInput.readOnly = !priceAllowed;
    priceInput.setAttribute('aria-readonly', String(!priceAllowed));
    priceInput.title = priceAllowed
      ? 'سعر واحد يُطبّق على كل جولة وتعبئة — عدّله هنا عند تغيّر السعر'
      : 'سعر اللتر للعرض فقط — لا تملك صلاحية تعديله';
    priceInput.closest('.pricebar')?.classList.toggle('is-locked', !priceAllowed);
  }
  const priceLock = $('#priceLock');
  if (priceLock) priceLock.hidden = priceAllowed;
  document.body.dataset.canFleet = can('fleet') ? '1' : '0';
  const importAllowed = can('import');
  document.body.dataset.canImport = importAllowed ? '1' : '0';
  if (!importAllowed) closeFleetImportDialog();
  const importNote = $('#fleetImportNote');
  if (importNote) {
    importNote.hidden = importAllowed || can('export');
    importNote.textContent = can('fleet')
      ? 'لا تملك صلاحية رفع ملف Excel — أضف المركبات واحدة واحدة من زر «إضافة مركبة» بالأسفل.'
      : 'لا تملك صلاحية رفع ملف Excel أو إضافة مركبات.';
  }
  renderUserChip();
  renderUserPick();
  renderUserList();
  const hint = $('#userHint');
  if (hint) hint.textContent = role.hint;
}

function renderUserPick(locked = false) {
  const host = $('#userPick');
  if (!host) return;
  host.dataset.locked = locked ? '1' : '0';
  host.innerHTML = usersState.users.filter((user) => user.active).map((user) => {
    const blocked = locked && !user.pinHash;
    return `
    <button class="user-option${user.id === usersState.currentId ? ' on' : ''}" type="button" data-user="${esc(user.id)}"${blocked ? ' disabled' : ''}>
      <span class="user-option-main">
        <strong>${esc(user.name)}</strong>
        <small>${roleOf(user.role).label}${hasCustomPerms(user) ? ' · مخصص' : ''}${user.pinHash ? ' · محمي برقم سري' : blocked ? ' · بلا رقم سري' : ''}</small>
      </span>
      ${user.id === usersState.currentId ? '<span class="user-option-check" aria-hidden="true">✓</span>' : ''}
    </button>`;
  }).join('');
}

function renderUserList() {
  const host = $('#userList');
  if (!host) return;
  const adminView = isAdminUser();
  const permKeys = visiblePermKeys();
  const permGroups = visiblePermGroups();
  const openIds = new Set($$('#userList .user-card[data-open="1"]').map((card) => card.dataset.id));
  const listed = adminView ? usersState.users : usersState.users.filter((user) => user.role !== 'admin');
  const roleOptions = Object.entries(ROLES).filter(([key]) => key !== 'admin');
  const activeCount = listed.filter((user) => user.active).length;
  const summary = $('#usersSummary');
  if (summary) summary.textContent = `${listed.length} مستخدم · ${activeCount} نشط`;
  const intro = $('#usersIntro');
  if (intro) {
    intro.textContent = adminView
      ? 'لكل مستخدم دور جاهز، ويمكنك فتح «الصلاحيات» لتخصيصها له على حدة. التعديلات تُحفظ فورًا وتُسجَّل العمليات باسم المستخدم الحالي.'
      : 'يمكنك تعديل صلاحيات البيانات والتقارير فقط. صلاحيات الإدارة وحسابات المديرين لا تظهر هنا ويحددها المدير.';
  }

  if (!listed.length) {
    host.innerHTML = '<p class="empty-state">لا توجد حسابات لعرضها.</p>';
    return;
  }

  host.innerHTML = listed.map((user) => {
    const isCurrent = user.id === usersState.currentId;
    const custom = hasCustomPerms(user);
    const open = openIds.has(user.id);
    const lockedAdmin = isAdminRecord(user);
    const granted = permKeys.filter((key) => user.perms[key]).length;
    const groups = permGroups.map((group) => `
        <fieldset class="perm-group">
          <legend>${group.label}</legend>
          ${permKeys.filter((key) => PERMS[key].group === group.key).map((key) => `
            <label class="perm-item" title="${esc(PERMS[key].hint)}">
              <input type="checkbox" data-perm="${key}"${user.perms[key] ? ' checked' : ''}${lockedAdmin ? ' disabled' : ''}>
              <span>${PERMS[key].label}</span>
            </label>`).join('')}
        </fieldset>`).join('');

    return `
    <div class="user-card${user.active ? '' : ' is-off'}" data-id="${esc(user.id)}" data-open="${open ? '1' : '0'}">
      <div class="user-card-head">
        <span class="user-avatar" aria-hidden="true">${esc(userInitials(user.name))}</span>
        <input class="user-name" type="text" maxlength="30" value="${esc(user.name)}" placeholder="اسم المستخدم" aria-label="اسم المستخدم">
        <span class="user-flags">
          ${isCurrent ? '<span class="user-tag me">أنت</span>' : ''}
          ${custom ? '<span class="user-tag custom">مخصص</span>' : ''}
          ${lockedAdmin ? '<span class="user-tag">محمي</span>' : ''}
          ${user.active ? '' : '<span class="user-tag off">معطّل</span>'}
        </span>
        <label class="user-switch" title="حساب نشط">
          <input class="user-active" type="checkbox"${user.active ? ' checked' : ''}${lockedAdmin || (user.active && activeCount === 1) ? ' disabled' : ''}>
          <span>نشط</span>
        </label>
        <button class="icon-btn danger" type="button" data-act="user-del" title="${lockedAdmin ? 'حساب مدير النظام محمي' : 'حذف المستخدم'}" aria-label="حذف المستخدم ${esc(user.name)}"${lockedAdmin ? ' disabled' : ''}>
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18"/><path d="M8 6V4h8v2"/><path d="M19 6l-1 14H6L5 6"/><path d="M10 11v5M14 11v5"/></svg>
        </button>
      </div>
      ${lockedAdmin ? `
      <div class="admin-pin-row">
        <button class="btn ghost sm" type="button" data-act="admin-pin">تغيير الرقم السري</button>
        <small>${user.pinCustom ? 'رقم مخصص محفوظ محليًا، ويفتحه آخر 3 أرقام من هاتف المدير.' : 'الرقم الافتراضي المدمج — يمكنك تعيين رقم جديد وربطه بالهاتف.'}</small>
      </div>
      <div class="admin-totp-row">
        <button class="btn ghost sm" type="button" data-act="admin-totp">${user.totp?.secret ? 'إدارة المصادقة الثنائية' : 'تفعيل المصادقة الثنائية'}</button>
        <small>${user.totp?.secret
          ? `مفعّلة · ${user.totp.recovery?.length || 0} رموز استرداد متبقية`
          : 'طبقة حماية ثانية برمز من تطبيق المصادقة — تعمل دون إنترنت.'}</small>
      </div>` : ''}
      <div class="user-phone-row">
        <label class="user-phone-field">
          <span>${lockedAdmin ? 'هاتف مدير النظام' : 'هاتف المستخدم (اختياري)'}</span>
          <input class="user-phone" type="tel" maxlength="20" dir="ltr" inputmode="tel" value="${esc(user.phone || '')}" placeholder="+966501234567" aria-label="${lockedAdmin ? 'رقم هاتف مدير النظام' : 'رقم هاتف المستخدم'} لـ${esc(user.name)}">
        </label>
        <small class="user-phone-hint">${lockedAdmin ? 'يُطلب آخر 3 أرقام منه عند فتح حساب المدير.' : 'اختياري — يُستخدم لاستعادة كلمة المرور فقط، ولا يُطلب عند الدخول.'}</small>
      </div>
      <div class="user-card-mid">
        <select class="user-role" aria-label="دور ${esc(user.name)}"${lockedAdmin ? ' disabled' : ''}>
          ${(lockedAdmin ? [['admin', ROLES.admin], ...roleOptions] : roleOptions).map(([key, role]) => `<option value="${key}"${user.role === key ? ' selected' : ''}>${role.label}</option>`).join('')}
        </select>
        <span class="perm-count" title="عدد الصلاحيات الممنوحة من ${permKeys.length}">${granted}/${permKeys.length}</span>
        <button class="btn ghost sm perm-toggle" type="button" data-act="perm-toggle" aria-expanded="${open ? 'true' : 'false'}">
          الصلاحيات
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>
        </button>
      </div>
      <div class="perm-preview" role="list" aria-label="معاينة صلاحيات ${esc(user.name)}: ${esc(permSummary(user))}">
        ${permGroups.map((group) => `
          <span class="perm-preview-set" role="listitem" aria-label="${group.label}">
            <span class="perm-preview-label">${group.label}</span>
            ${permKeys.filter((key) => PERMS[key].group === group.key).map((key) => `
              <span class="perm-chip ${user.perms[key] ? 'on' : 'off'}" aria-label="${PERMS[key].label}: ${user.perms[key] ? 'مسموحة' : 'غير مسموحة'}">${PERMS[key].label}</span>`).join('')}
          </span>`).join('')}
      </div>
      <div class="user-perms"${open ? '' : ' hidden'}>
        <div class="user-pin-row">
          <label class="user-pin-field">
            <span>الرقم السري</span>
            <span class="pin-box">
              <input class="user-pin" type="password" maxlength="${lockedAdmin ? PIN_MAX : USER_PIN_LENGTH}" autocomplete="new-password" value="" placeholder="${lockedAdmin ? '•••• محفوظ' : user.pinHash ? '•••• محفوظ' : '6 أحرف أو أرقام'}" aria-label="${lockedAdmin ? 'الرقم السري الإداري' : 'الرقم السري (6 أحرف أو أرقام)'}"${lockedAdmin ? ' disabled' : ''}>
              <button class="pin-eye" type="button" data-act="pin-eye" aria-label="إظهار الرقم السري المكتوب" aria-pressed="false"${lockedAdmin ? ' disabled' : ''}>
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12z"/><circle cx="12" cy="12" r="2.8"/><path class="eye-slash" d="M4 20 20 4"/></svg>
              </button>
              ${user.pinHash && !lockedAdmin ? `<button class="pin-eye" type="button" data-act="pin-clear" title="إزالة الرقم السري" aria-label="إزالة الرقم السري">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18"/></svg>
              </button>` : ''}
            </span>
          </label>
          <small class="user-pin-hint">${lockedAdmin ? 'استخدم زر «تغيير الرقم السري» بالأعلى' : 'اكتب 6 أحرف أو أرقام فقط ثم اضغط Enter'}</small>
        </div>
        ${groups}
        <div class="user-extra">
          <button class="btn ghost sm" type="button" data-act="perm-reset"${custom && !lockedAdmin ? '' : ' disabled'}>صلاحيات الدور</button>
          <div class="user-bio">
            <span class="user-bio-text">
              <strong>الدخول بالبصمة</strong>
              <small>${user.bio ? (user.bio.rp === bioHost() ? 'مفعّلة على هذا الجهاز' : 'مفعّلة على جهاز آخر — أعد التفعيل هنا') : 'غير مفعّلة'}</small>
            </span>
            ${user.bio ? `<button class="btn ghost sm" type="button" data-act="bio-change">تغيير</button>
            <button class="btn ghost sm" type="button" data-act="bio-toggle">إزالة</button>` : `<button class="btn ghost sm" type="button" data-act="bio-toggle">تفعيل</button>`}
          </div>
        </div>
      </div>
    </div>`;
  }).join('');
}

function ensureAdminUser() {
  const existing = usersState.users.find(isAdminRecord);
  const fresh = adminUserRecord(existing || {});
  if (existing) Object.assign(existing, fresh);
  else usersState.users.unshift(fresh);
  return existing || fresh;
}

function adminPinError(message, field) {
  const error = $('#adminPinError');
  if (error) {
    error.textContent = message;
    error.hidden = false;
  }
  field?.focus();
}

function openAdminPinDialog() {
  if (!isAdminUser()) {
    toast('تغيير رقم مدير النظام متاح لمدير النظام فقط');
    return;
  }
  const admin = ensureAdminUser();
  const dialog = $('#adminPinDialog');
  if (!dialog) return;
  $('#adminCurrentPin').value = '';
  $('#adminNewPin').value = '';
  $('#adminNewPin2').value = '';
  const phone = $('#adminPhone');
  if (phone) phone.value = admin.phone || '';
  const error = $('#adminPinError');
  if (error) {
    error.hidden = true;
    error.textContent = '';
  }
  if (!dialog.open) dialog.showModal();
  setTimeout(() => $('#adminCurrentPin')?.focus(), 80);
}

function closeAdminPinDialog() {
  const dialog = $('#adminPinDialog');
  if (dialog?.open) dialog.close();
}

function totpError(message, field) {
  const error = $('#totpError');
  if (error) {
    error.textContent = message;
    error.hidden = false;
  }
  field?.focus();
}

function groupTotpSecret(secret) {
  return String(secret || '').replace(/(.{4})/g, '$1 ').trim();
}

function renderTotpQr(secret) {
  const image = $('#totpQr');
  if (!image) return;
  if (typeof qrcode !== 'function') {
    image.hidden = true;
    return;
  }
  const qr = qrcode(0, 'M');
  qr.addData(totpUri(secret));
  qr.make();
  image.src = qr.createDataURL(6, 2);
  image.hidden = false;
}

function showRecoveryCodes(codes) {
  totpRecoveryPlain = [...codes];
  const host = $('#totpRecoveryCodes');
  if (host) host.innerHTML = codes.map((code) => `<code>${esc(code)}</code>`).join('');
  const box = $('#totpRecoveryBox');
  if (box) box.hidden = false;
}

function renderTotpDialog() {
  const admin = ensureAdminUser();
  const enabled = Boolean(admin.totp?.secret);
  const setup = $('#totpSetup');
  const active = $('#totpEnabled');
  if (setup) setup.hidden = enabled;
  if (active) active.hidden = !enabled;
  const error = $('#totpError');
  if (error) {
    error.hidden = true;
    error.textContent = '';
  }
  if (!enabled) {
    if (!totpDraft) totpDraft = randomTotpSecret();
    const secret = $('#totpSecret');
    if (secret) secret.textContent = groupTotpSecret(totpDraft);
    renderTotpQr(totpDraft);
    const code = $('#totpCode');
    if (code) code.value = '';
    const box = $('#totpRecoveryBox');
    if (box) box.hidden = true;
    return;
  }
  const count = admin.totp.recovery?.length || 0;
  const countLabel = $('#totpRecoveryCount');
  if (countLabel) {
    countLabel.textContent = count
      ? `${count} رموز استرداد متبقية. استخدم أحدها إذا فقدت تطبيق المصادقة.`
      : 'لا توجد رموز استرداد متبقية — أنشئ رموزًا جديدة الآن.';
  }
  const manage = $('#totpManageCode');
  if (manage) manage.value = '';
  const box = $('#totpRecoveryBox');
  if (box) box.hidden = true;
}

function openTotpDialog() {
  if (!isAdminUser()) {
    toast('المصادقة الثنائية متاحة لمدير النظام فقط');
    return;
  }
  const dialog = $('#totpDialog');
  const form = $('#totpForm');
  if (!dialog || !form) return;
  form.reset();
  totpDraft = null;
  totpRecoveryPlain = [];
  renderTotpDialog();
  if (!dialog.open) dialog.showModal();
  setTimeout(() => (ensureAdminUser().totp?.secret ? $('#totpManageCode') : $('#totpCode'))?.focus(), 80);
}

function closeTotpDialog() {
  const dialog = $('#totpDialog');
  if (dialog?.open) dialog.close();
  totpDraft = null;
  totpRecoveryPlain = [];
}

async function enableTotp() {
  const admin = ensureAdminUser();
  const code = $('#totpCode')?.value.trim() || '';
  if (!totpDraft) return;
  if (!(await verifyTotp(totpDraft, code))) {
    totpError('رمز التحقق غير صحيح — تأكد من وقت الجهاز وحاول مجددًا', $('#totpCode'));
    return;
  }
  const { codes, stored } = await buildRecoveryCodes();
  admin.totp = { secret: totpDraft, enabledAt: new Date().toISOString(), recovery: stored };
  saveUsers();
  totpDraft = null;
  renderTotpDialog();
  showRecoveryCodes(codes);
  renderUserList();
  toast('تم تفعيل المصادقة الثنائية — احفظ رموز الاسترداد');
}

async function disableTotp() {
  const admin = ensureAdminUser();
  const code = $('#totpManageCode')?.value.trim() || '';
  if (!admin.totp?.secret) return;
  if (!(await verifyTotp(admin.totp.secret, code))) {
    totpError('أدخل الرمز الحالي من تطبيق المصادقة أولًا', $('#totpManageCode'));
    return;
  }
  delete admin.totp;
  saveUsers();
  closeTotpDialog();
  renderUserList();
  toast('تم تعطيل المصادقة الثنائية');
}

async function regenerateRecoveryCodes() {
  const admin = ensureAdminUser();
  const code = $('#totpManageCode')?.value.trim() || '';
  if (!admin.totp?.secret) return;
  if (!(await verifyTotp(admin.totp.secret, code))) {
    totpError('أدخل الرمز الحالي من تطبيق المصادقة أولًا', $('#totpManageCode'));
    return;
  }
  const { codes, stored } = await buildRecoveryCodes();
  admin.totp.recovery = stored;
  saveUsers();
  renderTotpDialog();
  showRecoveryCodes(codes);
  renderUserList();
  toast('تم إنشاء رموز استرداد جديدة');
}

async function copyRecoveryCodes() {
  if (!totpRecoveryPlain.length) return;
  try {
    await navigator.clipboard.writeText(totpRecoveryPlain.join('\n'));
    toast('تم نسخ رموز الاسترداد');
  } catch {
    toast('تعذر النسخ — حدّد الرموز يدويًا');
  }
}

async function saveAdminPin(event) {
  event.preventDefault();
  if (!isAdminUser()) {
    toast('تغيير رقم مدير النظام متاح لمدير النظام فقط');
    return;
  }
  const admin = ensureAdminUser();
  const current = $('#adminCurrentPin')?.value.trim() || '';
  const next = $('#adminNewPin')?.value.trim() || '';
  const confirm = $('#adminNewPin2')?.value.trim() || '';
  if (!(await verifyAdminPin(current))) {
    adminPinError('الرقم السري الحالي غير صحيح', $('#adminCurrentPin'));
    return;
  }
  const issue = adminPinIssue(next, confirm);
  if (issue) {
    adminPinError(issue.message, issue.field === 'confirm' ? $('#adminNewPin2') : $('#adminNewPin'));
    return;
  }
  const phone = normalizePhone($('#adminPhone')?.value || '');
  if (!phoneValid(phone)) {
    adminPinError('سجّل رقم هاتف صالح لمدير النظام — يُستخدم للتحقق عند الفتح', $('#adminPhone'));
    return;
  }
  admin.phone = phone;
  admin.pinSalt = randomSalt();
  admin.pinHash = await hashPin(next, admin.pinSalt);
  admin.pinCustom = true;
  admin.pinUpdatedAt = new Date().toISOString();
  saveUsers();
  renderUserList();
  closeAdminPinDialog();
  toast('تم تغيير رقم مدير النظام — ستحتاج آخر 3 أرقام من هاتفه عند الفتح');
}

async function verifyAdminPin(pin) {
  const value = String(pin || '').trim();
  if (!value) return false;
  const admin = ensureAdminUser();
  if (admin.pinCustom) return (await hashPin(value, admin.pinSalt)) === admin.pinHash;
  return (await hashPin(value, ADMIN_PIN_SALT)) === ADMIN_PIN_HASH;
}

const ADMIN_OTP_TTL = 10 * 60 * 1000;
const SUPPORT_PHONE_FALLBACK = ['+966501204374', '+201099911196'];

function adminTempCode() {
  const bytes = new Uint32Array(1);
  crypto.getRandomValues(bytes);
  return String(100000 + (bytes[0] % 900000));
}

function supportPhones() {
  const listed = $$('#supportDialog .support-number')
    .map((node) => normalizePhone(node.textContent || ''))
    .filter(Boolean);
  return listed.length ? listed : SUPPORT_PHONE_FALLBACK;
}

function supportPhoneMatch(value) {
  const digits = normalizePhone(value).replace(/\D/g, '');
  if (!digits) return false;
  return supportPhones().some((phone) => phone.replace(/\D/g, '') === digits);
}

function adminPhoneInput(value) {
  const phone = normalizePhone(value);
  if (phoneValid(phone)) return phone;
  return /^\d{8,15}$/.test(phone) ? `+${phone}` : phone;
}

function adminWhatsAppHref(phone, code) {
  const digits = normalizePhone(phone).replace(/\D/g, '');
  const message = `رقم المطابقة لدخول مدير النظام في تطبيق فحص المركبات: ${code}\nصالح لمدة 10 دقائق. لا تشاركه مع أحد.`;
  return `https://wa.me/${digits}?text=${encodeURIComponent(message)}`;
}

function adminRequestHref(phone) {
  const digits = normalizePhone(phone).replace(/\D/g, '');
  const message = 'أطلب رقم المطابقة لدخول مدير النظام في تطبيق فحص المركبات.';
  return `sms:+${digits}?body=${encodeURIComponent(message)}`;
}

function adminWhatsAppRequestHref(phone) {
  const digits = normalizePhone(phone).replace(/\D/g, '');
  const message = 'أطلب رقم المطابقة لدخول مدير النظام في تطبيق فحص المركبات.';
  return `https://wa.me/${digits}?text=${encodeURIComponent(message)}`;
}

async function finishAdminAuth(admin) {
  openGate('adminPhone', {
    user: admin,
    message: 'أدخل رقم هاتف مدير النظام الدولي للتحقق',
  });
}

async function verifyUserPin(user, pin) {
  if (!user) return false;
  if (isAdminRecord(user)) return verifyAdminPin(pin);
  const expected = user.pinHash;
  const value = String(pin || '').trim();
  if (!expected || !value) return false;
  return (await hashPin(value, user.pinSalt)) === expected;
}

async function startSession(user, options = {}) {
  resetAppLanguage();
  clearSessionHandoff();
  const admin = isAdminRecord(user);
  usersState.currentId = user.id;
  saveUsers();
  setSessionValue(SESSION_KEY, user.id);
  if (admin) setSessionValue(ADMIN_SESSION_KEY, '1');
  else removeSessionValue(ADMIN_SESSION_KEY);
  removeSessionValue(LOCK_KEY);
  lockRequest = null;
  lockNotice = '';
  lockErrorText = '';
  const screen = $('#lockScreen');
  if (screen) screen.hidden = true;
  setAppInert(false);
  applyPermissions();
  if (state.db) await refresh();
  if (!options.silent) toast(`مرحبًا، ${user.name}`);
}

async function switchUser(id, options = {}) {
  const user = usersState.users.find((item) => item.id === id);
  if (!user || !user.active) return;
  if (isAdminRecord(user) && !options.adminVerified && !adminSessionOn()) return;
  await startSession(user, options);
}

/* ---------------- الدخول بالبصمة (WebAuthn) ---------------- */
const bioHost = () => location.hostname;
const bioOn = (user) => Boolean(user?.bio && user.bio.rp === bioHost());

function b64urlEncode(buffer) {
  return btoa(String.fromCharCode(...new Uint8Array(buffer)))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

function b64urlDecode(value) {
  const base64 = value.replace(/-/g, '+').replace(/_/g, '/');
  return Uint8Array.from(atob(base64 + '='.repeat((4 - (base64.length % 4)) % 4)), (ch) => ch.charCodeAt(0));
}

function bioHostValid() {
  const host = location.hostname;
  if (!host || /^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.includes(':')) return false;
  return host === 'localhost' || host.includes('.');
}

let bioCapability = null;
function bioCapable() {
  if (!bioCapability) {
    bioCapability = (async () => {
      if (!window.PublicKeyCredential || !navigator.credentials || !window.isSecureContext || !bioHostValid()) return false;
      try {
        return await PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable();
      } catch {
        return false;
      }
    })();
  }
  return bioCapability;
}

async function bioRegister(user, { change = false } = {}) {
  const credential = await navigator.credentials.create({
    publicKey: {
      challenge: crypto.getRandomValues(new Uint8Array(32)),
      rp: { name: 'فحص المركبات' },
      user: {
        id: new TextEncoder().encode(`diesel:${user.id}`),
        name: user.name || user.id,
        displayName: user.name || user.id,
      },
      pubKeyCredParams: [{ type: 'public-key', alg: -7 }, { type: 'public-key', alg: -257 }],
      authenticatorSelection: { authenticatorAttachment: 'platform', userVerification: 'required', residentKey: 'preferred' },
      attestation: 'none',
      timeout: 60000,
    },
  });
  if (!credential) throw new Error('no-credential');
  user.bio = { id: b64urlEncode(credential.rawId), rp: bioHost(), at: new Date().toISOString() };
  saveUsers();
  renderUserList();
  renderUserBioPanel();
  toast(change ? `تم تغيير بصمة الدخول لـ${user.name}` : `تم تفعيل الدخول بالبصمة لـ${user.name}`);
}

async function renderUserBioPanel() {
  const panel = $('#bioPanel');
  if (!panel) return;
  const user = currentUser();
  if (!user) {
    panel.hidden = true;
    return;
  }
  const capable = await bioCapable();
  panel.hidden = !capable;
  if (!capable) return;
  const enabled = bioOn(user);
  const otherHost = Boolean(user.bio && !enabled);
  const status = $('#bioPanelStatus');
  if (status) {
    status.textContent = enabled
      ? 'مفعّلة على هذا الجهاز — يمكنك تغييرها أو إزالتها'
      : otherHost
        ? 'مسجّلة على جهاز أو رابط آخر — أعد تسجيلها هنا'
        : 'غير مسجّلة على هذا الجهاز';
  }
  const register = $('#bioRegisterBtn');
  if (register) {
    register.textContent = enabled ? 'تغيير البصمة' : otherHost ? 'إعادة التسجيل هنا' : 'تسجيل البصمة';
    register.disabled = !(user.pinHash || isAdminRecord(user));
  }
  const remove = $('#bioRemoveBtn');
  if (remove) remove.hidden = !user.bio;
  const note = $('#bioPanelNote');
  if (note) {
    const blocked = !(user.pinHash || isAdminRecord(user));
    note.textContent = blocked
      ? 'عيّن رقمًا سريًا لهذا المستخدم أولًا، ثم يمكنك تسجيل بصمة الدخول.'
      : 'البصمة مرتبطة بهذا التطبيق وهذا الجهاز، ويمكن تغييرها في أي وقت. يبقى الرقم السري بديلًا للدخول.';
    note.classList.toggle('is-warn', blocked);
  }
}

async function setupUserBio(user, { dialogSelector = '', rerender = null, change = false } = {}) {
  if (!user) return;
  if (!(user.pinHash || isAdminRecord(user))) {
    toast('عيّن رقمًا سريًا أولًا — البصمة بديل سريع ويبقى الرقم السري للتجاوز');
    return;
  }
  if (!(await bioCapable())) {
    toast('البصمة غير متاحة على هذا الجهاز أو المتصفح');
    return;
  }
  const dialog = dialogSelector ? $(dialogSelector) : null;
  const reopen = () => {
    if (dialog && !dialog.open) {
      rerender?.();
      dialog.showModal();
    }
  };
  if (dialog?.open) dialog.close();
  const isChange = change || Boolean(user.bio);
  askPin(user, 'bio', () => {
    reopen();
    bioRegister(user, { change: isChange }).catch((error) => {
      toast(error && error.name === 'NotAllowedError'
        ? 'أُلغيت عملية البصمة'
        : 'تعذّر تفعيل البصمة على هذا الجهاز');
    });
  }, isChange ? 'أدخل الرقم السري لتغيير البصمة' : 'أدخل الرقم السري لتفعيل البصمة', reopen);
}

async function bioVerify(user) {
  const assertion = await navigator.credentials.get({
    publicKey: {
      challenge: crypto.getRandomValues(new Uint8Array(32)),
      allowCredentials: [{ type: 'public-key', id: b64urlDecode(user.bio.id), transports: ['internal'] }],
      userVerification: 'required',
      timeout: 60000,
    },
  });
  return Boolean(assertion);
}

async function bioVerifyAny() {
  const candidates = usersState.users.filter((user) => user.active && bioOn(user));
  if (!candidates.length) return null;
  const assertion = await navigator.credentials.get({
    publicKey: {
      challenge: crypto.getRandomValues(new Uint8Array(32)),
      userVerification: 'required',
      timeout: 60000,
    },
  });
  if (!assertion) return null;
  const credentialId = b64urlEncode(assertion.rawId);
  const byCredential = candidates.find((user) => user.bio.id === credentialId);
  if (byCredential) return byCredential;
  const userHandle = assertion.response?.userHandle
    ? new TextDecoder().decode(assertion.response.userHandle)
    : '';
  const handleId = userHandle.startsWith('diesel:') ? userHandle.slice(7) : '';
  return candidates.find((user) => user.id === handleId) || null;
}

async function refreshLockBio(user, allow = true) {
  const button = $('#lockBio');
  if (!button) return;
  const request = lockRequest;
  const capable = Boolean(allow && (await bioCapable()));
  if (lockRequest !== request) return;
  const enrolled = Boolean(user && bioOn(user));
  button.hidden = !capable;
  button.dataset.user = enrolled ? user.id : '';
}

async function unlockWithBio() {
  const request = lockRequest;
  if (!request) return;
  let user = request.user;
  if (user && !bioOn(user)) {
    toast('البصمة غير مفعّلة لهذا الحساب — سجّل الدخول بالرقم السري ثم فعّلها من حسابك');
    return;
  }
  if (!user) {
    const typed = $('#lockUsername')?.value.trim() || '';
    if (typed) {
      const named = usersState.users.find((item) => item.active && bioOn(item)
        && normalizeArabic(item.name) === normalizeArabic(typed));
      const admin = isAdminLoginName(typed) ? ensureAdminUser() : null;
      user = named || (admin && bioOn(admin) ? admin : null);
    }
  }
  if (!user && !usersState.users.some((item) => item.active && bioOn(item))) {
    toast('لا توجد بصمة مسجلة على هذا الجهاز — سجّل الدخول بالرقم السري ثم فعّل البصمة من حسابك');
    return;
  }
  const button = $('#lockBio');
  if (button) button.disabled = true;
  try {
    let verified = false;
    if (user) {
      verified = await bioVerify(user);
    } else {
      user = await bioVerifyAny();
      verified = Boolean(user);
    }
    if (!verified || !user) {
      toast('لم يتم التعرف على البصمة المسجلة — استخدم الرقم السري');
      return;
    }
    if (request.mode === 'bio') completeUnlock(request);
    else if (isAdminRecord(user) && user.totp?.secret) {
      openGate('totp', { user, message: 'أدخل رمز المصادقة لإكمال الدخول' });
    } else if (isAdminRecord(user)) await finishAdminAuth(user);
    else await startSession(user);
  } catch (error) {
    toast(error && error.name === 'NotAllowedError'
      ? 'لم يتم التحقق من البصمة — يمكنك استخدام الرقم السري'
      : 'تعذّر الفتح بالبصمة — استخدم الرقم السري');
  } finally {
    if (button) button.disabled = false;
  }
}

function setAppInert(on) {
  document.querySelectorAll('body > *').forEach((node) => {
    if (node.id === 'lockScreen' || node.id === 'syncDialog' || node.id === 'forgotDialog' || node.tagName === 'SCRIPT' || node.tagName === 'STYLE') return;
    if (on) node.setAttribute('inert', '');
    else node.removeAttribute('inert');
  });
}

function openGate(mode, options = {}) {
  lockRequest = {
    mode,
    user: options.user || null,
    phone: options.phone || '',
    code: options.code || '',
    codeExpiresAt: options.codeExpiresAt || 0,
    requested: Boolean(options.requested),
    recovery: Boolean(options.recovery),
    emergency: Boolean(options.emergency),
    onSuccess: options.onSuccess || null,
    onCancel: options.onCancel || null,
  };
  lockNotice = options.message || '';
  lockErrorText = '';
  renderLockScreen();
}

function askPin(user, mode, onSuccess, titleText = '', onCancel = null) {
  openGate(mode, { user, onSuccess, onCancel, message: titleText });
}

const LOGIN_LANG_KEY = 'diesel.lang.v1';
const REMEMBER_LOGIN_KEY = 'diesel.remember.username.v1';
const LOGIN_LANGS = {
  ar: { dir: 'rtl', code: 'ع', label: 'العربية' },
  en: { dir: 'ltr', code: 'EN', label: 'English' },
  fr: { dir: 'ltr', code: 'FR', label: 'Français' },
  id: { dir: 'ltr', code: 'ID', label: 'Bahasa Indonesia' },
  ur: { dir: 'rtl', code: 'UR', label: 'اردو' },
};
const LOGIN_I18N = {
  ar: {
    titleLogin: 'تسجيل الدخول', titleAdmin: 'دخول مدير النظام', titleSetup: 'إعداد مدير النظام',
    titleTotp: 'رمز المصادقة الثنائية', titleRecovery: 'رمز الاسترداد', titleBio: 'الدخول بالبصمة',
    labelLogin: 'أدخل اسم المستخدم وكلمة المرور', labelAdmin: 'الرقم السري الإداري فقط — الحساب محمي برقم سري خاص',
    labelSetup: 'أول تشغيل — أنشئ رقمًا سريًا قويًا لمدير النظام',
    labelTotp: 'أدخل الرمز المكوّن من 6 أرقام من تطبيق المصادقة', labelRecovery: 'أدخل أحد رموز الاسترداد المحفوظة',
    username: 'اسم المستخدم', password: 'الرقم السري', passwordField: 'كلمة المرور', passwordAdmin: 'الرقم السري الإداري',
    passwordSetup: 'الرقم السري الجديد', passwordTotp: '000000', passwordRecovery: 'رمز الاسترداد',
    login: 'تسجيل الدخول', save: 'حفظ وفتح', verify: 'تحقق', back: 'رجوع', switch: 'تبديل المستخدم',
    cancel: 'إلغاء', bio: 'الدخول بالبصمة', recovery: 'استخدام رمز استرداد', remember: 'تذكرني',
    showPassword: 'إظهار كلمة المرور', hidePassword: 'إخفاء كلمة المرور', showConfirm: 'إظهار تأكيد كلمة المرور', hideConfirm: 'إخفاء تأكيد كلمة المرور',
    sync: 'تفعيل المزامنة السحابية', forgot: 'نسيت كلمة المرور؟',
    hintLogin: 'أدخل اسم المستخدم وكلمة المرور.',
    hintSetup: '12 حرفًا على الأقل مع حروف وأرقام، أو 16 رقمًا. لا تستخدم رقمًا معروفًا.',
    hintTotp: 'الرمز يتغير كل 30 ثانية. تأكد من ضبط وقت الجهاز.',
    hintRecovery: 'كل رمز استرداد يعمل مرة واحدة فقط.',
    errUsername: 'أدخل اسم المستخدم', errPassword: 'أدخل الرقم السري',
    errInvalid: 'اسم المستخدم أو الرقم السري غير صحيح', errAdminMissing: 'مدير النظام غير معدّ على هذا الجهاز',
    errCloud: 'تعذر التحقق من Supabase — تحقق من الاتصال ثم حاول مجددًا',
  },
  en: {
    titleLogin: 'Sign in', titleAdmin: 'Administrator sign-in', titleSetup: 'Set up administrator',
    titleTotp: 'Two-factor code', titleRecovery: 'Recovery code', titleBio: 'Sign in with fingerprint',
    labelLogin: 'Enter your username and password', labelAdmin: 'Administrator password only — this account is protected by its own password',
    labelSetup: 'First run — create a strong administrator password',
    labelTotp: 'Enter the 6-digit code from your authenticator app', labelRecovery: 'Enter one of your saved recovery codes',
    username: 'Username', password: 'Password', passwordField: 'Password', passwordAdmin: 'Administrator password',
    passwordSetup: 'New password', passwordTotp: '000000', passwordRecovery: 'Recovery code',
    login: 'Sign in', save: 'Save and open', verify: 'Verify', back: 'Back', switch: 'Switch user',
    cancel: 'Cancel', bio: 'Sign in with fingerprint', recovery: 'Use a recovery code', remember: 'Remember me',
    showPassword: 'Show password', hidePassword: 'Hide password', showConfirm: 'Show password confirmation', hideConfirm: 'Hide password confirmation',
    sync: 'Enable cloud sync', forgot: 'Forgot password?',
    hintLogin: 'Enter your username and password.',
    hintSetup: 'At least 12 characters with letters and numbers, or 16 digits. Do not use a known password.',
    hintTotp: 'The code changes every 30 seconds. Make sure the device clock is correct.',
    hintRecovery: 'Each recovery code works once.',
    errUsername: 'Enter your username', errPassword: 'Enter your password',
    errInvalid: 'Incorrect username or password', errAdminMissing: 'The administrator is not set up on this device',
    errCloud: 'Could not verify with Supabase — check your connection and try again',
  },
  fr: {
    titleLogin: 'Connexion', titleAdmin: 'Connexion administrateur', titleSetup: 'Configurer l’administrateur',
    titleTotp: 'Code de vérification', titleRecovery: 'Code de récupération', titleBio: 'Connexion par empreinte',
    labelLogin: 'Saisissez votre nom d’utilisateur et votre mot de passe', labelAdmin: 'Mot de passe administrateur uniquement — ce compte est protégé par son propre mot de passe',
    labelSetup: 'Premier démarrage — créez un mot de passe administrateur fort',
    labelTotp: 'Saisissez le code à 6 chiffres de votre application d’authentification', labelRecovery: 'Saisissez l’un de vos codes de récupération enregistrés',
    username: 'Nom d’utilisateur', password: 'Mot de passe', passwordField: 'Mot de passe', passwordAdmin: 'Mot de passe administrateur',
    passwordSetup: 'Nouveau mot de passe', passwordTotp: '000000', passwordRecovery: 'Code de récupération',
    login: 'Se connecter', save: 'Enregistrer et ouvrir', verify: 'Vérifier', back: 'Retour', switch: 'Changer d’utilisateur',
    cancel: 'Annuler', bio: 'Connexion par empreinte', recovery: 'Utiliser un code de récupération', remember: 'Se souvenir de moi',
    showPassword: 'Afficher le mot de passe', hidePassword: 'Masquer le mot de passe', showConfirm: 'Afficher la confirmation', hideConfirm: 'Masquer la confirmation',
    sync: 'Activer la synchronisation cloud', forgot: 'Mot de passe oublié ?',
    hintLogin: 'Saisissez votre nom d’utilisateur et votre mot de passe.',
    hintSetup: 'Au moins 12 caractères avec lettres et chiffres, ou 16 chiffres. N’utilisez pas un mot de passe connu.',
    hintTotp: 'Le code change toutes les 30 secondes. Vérifiez l’heure de l’appareil.',
    hintRecovery: 'Chaque code de récupération ne fonctionne qu’une fois.',
    errUsername: 'Saisissez votre nom d’utilisateur', errPassword: 'Saisissez votre mot de passe',
    errInvalid: 'Nom d’utilisateur ou mot de passe incorrect', errAdminMissing: 'L’administrateur n’est pas configuré sur cet appareil',
    errCloud: 'Vérification Supabase impossible — vérifiez la connexion et réessayez',
  },
  id: {
    titleLogin: 'Masuk', titleAdmin: 'Masuk administrator', titleSetup: 'Siapkan administrator',
    titleTotp: 'Kode verifikasi', titleRecovery: 'Kode pemulihan', titleBio: 'Masuk dengan sidik jari',
    labelLogin: 'Masukkan nama pengguna dan kata sandi', labelAdmin: 'Hanya kata sandi administrator — akun ini dilindungi kata sandi khusus',
    labelSetup: 'Pertama kali — buat kata sandi administrator yang kuat',
    labelTotp: 'Masukkan kode 6 digit dari aplikasi autentikator', labelRecovery: 'Masukkan salah satu kode pemulihan tersimpan',
    username: 'Nama pengguna', password: 'Kata sandi', passwordField: 'Kata sandi', passwordAdmin: 'Kata sandi administrator',
    passwordSetup: 'Kata sandi baru', passwordTotp: '000000', passwordRecovery: 'Kode pemulihan',
    login: 'Masuk', save: 'Simpan dan buka', verify: 'Verifikasi', back: 'Kembali', switch: 'Ganti pengguna',
    cancel: 'Batal', bio: 'Masuk dengan sidik jari', recovery: 'Gunakan kode pemulihan', remember: 'Ingat saya',
    showPassword: 'Tampilkan kata sandi', hidePassword: 'Sembunyikan kata sandi', showConfirm: 'Tampilkan konfirmasi kata sandi', hideConfirm: 'Sembunyikan konfirmasi kata sandi',
    sync: 'Aktifkan sinkronisasi cloud', forgot: 'Lupa kata sandi?',
    hintLogin: 'Masukkan nama pengguna dan kata sandi.',
    hintSetup: 'Minimal 12 karakter dengan huruf dan angka, atau 16 digit. Jangan gunakan kata sandi yang umum.',
    hintTotp: 'Kode berubah setiap 30 detik. Pastikan waktu perangkat benar.',
    hintRecovery: 'Setiap kode pemulihan hanya berlaku sekali.',
    errUsername: 'Masukkan nama pengguna', errPassword: 'Masukkan kata sandi',
    errInvalid: 'Nama pengguna atau kata sandi salah', errAdminMissing: 'Administrator belum disiapkan di perangkat ini',
    errCloud: 'Tidak dapat memverifikasi dengan Supabase — periksa koneksi lalu coba lagi',
  },
  ur: {
    titleLogin: 'لاگ ان', titleAdmin: 'ایڈمن لاگ ان', titleSetup: 'ایڈمن سیٹ اپ',
    titleTotp: 'تصدیقی کوڈ', titleRecovery: 'ریکوری کوڈ', titleBio: 'فنگر پرنٹ سے لاگ ان',
    labelLogin: 'اپنا صارف نام اور پاس ورڈ درج کریں', labelAdmin: 'صرف ایڈمن پاس ورڈ — یہ اکاؤنٹ اپنے مخصوص پاس ورڈ سے محفوظ ہے',
    labelSetup: 'پہلی بار — مضبوط ایڈمن پاس ورڈ بنائیں',
    labelTotp: 'اپنے تصدیقی ایپ سے 6 ہندسوں کا کوڈ درج کریں', labelRecovery: 'اپنے محفوظ ریکوری کوڈز میں سے ایک درج کریں',
    username: 'صارف نام', password: 'پاس ورڈ', passwordField: 'پاس ورڈ', passwordAdmin: 'ایڈمن پاس ورڈ',
    passwordSetup: 'نیا پاس ورڈ', passwordTotp: '000000', passwordRecovery: 'ریکوری کوڈ',
    login: 'لاگ ان', save: 'محفوظ کریں اور کھولیں', verify: 'تصدیق کریں', back: 'واپس', switch: 'صارف تبدیل کریں',
    cancel: 'منسوخ', bio: 'فنگر پرنٹ سے لاگ ان', recovery: 'ریکوری کوڈ استعمال کریں', remember: 'مجھے یاد رکھیں',
    showPassword: 'پاس ورڈ دکھائیں', hidePassword: 'پاس ورڈ چھپائیں', showConfirm: 'پاس ورڈ کی تصدیق دکھائیں', hideConfirm: 'پاس ورڈ کی تصدیق چھپائیں',
    sync: 'کلاؤڈ مطابقت پذیری فعال کریں', forgot: 'پاس ورڈ بھول گئے؟',
    hintLogin: 'اپنا صارف نام اور پاس ورڈ درج کریں۔',
    hintSetup: 'کم از کم 12 حروف مع ہندسے، یا 16 ہندسے۔ عام پاس ورڈ استعمال نہ کریں۔',
    hintTotp: 'کوڈ ہر 30 سیکنڈ میں بدلتا ہے۔ آلے کا وقت درست رکھیں۔',
    hintRecovery: 'ہر ریکوری کوڈ صرف ایک بار کام کرتا ہے۔',
    errUsername: 'صارف نام درج کریں', errPassword: 'پاس ورڈ درج کریں',
    errInvalid: 'صارف نام یا پاس ورڈ غلط ہے', errAdminMissing: 'اس آلے پر ایڈمن سیٹ اپ نہیں ہے',
    errCloud: 'Supabase سے تصدیق نہیں ہو سکی — کنکشن چیک کر کے دوبارہ کوشش کریں',
  },
};

const FORGOT_I18N = {
  ar: {
    title: 'استعادة كلمة المرور',
    intro: 'أعد تعيين الرقم السري بعد التحقق من الهوية: برمز TOTP أو حساب المزامنة أو رسالة SMS إلى الهاتف المسجل.',
    username: 'اسم المستخدم', recovery: 'رمز استرداد TOTP (لمدير النظام)',
    note: 'أو استخدم بيانات حساب المزامنة للتحقق. بيانات مدير النظام لا تُرسل إلى السحابة.',
    syncEmail: 'بريد حساب المزامنة', syncPassword: 'كلمة مرور حساب المزامنة',
    newPin: 'الرقم السري الجديد', confirm: 'تأكيد الرقم الجديد',
    submit: 'إعادة تعيين الرقم', cancel: 'إلغاء',
    recoveryPlaceholder: 'XXXXX-XXXXX', newPinPlaceholder: 'الرقم السري الجديد', confirmPlaceholder: 'أعد كتابة الرقم الجديد',
    phoneNote: 'أو تحقق برسالة SMS إلى رقم الهاتف المسجل في حسابك (اختياري).', phone: 'رقم الهاتف', sendOtp: 'إرسال رمز', otp: 'رمز التحقق المرسل إلى الهاتف', verifyOtp: 'تحقق',
  },
  en: {
    title: 'Reset password',
    intro: 'Reset your password after verifying your identity with a TOTP code, the sync account, or an SMS code sent to your registered phone.',
    username: 'Username', recovery: 'TOTP recovery code (administrator)',
    note: 'Or verify with the sync account. Administrator data is never sent to the cloud.',
    syncEmail: 'Sync account email', syncPassword: 'Sync account password',
    newPin: 'New password', confirm: 'Confirm new password',
    submit: 'Reset password', cancel: 'Cancel',
    recoveryPlaceholder: 'XXXXX-XXXXX', newPinPlaceholder: 'New password', confirmPlaceholder: 'Repeat new password',
    phoneNote: 'Or verify with an SMS code sent to the phone saved in your account (optional).', phone: 'Phone number', sendOtp: 'Send code', otp: 'Verification code sent to your phone', verifyOtp: 'Verify',
  },
  fr: {
    title: 'Réinitialiser le mot de passe',
    intro: 'Réinitialisez votre mot de passe après vérification de votre identité par code TOTP, compte de synchronisation ou code SMS envoyé au téléphone enregistré.',
    username: 'Nom d’utilisateur', recovery: 'Code de récupération TOTP (administrateur)',
    note: 'Ou vérifiez avec le compte de synchronisation. Les données de l’administrateur ne sont jamais envoyées au cloud.',
    syncEmail: 'E-mail du compte de synchronisation', syncPassword: 'Mot de passe du compte de synchronisation',
    newPin: 'Nouveau mot de passe', confirm: 'Confirmer le nouveau mot de passe',
    submit: 'Réinitialiser', cancel: 'Annuler',
    recoveryPlaceholder: 'XXXXX-XXXXX', newPinPlaceholder: 'Nouveau mot de passe', confirmPlaceholder: 'Répétez le nouveau mot de passe',
    phoneNote: 'Ou vérifiez avec un code SMS envoyé au téléphone enregistré dans votre compte (facultatif).', phone: 'Numéro de téléphone', sendOtp: 'Envoyer le code', otp: 'Code de vérification envoyé au téléphone', verifyOtp: 'Vérifier',
  },
  id: {
    title: 'Atur ulang kata sandi',
    intro: 'Atur ulang kata sandi setelah memverifikasi identitas dengan kode TOTP, akun sinkronisasi, atau kode SMS ke telepon terdaftar.',
    username: 'Nama pengguna', recovery: 'Kode pemulihan TOTP (administrator)',
    note: 'Atau verifikasi dengan akun sinkronisasi. Data administrator tidak pernah dikirim ke cloud.',
    syncEmail: 'Email akun sinkronisasi', syncPassword: 'Kata sandi akun sinkronisasi',
    newPin: 'Kata sandi baru', confirm: 'Konfirmasi kata sandi baru',
    submit: 'Atur ulang', cancel: 'Batal',
    recoveryPlaceholder: 'XXXXX-XXXXX', newPinPlaceholder: 'Kata sandi baru', confirmPlaceholder: 'Ulangi kata sandi baru',
    phoneNote: 'Atau verifikasi dengan kode SMS ke telepon yang tersimpan di akun Anda (opsional).', phone: 'Nomor telepon', sendOtp: 'Kirim kode', otp: 'Kode verifikasi yang dikirim ke telepon', verifyOtp: 'Verifikasi',
  },
  ur: {
    title: 'پاس ورڈ دوبارہ ترتیب دیں',
    intro: 'شناخت کی تصدیق کے بعد پاس ورڈ دوبارہ ترتیب دیں: TOTP کوڈ، سنک اکاؤنٹ، یا رجسٹرڈ فون پر SMS کوڈ کے ذریعے۔',
    username: 'صارف نام', recovery: 'TOTP ریکوری کوڈ (ایڈمن)',
    note: 'یا سنک اکاؤنٹ سے تصدیق کریں۔ ایڈمن کا ڈیٹا کبھی کلاؤڈ پر نہیں بھیجا جاتا۔',
    syncEmail: 'سنک اکاؤنٹ ای میل', syncPassword: 'سنک اکاؤنٹ پاس ورڈ',
    newPin: 'نیا پاس ورڈ', confirm: 'نئے پاس ورڈ کی تصدیق',
    submit: 'دوبارہ ترتیب دیں', cancel: 'منسوخ',
    recoveryPlaceholder: 'XXXXX-XXXXX', newPinPlaceholder: 'نیا پاس ورڈ', confirmPlaceholder: 'نیا پاس ورڈ دوبارہ لکھیں',
    phoneNote: 'یا اپنے اکاؤنٹ میں محفوظ فون پر بھیجے گئے SMS کوڈ سے تصدیق کریں (اختیاری)۔', phone: 'فون نمبر', sendOtp: 'کوڈ بھیجیں', otp: 'فون پر بھیجا گیا تصدیقی کوڈ', verifyOtp: 'تصدیق کریں',
  },
};
const ft = (key) => FORGOT_I18N[loginLang]?.[key] || FORGOT_I18N.ar[key] || key;

function storedLoginLang() {
  try {
    const value = localStorage.getItem(LOGIN_LANG_KEY);
    return LOGIN_LANGS[value] ? value : 'ar';
  } catch {
    return 'ar';
  }
}

let loginLang = storedLoginLang();
const lt = (key) => LOGIN_I18N[loginLang]?.[key] || LOGIN_I18N.ar[key] || key;

function syncLockPasswordEyes() {
  const pairs = [
    ['#lockPin', '#lockPinEye', 'showPassword', 'hidePassword'],
    ['#lockPin2', '#lockPin2Eye', 'showConfirm', 'hideConfirm'],
  ];
  pairs.forEach(([inputSelector, eyeSelector, showKey, hideKey]) => {
    const input = $(inputSelector);
    const eye = $(eyeSelector);
    if (!input || !eye) return;
    const visible = input.type === 'text' && !input.hidden;
    const totp = inputSelector === '#lockPin' && lockRequest?.mode === 'totp';
    eye.hidden = Boolean(totp || input.hidden || input.closest('.lock-pass')?.hidden);
    eye.classList.toggle('on', visible && !totp);
    eye.setAttribute('aria-pressed', String(visible && !totp));
    const label = lt(visible ? hideKey : showKey);
    eye.setAttribute('aria-label', label);
    eye.title = label;
  });
}

function setLockPasswordVisible(inputSelector, visible) {
  const input = $(inputSelector);
  if (!input || (inputSelector === '#lockPin' && lockRequest?.mode === 'totp')) return;
  input.type = visible ? 'text' : 'password';
  syncLockPasswordEyes();
  input.focus({ preventScroll: true });
}

function applyLoginLanguage() {
  const meta = LOGIN_LANGS[loginLang] || LOGIN_LANGS.ar;
  document.documentElement.lang = loginLang;
  document.documentElement.dir = meta.dir;
  const selector = $('#lockLang');
  const code = $('#lockLangCode');
  if (code) code.textContent = meta.label;
  if (selector) {
    selector.setAttribute('aria-label', meta.label);
    selector.setAttribute('aria-expanded', 'false');
  }
  const menu = $('#lockLangMenu');
  if (menu) {
    menu.querySelectorAll('[data-lang]').forEach((option) => {
      const active = option.dataset.lang === loginLang;
      option.classList.toggle('is-active', active);
      option.setAttribute('aria-selected', String(active));
    });
  }
  const username = $('#lockUsername');
  if (username) username.placeholder = lt('username');
  const syncText = $('#lockSyncText');
  if (syncText) syncText.textContent = lt('sync');
  const forgot = $('#lockForgot');
  if (forgot) forgot.textContent = lt('forgot');
  const adminText = $('#lockAdminText');
  if (adminText) adminText.textContent = lt('titleAdmin');
  const rememberText = $('#lockRememberText');
  if (rememberText) rememberText.textContent = lt('remember');
  const bioText = $('#lockBioText');
  if (bioText) bioText.textContent = lt('bio');
  const back = $('#lockBack');
  if (back) back.textContent = lt('back');
  const switchButton = $('#lockSwitch');
  if (switchButton) switchButton.textContent = lt('switch');
  const cancel = $('#lockCancel');
  if (cancel) cancel.textContent = lt('cancel');
  const recovery = $('#lockTotpRecovery');
  if (recovery) recovery.textContent = lt('recovery');
  const setText = (selector, text) => {
    const node = $(selector);
    if (node) node.textContent = text;
  };
  const setLabel = (selector, text, required = false) => {
    const node = $(selector);
    if (node) node.innerHTML = `${esc(text)}${required ? ' <span class="req">*</span>' : ''}`;
  };
  setText('#forgotTitle', ft('title'));
  setText('#forgotIntro', ft('intro'));
  setLabel('#forgotUsernameLabel', ft('username'), true);
  setText('#forgotPhoneNote', ft('phoneNote'));
  setLabel('#forgotPhoneLabel', ft('phone'));
  setText('#forgotSendOtp', ft('sendOtp'));
  setLabel('#forgotOtpLabel', ft('otp'));
  setText('#forgotVerifyOtp', ft('verifyOtp'));
  setLabel('#forgotRecoveryLabel', ft('recovery'));
  setText('#forgotSyncNote', ft('note'));
  setLabel('#forgotSyncEmailLabel', ft('syncEmail'));
  setLabel('#forgotSyncPasswordLabel', ft('syncPassword'));
  setLabel('#forgotNewPinLabel', ft('newPin'), true);
  setLabel('#forgotNewPin2Label', ft('confirm'), true);
  setText('#forgotSubmit', ft('submit'));
  setText('#forgotCancel', ft('cancel'));
  const forgotUsername = $('#forgotUsername');
  if (forgotUsername) forgotUsername.placeholder = ft('username');
  const forgotRecovery = $('#forgotRecovery');
  if (forgotRecovery) forgotRecovery.placeholder = ft('recoveryPlaceholder');
  const forgotSyncPassword = $('#forgotSyncPassword');
  if (forgotSyncPassword) forgotSyncPassword.placeholder = ft('syncPassword');
  const forgotNewPin = $('#forgotNewPin');
  if (forgotNewPin) forgotNewPin.placeholder = ft('newPinPlaceholder');
  const forgotNewPin2 = $('#forgotNewPin2');
  if (forgotNewPin2) forgotNewPin2.placeholder = ft('confirmPlaceholder');
  syncLockPasswordEyes();
}

function rememberedLoginName() {
  try {
    const saved = localStorage.getItem(REMEMBER_LOGIN_KEY) || '';
    if (saved && isAdminLoginName(saved)) {
      localStorage.removeItem(REMEMBER_LOGIN_KEY);
      return '';
    }
    return saved;
  } catch {
    return '';
  }
}

function rememberLoginName(name) {
  try {
    if (isAdminLoginName(name)) {
      localStorage.removeItem(REMEMBER_LOGIN_KEY);
      return;
    }
    if ($('#lockRemember')?.checked && name) localStorage.setItem(REMEMBER_LOGIN_KEY, name);
    else localStorage.removeItem(REMEMBER_LOGIN_KEY);
  } catch {
    /* التخزين المحلي قد يكون معطلًا */
  }
}

function resetAppLanguage() {
  document.documentElement.lang = 'ar';
  document.documentElement.dir = 'rtl';
}

function setLoginLanguage(code) {
  if (!LOGIN_LANGS[code]) return;
  loginLang = code;
  try {
    localStorage.setItem(LOGIN_LANG_KEY, code);
  } catch {
    /* التخزين المحلي قد يكون معطلًا */
  }
  const menu = $('#lockLangMenu');
  if (menu) menu.hidden = true;
  $('#lockLang')?.setAttribute('aria-expanded', 'false');
  const username = $('#lockUsername')?.value || '';
  const pin = $('#lockPin')?.value || '';
  if (lockRequest) renderLockScreen();
  else applyLoginLanguage();
  if (username) $('#lockUsername').value = username;
  if (pin) $('#lockPin').value = pin;
}

function renderLockScreen() {
  const request = lockRequest;
  if (!request) return;
  setAppInert(true);
  const screen = $('#lockScreen');
  if (screen) screen.hidden = false;

  const mode = request.mode;
  const user = request.user;
  const isLogin = mode === 'login';
  const isAdmin = mode === 'admin';
  const isSetup = mode === 'setup';
  const isTotp = mode === 'totp';
  const isOtp = mode === 'otp';
  const isPhoneMissing = mode === 'phoneMissing';
  const isAdminPhone = mode === 'adminPhone';
  const recovery = isTotp && Boolean(request.recovery);
  const needsPin = !isAdminPhone && (isLogin || (Boolean(user) && !isPhoneMissing) || isAdmin || isSetup || isTotp || isOtp);

  const titles = {
    login: lt('titleLogin'),
    admin: lt('titleAdmin'),
    setup: lt('titleSetup'),
    totp: recovery ? lt('titleRecovery') : lt('titleTotp'),
    otp: 'تأكيد الدخول عبر واتساب',
    adminPhone: 'تأكيد رقم مدير النظام',
    phoneMissing: 'رقم الهاتف مطلوب',
    lock: 'الشاشة مقفلة',
    switch: 'تأكيد المستخدم',
    bio: lt('titleBio'),
  };
  const labels = {
    login: lt('labelLogin'),
    admin: lt('labelAdmin'),
    setup: lt('labelSetup'),
    totp: recovery ? lt('labelRecovery') : lt('labelTotp'),
    otp: 'رقم المطابقة عبر واتساب',
    adminPhone: 'أدخل رقم هاتف مدير النظام الدولي',
    phoneMissing: 'لا يمكن الدخول بدون هاتف مدير النظام',
  };

  const title = $('#lockTitle');
  if (title) {
    title.hidden = isLogin && !user;
    title.textContent = titles[mode] || titles.login;
  }
  const brand = $('#lockBrand');
  if (brand) brand.hidden = !(isLogin && !user);
  const label = $('#lockUser');
  if (label) {
    label.hidden = isLogin && !user && !lockNotice;
    label.textContent = lockNotice
      || labels[mode]
      || (user ? `${user.name} — ${roleOf(user.role).label}` : '');
  }

  const username = $('#lockUsername');
  if (username) {
    username.hidden = !(isLogin && !user);
    username.value = '';
    username.type = 'text';
    username.autocomplete = 'off';
    username.placeholder = lt('username');
    username.setAttribute('aria-label', lt('username'));
  }
  const loginOptions = $('#lockLoginOptions');
  if (loginOptions) loginOptions.hidden = !(isLogin && !user);
  const rememberRow = $('#lockRememberRow');
  const remember = $('#lockRemember');
  if (rememberRow) rememberRow.hidden = !(isLogin && !user);
  if (remember && isLogin && !user) {
    const savedName = rememberedLoginName();
    remember.checked = Boolean(savedName);
    if (savedName && username) username.value = savedName;
  }
  const langButton = $('#lockLang');
  if (langButton) langButton.hidden = !(isLogin && !user);
  const langMenu = $('#lockLangMenu');
  if (langMenu) {
    langMenu.hidden = true;
    langButton?.setAttribute('aria-expanded', 'false');
  }
  const forgotButton = $('#lockForgot');
  if (forgotButton) forgotButton.hidden = !(isLogin && !user);
  const adminButton = $('#lockAdmin');
  if (adminButton) adminButton.hidden = true;

  const pin = $('#lockPin');
  if (pin) {
    pin.hidden = !needsPin;
    pin.value = '';
    pin.type = isTotp || isOtp ? 'text' : 'password';
    pin.maxLength = isOtp ? 6 : isTotp ? 12 : 40;
    pin.inputMode = (isTotp && !recovery) || isOtp ? 'numeric' : 'text';
    pin.autocomplete = isTotp || isOtp ? 'one-time-code' : isSetup ? 'new-password' : 'off';
    pin.placeholder = isOtp
      ? '••••••'
      : isTotp
        ? (recovery ? lt('passwordRecovery') : lt('passwordTotp'))
        : isSetup ? lt('passwordSetup') : lt('passwordField');
    pin.setAttribute('aria-label', isOtp ? 'رمز التحقق المرسل عبر واتساب' : isTotp ? lt('passwordTotp') : lt('passwordField'));
    const wrap = pin.closest('.lock-pass');
    if (wrap) wrap.hidden = !needsPin;
  }

  const confirm = $('#lockPin2');
  if (confirm) {
    confirm.hidden = !isSetup;
    confirm.value = '';
    confirm.type = 'password';
    const wrap = confirm.closest('.lock-pass');
    if (wrap) wrap.hidden = !isSetup;
  }
  const phoneField = $('#lockPhone');
  if (phoneField) {
    const wrap = phoneField.closest('.lock-phone');
    if (wrap) wrap.hidden = !isAdminPhone;
    phoneField.value = isAdminPhone ? (request.phone || '') : '';
    phoneField.placeholder = '+966501204374';
    phoneField.setAttribute('aria-label', 'رقم هاتف مدير النظام الدولي');
  }
  syncLockPasswordEyes();

  const hint = $('#lockHint');
  if (hint && isAdminPhone) {
    hint.hidden = false;
    hint.textContent = 'أدخل رقم هاتف مدير النظام بالصيغة الدولية. يجب أن يطابق أحد أرقام الدعم الفني المسجلة.';
  } else if (hint && isPhoneMissing) {
    hint.hidden = false;
    hint.textContent = 'سجّل رقم هاتف صالحاً لمدير النظام من بطاقة المدير على جهاز مفعّل، ثم أعد تسجيل الدخول.';
  } else if (hint && isOtp) {
    const expired = request.codeExpiresAt && Date.now() > request.codeExpiresAt;
    hint.hidden = false;
    hint.textContent = expired
      ? 'انتهت صلاحية الرمز — أعد تسجيل الدخول لتوليد رمز جديد.'
      : `أرسل أولاً طلب رقم المطابقة، ثم أرسل رمز المطابقة عبر واتساب إلى ${maskPhone(request.phone)}، وأدخل الرمز الذي وصلك.`;
  } else if (hint) {
    hint.hidden = !(isSetup || isTotp);
    hint.textContent = isSetup
      ? lt('hintSetup')
      : isTotp
        ? (recovery ? lt('hintRecovery') : lt('hintTotp'))
        : lt('hintLogin');
  }

  const recoveryButton = $('#lockTotpRecovery');
  if (recoveryButton) recoveryButton.hidden = !(isTotp && !recovery);
  const otpResend = $('#lockOtpResend');
  if (otpResend) otpResend.hidden = !isOtp;
  const emergencyTotp = $('#lockEmergencyTotp');
  if (emergencyTotp) emergencyTotp.hidden = !(isPhoneMissing && request.user?.totp?.secret);
  const emergencyRecovery = $('#lockEmergencyRecovery');
  if (emergencyRecovery) emergencyRecovery.hidden = !(isPhoneMissing && request.user?.totp?.recovery?.length);
  const expiredOtp = isOtp && request.codeExpiresAt && Date.now() > request.codeExpiresAt;
  const otpReady = isOtp && request.code && !expiredOtp;
  const waRequest = $('#lockWhatsAppRequest');
  if (waRequest) {
    waRequest.hidden = !otpReady;
    if (isOtp && request.code) waRequest.href = adminRequestHref(request.phone);
  }
  const waRequestAlt = $('#lockWhatsAppRequestAlt');
  if (waRequestAlt) {
    waRequestAlt.hidden = !otpReady;
    if (isOtp && request.code) waRequestAlt.href = adminWhatsAppRequestHref(request.phone);
  }
  const waSend = $('#lockWhatsAppSend');
  if (waSend) {
    waSend.hidden = !(otpReady && request.requested);
    if (isOtp && request.code) waSend.href = adminWhatsAppHref(request.phone, request.code);
    const label = waSend.querySelector('span');
    if (label) label.textContent = 'إرسال رقم المطابقة عبر واتساب';
  }

  const error = $('#lockError');
  if (error) {
    error.hidden = !lockErrorText;
    error.textContent = lockErrorText;
  }

  const unlock = $('#lockUnlock');
  if (unlock) {
    unlock.hidden = !(needsPin || isAdminPhone);
    const unlockText = $('#lockUnlockText');
    if (unlockText) unlockText.textContent = isAdminPhone ? 'متابعة' : isOtp ? 'تحقق' : isSetup ? lt('save') : isTotp ? lt('verify') : lt('login');
    const arrow = $('#lockUnlockArrow');
    if (arrow) arrow.hidden = !(isLogin || isAdmin || isAdminPhone);
  }

  const switchButton = $('#lockSwitch');
  if (switchButton) switchButton.hidden = mode !== 'lock';

  const cancel = $('#lockCancel');
  if (cancel) cancel.hidden = !(mode === 'switch' || mode === 'bio' || isOtp || isPhoneMissing || isAdminPhone);

  const back = $('#lockBack');
  if (back) back.hidden = !(isAdmin || isTotp || isOtp || isPhoneMissing || isAdminPhone || (isLogin && Boolean(user)));

  const syncButton = $('#lockSync');
  if (syncButton) syncButton.hidden = !(isLogin && !user && !adminHasPin() && !sync.session);

  const bioAllowed = !isAdminPhone && (isLogin || isAdmin || mode === 'lock' || mode === 'switch');
  const bioUser = (isAdmin || (isLogin && user) || mode === 'lock' || mode === 'switch') ? user : null;
  refreshLockBio(bioUser, bioAllowed);

  applyLoginLanguage();

  setTimeout(() => {
    if (isLogin && !user) username?.focus();
    else if (isAdminPhone) phoneField?.focus();
    else if (needsPin) pin?.focus();
  }, 40);
}

function gateError(message) {
  lockErrorText = message;
  const error = $('#lockError');
  if (error) {
    error.hidden = !message;
    error.textContent = message;
  }
  const phone = $('#lockPhone');
  if (phone && !phone.closest('.lock-phone')?.hidden) {
    phone.focus();
    return;
  }
  const pin = $('#lockPin');
  if (pin && !pin.hidden) {
    pin.value = '';
    pin.focus();
  }
}

function isAdminLoginName(name) {
  const target = normalizeArabic(name);
  if (!target) return false;
  if (target === normalizeArabic(ensureAdminUser().name)) return true;
  return target === 'admin'
    && !usersState.users.some((user) => !isAdminRecord(user) && normalizeArabic(user.name) === 'admin');
}

function findLocalUserByName(name) {
  const target = normalizeArabic(name);
  return usersState.users.find((user) => !isAdminRecord(user)
    && user.active && user.pinHash && normalizeArabic(user.name) === target) || null;
}

async function syncFindUserByName(name) {
  if (!sync.session) return null;
  const target = normalizeArabic(name);
  const rows = await syncSelect(SUPABASE_USERS_TABLE);
  const row = rows.find((item) => item && !item.deleted_at
    && syncableUser(item)
    && normalizeArabic(item.name) === target);
  return row ? syncUserFromRow(row) : null;
}

async function loginNormalUser(username, pin) {
  let remote = null;
  let cloudError = null;
  if (sync.session && sync.ready) {
    try {
      remote = await syncFindUserByName(username);
    } catch (error) {
      cloudError = error;
    }
  }
  if (remote) {
    if (!remote.active || isAdminRecord(remote) || !(await verifyUserPin(remote, pin))) {
      gateError(lt('errInvalid'));
      return;
    }
    const local = usersState.users.find((user) => user.id === remote.id);
    if (local) {
      const bio = local.bio;
      Object.assign(local, remote);
      if (bio && !local.bio) local.bio = bio;
    } else {
      usersState.users.push(remote);
    }
    saveUsers();
    await startSession(remote);
    rememberLoginName(username);
    return;
  }
  if (sync.session && sync.ready && !cloudError) {
    gateError(lt('errInvalid'));
    return;
  }
  const local = findLocalUserByName(username);
  if (!local || !(await verifyUserPin(local, pin))) {
    gateError(cloudError ? lt('errCloud') : lt('errInvalid'));
    return;
  }
  await startSession(local);
  rememberLoginName(username);
}

async function submitPin() {
  const request = lockRequest;
  if (!request) return;
  const field = $('#lockPin');
  const value = field ? field.value.trim() : '';

  if (request.mode === 'adminPhone') {
    if (!request.user) {
      openGate('login', { message: 'انتهت جلسة التحقق — أعد تسجيل الدخول' });
      return;
    }
    const phone = adminPhoneInput($('#lockPhone')?.value || '');
    if (!phoneValid(phone)) {
      gateError('أدخل رقم هاتف مدير النظام بالصيغة الدولية، مثل +966501204374');
      return;
    }
    if (!supportPhoneMatch(phone)) {
      gateError('رقم الهاتف لا يطابق أي رقم مسجل في الدعم الفني');
      return;
    }
    openGate('otp', {
      user: request.user,
      phone,
      code: adminTempCode(),
      codeExpiresAt: Date.now() + ADMIN_OTP_TTL,
      message: 'أرسل طلب رقم المطابقة ثم رمز المطابقة إلى هاتف مدير النظام',
    });
    return;
  }

  if (request.mode === 'otp') {
    if (!request.user || !request.code || !request.phone) {
      openGate('login', { message: 'انتهت جلسة التحقق — أعد تسجيل الدخول' });
      return;
    }
    if (request.codeExpiresAt && Date.now() > request.codeExpiresAt) {
      gateError('انتهت صلاحية الرمز — أعد تسجيل الدخول لتوليد رمز جديد');
      return;
    }
    if (!/^\d{6}$/.test(value)) {
      gateError('أدخل الرمز المكوّن من 6 أرقام');
      return;
    }
    if (value !== request.code) {
      request.otpAttempts = (request.otpAttempts || 0) + 1;
      if (request.otpAttempts >= 5) {
        openGate('login', { message: 'محاولات تحقق كثيرة — أعد تسجيل الدخول' });
        return;
      }
      gateError(`رمز التحقق غير صحيح — بقيت ${5 - request.otpAttempts} محاولات`);
      return;
    }
    await startSession(request.user);
    return;
  }

  if (request.mode === 'totp') {
    const admin = request.user;
    if (!admin?.totp?.secret) {
      openGate('login', { message: 'المصادقة الثنائية غير مفعّلة لهذا الحساب' });
      return;
    }
    if (request.recovery) {
      if (!(await verifyRecoveryCode(admin, value))) {
        gateError('رمز الاسترداد غير صحيح');
        return;
      }
      if (request.emergency) {
        await startSession(admin);
        toast('تم الدخول برمز الاسترداد — أنشئ رموز استرداد جديدة');
        return;
      }
      await finishAdminAuth(admin, { totpVerified: true });
      return;
    }
    if (!(await verifyTotp(admin.totp.secret, value))) {
      gateError('رمز المصادقة غير صحيح — تحقق من الوقت وحاول مجددًا');
      return;
    }
    if (request.emergency) {
      await startSession(admin);
      return;
    }
    await finishAdminAuth(admin, { totpVerified: true });
    return;
  }

  if (request.mode === 'setup') {
    if (!request.user) return;
    const confirmField = $('#lockPin2');
    const issue = adminPinIssue(value, confirmField ? confirmField.value.trim() : '');
    if (issue) {
      gateError(issue.message);
      const target = issue.field === 'confirm' ? confirmField : field;
      if (issue.field === 'confirm' && confirmField) confirmField.value = '';
      target?.focus();
      return;
    }
    request.user.pinSalt = randomSalt();
    request.user.pinHash = await hashPin(value, request.user.pinSalt);
    request.user.pinCustom = true;
    request.user.pinUpdatedAt = new Date().toISOString();
    delete request.user.bio;
    saveUsers();
    await startSession(request.user);
    toast('تم إنشاء رقم مدير النظام');
    return;
  }

  if (request.mode === 'login') {
    if (request.user) {
      if (!(await verifyUserPin(request.user, value))) {
        gateError('الرقم السري غير صحيح');
        return;
      }
      if (isAdminRecord(request.user)) await finishAdminAuth(request.user);
      else await startSession(request.user);
      return;
    }
    const username = $('#lockUsername')?.value.trim() || '';
    if (!username) {
      gateError(lt('errUsername'));
      $('#lockUsername')?.focus();
      return;
    }
    if (!value) {
      gateError(lt('errPassword'));
      return;
    }
    if (isAdminLoginName(username)) {
      const admin = ensureAdminUser();
      if (!adminHasPin()) {
        gateError(lt('errAdminMissing'));
        return;
      }
      if (!(await verifyAdminPin(value))) {
        gateError(lt('errInvalid'));
        return;
      }
      rememberLoginName(username);
      if (admin.totp?.secret) {
        openGate('totp', { user: admin, message: 'أدخل رمز المصادقة لإكمال الدخول' });
        return;
      }
      await finishAdminAuth(admin);
      return;
    }
    await loginNormalUser(username, value);
    return;
  }

  if (request.mode === 'admin') {
    if (!(await verifyAdminPin(value))) {
      gateError('الرقم السري الإداري غير صحيح');
      return;
    }
    const admin = ensureAdminUser();
    if (admin.totp?.secret) {
      openGate('totp', { user: admin, message: 'أدخل رمز المصادقة لإكمال الدخول' });
      return;
    }
    await finishAdminAuth(admin);
    return;
  }

  if (!request.user) return;
  if (!(await verifyUserPin(request.user, value))) {
    gateError('الرقم السري غير صحيح');
    return;
  }
  if (request.mode === 'bio') {
    completeUnlock(request);
    return;
  }
  if (isAdminRecord(request.user) && request.user.totp?.secret) {
    openGate('totp', { user: request.user, message: 'أدخل رمز المصادقة لإكمال الدخول' });
    return;
  }
  if (isAdminRecord(request.user)) {
    await finishAdminAuth(request.user);
    return;
  }
  await startSession(request.user);
}

function cancelLock() {
  const request = lockRequest;
  lockRequest = null;
  lockNotice = '';
  lockErrorText = '';
  const screen = $('#lockScreen');
  if (screen) screen.hidden = true;
  setAppInert(false);
  const field = $('#lockPin');
  if (field) field.value = '';
  request?.onCancel?.();
}

function completeUnlock(request) {
  lockRequest = null;
  lockNotice = '';
  lockErrorText = '';
  const screen = $('#lockScreen');
  if (screen) screen.hidden = true;
  setAppInert(false);
  removeSessionValue(LOCK_KEY);
  request.onSuccess?.();
  if (request.user && request.mode !== 'bio') toast(`مرحبًا، ${request.user.name}`);
}

function logout() {
  const user = currentUser();
  clearSessionHandoff();
  stopAllLocationTracking();
  closeDrawer();
  removeSessionValue(SESSION_KEY);
  removeSessionValue(ADMIN_SESSION_KEY);
  removeSessionValue(LOCK_KEY);
  usersState.currentId = '';
  saveUsers();
  applyPermissions();
  openGate('login', {
    message: user ? `تم تسجيل الخروج من حساب ${user.name} — اختر حسابك للدخول` : '',
  });
}

function lockApp() {
  const user = currentUser();
  clearSessionHandoff();
  stopAllLocationTracking();
  if (!user) {
    openGate('login');
    return;
  }
  removeSessionValue(SESSION_KEY);
  removeSessionValue(ADMIN_SESSION_KEY);
  if (!user.pinHash) {
    openGate('login', { message: 'هذا الحساب بلا رقم سري — عيّنه من الإعدادات أولًا' });
    return;
  }
  setSessionValue(LOCK_KEY, user.id);
  openGate('lock', { user });
}

function restoreLock() {
  if (document.body.classList.contains('public-mode')) return;
  const handoffUser = restoreSessionHandoff();
  if (handoffUser) {
    sync.gatePending = false;
    saveUsers();
    applyPermissions();
    return;
  }
  const admin = ensureAdminUser();
  if (!admin.pinHash && !sync.session) {
    removeSessionValue(SESSION_KEY);
    removeSessionValue(ADMIN_SESSION_KEY);
    usersState.currentId = '';
    saveUsers();
    applyPermissions();
    sync.gatePending = true;
    openGate('login', {
      message: 'هذا جهاز جديد — فعّل المزامنة السحابية أولًا لسحب الحسابات.',
    });
    return;
  }
  sync.gatePending = false;
  const sessionUser = usersState.users.find((item) => item.id === sessionValue(SESSION_KEY) && item.active);
  if (sessionUser && isAdminRecord(sessionUser)) {
    removeSessionValue(ADMIN_SESSION_KEY);
    removeSessionValue(SESSION_KEY);
    usersState.currentId = '';
    saveUsers();
    applyPermissions();
    openGate('login');
    return;
  }
  if (sessionUser) {
    usersState.currentId = sessionUser.id;
    saveUsers();
    applyPermissions();
    return;
  }

  const lockedId = sessionValue(LOCK_KEY);
  const lockedUser = usersState.users.find((item) => item.id === lockedId && item.active);
  removeSessionValue(SESSION_KEY);
  removeSessionValue(ADMIN_SESSION_KEY);
  usersState.currentId = '';
  saveUsers();
  applyPermissions();
  if (lockedUser) {
    if (isAdminRecord(lockedUser)) {
      openGate('admin', { user: ensureAdminUser(), message: 'أدخل الرقم السري الإداري للمتابعة' });
      return;
    }
    openGate('lock', { user: lockedUser });
    return;
  }
  openGate('login');
}

function forgotError(message) {
  const error = $('#forgotError');
  if (!error) return;
  error.hidden = !message;
  error.textContent = message || '';
}

let forgotPhone = { verified: false, target: null, phone: '' };

function forgotPhoneStatus(message, isError = false) {
  const status = $('#forgotPhoneStatus');
  if (!status) return;
  status.hidden = !message;
  status.textContent = message || '';
  status.classList.toggle('is-error', Boolean(message && isError));
}

function clearForgotPhoneVerification() {
  forgotPhone = { verified: false, target: null, phone: '' };
  const otp = $('#forgotOtpField');
  if (otp) otp.hidden = true;
  forgotPhoneStatus('');
}

function resetForgotPhone() {
  clearForgotPhoneVerification();
  ['#forgotPhone', '#forgotOtp'].forEach((selector) => {
    const field = $(selector);
    if (field) field.value = '';
  });
}

function forgotUserByName(username) {
  if (!username) return null;
  if (isAdminLoginName(username)) return ensureAdminUser();
  const target = normalizeArabic(username);
  return usersState.users.find((user) => !isAdminRecord(user) && user.active
    && normalizeArabic(user.name) === target) || null;
}

function maskPhone(phone) {
  const value = normalizePhone(phone);
  if (value.length < 6) return value;
  return `${value.slice(0, 4)}••••${value.slice(-3)}`;
}

async function sendForgotPhoneOtp() {
  const button = $('#forgotSendOtp');
  if (button) button.disabled = true;
  forgotError('');
  forgotPhoneStatus('');
  try {
    const username = $('#forgotUsername')?.value.trim() || '';
    if (!username) {
      forgotError('أدخل اسم المستخدم أولًا');
      return;
    }
    const target = forgotUserByName(username);
    if (!target) {
      forgotError('لا يوجد حساب محلي بهذا الاسم');
      return;
    }
    if (!target.phone) {
      forgotError('لا يوجد رقم هاتف مسجل لهذا الحساب — أضفه من إدارة المستخدمين أولًا');
      return;
    }
    const phone = normalizePhone($('#forgotPhone')?.value || '');
    if (!phoneValid(phone)) {
      forgotError('أدخل رقم هاتف دوليًا صحيحًا مثل +966501234567');
      return;
    }
    if (phone !== normalizePhone(target.phone)) {
      forgotError('رقم الهاتف لا يطابق الرقم المسجل لهذا الحساب');
      return;
    }
    forgotPhoneStatus('جارٍ إرسال رمز التحقق...');
    const sent = await phoneSendOtp(phone);
    forgotPhone = { verified: false, target, phone: sent.phone };
    const otpField = $('#forgotOtpField');
    if (otpField) otpField.hidden = false;
    forgotPhoneStatus(`تم إرسال رمز التحقق إلى ${maskPhone(sent.phone)}`);
    setTimeout(() => $('#forgotOtp')?.focus(), 60);
  } catch (error) {
    forgotPhoneStatus(error?.message || 'تعذّر إرسال رمز التحقق', true);
  } finally {
    if (button) button.disabled = false;
  }
}

async function verifyForgotPhoneOtp() {
  const button = $('#forgotVerifyOtp');
  if (button) button.disabled = true;
  forgotError('');
  try {
    if (!forgotPhone.target || !forgotPhone.phone) {
      forgotPhoneStatus('أرسل رمز التحقق أولًا', true);
      return;
    }
    const code = ($('#forgotOtp')?.value || '').trim();
    if (!/^\d{4,8}$/.test(code)) {
      forgotPhoneStatus('أدخل رمز التحقق المرسل إلى هاتفك', true);
      return;
    }
    forgotPhoneStatus('جارٍ التحقق...');
    await phoneVerifyOtp(forgotPhone.phone, code);
    forgotPhone.verified = true;
    const otpField = $('#forgotOtpField');
    if (otpField) otpField.hidden = true;
    forgotPhoneStatus(`تم التحقق من الهاتف ${maskPhone(forgotPhone.phone)} — أدخل الرقم السري الجديد`);
    setTimeout(() => $('#forgotNewPin')?.focus(), 60);
  } catch (error) {
    forgotPhone.verified = false;
    forgotPhoneStatus(error?.message || 'رمز التحقق غير صحيح', true);
  } finally {
    if (button) button.disabled = false;
  }
}

function openForgotDialog() {
  const dialog = $('#forgotDialog');
  if (!dialog) return;
  const username = $('#forgotUsername');
  if (username) username.value = $('#lockUsername')?.value.trim() || '';
  const email = $('#forgotSyncEmail');
  if (email) email.value = sync.session?.email || '';
  resetForgotPhone();
  ['#forgotRecovery', '#forgotSyncPassword', '#forgotNewPin', '#forgotNewPin2'].forEach((selector) => {
    const field = $(selector);
    if (field) field.value = '';
  });
  forgotError('');
  if (!dialog.open) dialog.showModal();
  setTimeout(() => username?.focus(), 40);
}

function closeForgotDialog() {
  const dialog = $('#forgotDialog');
  if (dialog?.open) dialog.close();
  resetForgotPhone();
}

function finishForgot(username) {
  closeForgotDialog();
  const userField = $('#lockUsername');
  if (userField) {
    userField.value = username;
    userField.focus();
  }
  const pin = $('#lockPin');
  if (pin) pin.value = '';
  toast('تم إعادة تعيين الرقم السري — سجّل الدخول بالرقم الجديد');
}

async function submitForgot(event) {
  event.preventDefault();
  const button = $('#forgotSubmit');
  if (button) button.disabled = true;
  forgotError('');
  try {
    const username = $('#forgotUsername')?.value.trim() || '';
    const recovery = $('#forgotRecovery')?.value.trim() || '';
    const email = $('#forgotSyncEmail')?.value.trim() || '';
    const password = $('#forgotSyncPassword')?.value || '';
    const next = $('#forgotNewPin')?.value.trim() || '';
    const confirm = $('#forgotNewPin2')?.value.trim() || '';
    if (!username) {
      forgotError('أدخل اسم المستخدم');
      return;
    }
    const currentTarget = forgotUserByName(username);
    const phoneVerified = Boolean(forgotPhone.verified && currentTarget
      && forgotPhone.target && forgotPhone.target.id === currentTarget.id);
    if (isAdminLoginName(username)) {
      forgotError('الرقم السري لمدير النظام مدمج في التطبيق ولا يمكن تغييره');
      return;
    }
    if (phoneVerified && forgotPhone.target) {
      const issue = userPinIssue(next);
      if (issue) {
        forgotError(issue);
        return;
      }
      if (next !== confirm) {
        forgotError('تأكيد الرقم السري لا يطابق الرقم');
        return;
      }
      const target = forgotPhone.target;
      const previous = { pinSalt: target.pinSalt, pinHash: target.pinHash, updatedAt: target.updatedAt };
      target.pinSalt = randomSalt();
      target.pinHash = await hashPin(next, target.pinSalt);
      target.updatedAt = new Date().toISOString();
      saveUsers();
      try {
        if (sync.session) await syncUpsert(SUPABASE_USERS_TABLE, [syncUserRow(target)]);
      } catch (error) {
        Object.assign(target, previous);
        saveUsers();
        throw error;
      }
      finishForgot(username);
      return;
    }
    if (!email || !password) {
      forgotError('أدخل بيانات حساب المزامنة للتحقق، أو تحقق برسالة الهاتف، أو اطلب من مدير النظام إعادة تعيين رقمك');
      return;
    }
    const issue = userPinIssue(next);
    if (issue) {
      forgotError(issue);
      return;
    }
    if (next !== confirm) {
      forgotError('تأكيد الرقم السري لا يطابق الرقم');
      return;
    }
    try {
      await syncLogin(email, password);
    } catch {
      forgotError('بيانات حساب المزامنة غير صحيحة');
      return;
    }
    const remote = await syncFindUserByName(username);
    if (!remote || !remote.active) {
      forgotError('لا يوجد مستخدم بهذا الاسم في السحابة');
      return;
    }
    const local = usersState.users.find((user) => user.id === remote.id);
    const target = local || remote;
    const previous = { pinSalt: target.pinSalt, pinHash: target.pinHash, updatedAt: target.updatedAt };
    target.pinSalt = randomSalt();
    target.pinHash = await hashPin(next, target.pinSalt);
    target.updatedAt = new Date().toISOString();
    if (!local) usersState.users.push(target);
    saveUsers();
    try {
      await syncUpsert(SUPABASE_USERS_TABLE, [syncUserRow(target)]);
    } catch (error) {
      Object.assign(target, previous);
      if (!local) usersState.users = usersState.users.filter((user) => user.id !== target.id);
      saveUsers();
      throw error;
    }
    finishForgot(username);
  } catch (error) {
    forgotError(error?.message || 'تعذر إعادة تعيين الرقم السري — حاول مرة أخرى');
  } finally {
    if (button) button.disabled = false;
  }
}

function wireUsers() {
  $('#userChip')?.addEventListener('click', () => {
    closeDrawer();
    renderUserPick();
    renderUserBioPanel();
    $('#userDialog')?.showModal();
  });

  $('#bioRegisterBtn')?.addEventListener('click', async () => {
    const user = currentUser();
    if (!user) return;
    await setupUserBio(user, {
      dialogSelector: '#userDialog',
      rerender: () => { renderUserPick(); renderUserBioPanel(); },
      change: Boolean(user.bio),
    });
  });

  $('#bioRemoveBtn')?.addEventListener('click', () => {
    const user = currentUser();
    if (!user?.bio) return;
    delete user.bio;
    saveUsers();
    renderUserPick();
    renderUserBioPanel();
    renderUserList();
    toast(`أُزيلت بصمة الدخول لـ${user.name}`);
  });

  $('#userPick')?.addEventListener('click', (event) => {
    const option = event.target.closest('[data-user]');
    if (!option) return;
    const user = usersState.users.find((item) => item.id === option.dataset.user);
    if (!user || user.id === usersState.currentId) {
      $('#userDialog')?.close();
      return;
    }
    if ($('#userPick')?.dataset.locked === '1' && !user.pinHash) {
      toast('هذا المستخدم بلا رقم سري — لا يمكن فتح الشاشة به');
      return;
    }
    $('#userDialog')?.close();
    if (user.pinHash) {
      askPin(user, 'switch', () => (isAdminRecord(user) ? finishAdminAuth(user) : startSession(user)));
      return;
    }
    switchUser(user.id);
  });

  $('#btnUsers')?.addEventListener('click', () => {
    if (!can('users')) return;
    renderUserList();
    $('#usersDialog')?.showModal();
  });

  $('#btnLock')?.addEventListener('click', () => {
    $('#userDialog')?.close();
    lockApp();
  });

  $('#btnLogout')?.addEventListener('click', logout);
  $('#btnLogoutTop')?.addEventListener('click', logout);

  $('#lockUnlock')?.addEventListener('click', submitPin);
  $('#lockPinEye')?.addEventListener('click', () => {
    const input = $('#lockPin');
    setLockPasswordVisible('#lockPin', input?.type === 'password');
  });
  $('#lockPin2Eye')?.addEventListener('click', () => {
    const input = $('#lockPin2');
    setLockPasswordVisible('#lockPin2', input?.type === 'password');
  });
  $('#lockBio')?.addEventListener('click', unlockWithBio);
  $('#lockCancel')?.addEventListener('click', cancelLock);
  ['#lockUsername', '#lockPin', '#lockPin2', '#lockPhone'].forEach((selector) => {
    $(selector)?.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        submitPin();
      }
    });
  });

  $('#lockSync')?.addEventListener('click', () => syncOpenDialog({ guest: true }));
  $('#lockLang')?.addEventListener('click', (event) => {
    event.stopPropagation();
    const menu = $('#lockLangMenu');
    if (!menu) return;
    menu.hidden = !menu.hidden;
    event.currentTarget.setAttribute('aria-expanded', String(!menu.hidden));
  });
  $('#lockLangMenu')?.addEventListener('click', (event) => {
    const option = event.target.closest('[data-lang]');
    if (!option) return;
    setLoginLanguage(option.dataset.lang);
  });
  document.addEventListener('click', (event) => {
    if (event.target.closest('#lockLang') || event.target.closest('#lockLangMenu')) return;
    const menu = $('#lockLangMenu');
    if (menu && !menu.hidden) {
      menu.hidden = true;
      $('#lockLang')?.setAttribute('aria-expanded', 'false');
    }
  });
  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') return;
    const menu = $('#lockLangMenu');
    if (menu && !menu.hidden) {
      menu.hidden = true;
      $('#lockLang')?.setAttribute('aria-expanded', 'false');
    }
  });
  $('#lockForgot')?.addEventListener('click', openForgotDialog);
  $('#lockAdmin')?.addEventListener('click', () => openGate('admin', { user: ensureAdminUser() }));
  $('#forgotCancel')?.addEventListener('click', closeForgotDialog);
  $('#forgotSendOtp')?.addEventListener('click', sendForgotPhoneOtp);
  $('#forgotVerifyOtp')?.addEventListener('click', verifyForgotPhoneOtp);
  $('#forgotOtp')?.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      verifyForgotPhoneOtp();
    }
  });
  ['#forgotUsername', '#forgotPhone'].forEach((selector) => {
    $(selector)?.addEventListener('input', () => {
      if (forgotPhone.target || forgotPhone.verified) clearForgotPhoneVerification();
    });
  });
  $('#forgotForm')?.addEventListener('submit', submitForgot);
  $('#forgotDialog')?.addEventListener('click', (event) => {
    if (event.target === event.currentTarget) closeForgotDialog();
  });
  $('#adminPinCancel')?.addEventListener('click', closeAdminPinDialog);
  $('#adminPinForm')?.addEventListener('submit', saveAdminPin);
  $('#adminPinDialog')?.addEventListener('click', (event) => {
    if (event.target === event.currentTarget) closeAdminPinDialog();
  });

  $('#totpForm')?.addEventListener('submit', (event) => {
    event.preventDefault();
    if (ensureAdminUser().totp?.secret) return;
    enableTotp();
  });
  $('#totpEnable')?.addEventListener('click', enableTotp);
  $('#totpDisable')?.addEventListener('click', disableTotp);
  $('#totpRegenerate')?.addEventListener('click', regenerateRecoveryCodes);
  $('#totpCopyRecovery')?.addEventListener('click', copyRecoveryCodes);
  $('#totpClose')?.addEventListener('click', closeTotpDialog);
  $('#totpDialog')?.addEventListener('click', (event) => {
    if (event.target === event.currentTarget) closeTotpDialog();
  });
  $('#lockTotpRecovery')?.addEventListener('click', () => {
    const request = lockRequest;
    if (request?.mode !== 'totp' || !request.user) return;
    openGate('totp', {
      user: request.user,
      recovery: true,
      emergency: Boolean(request.emergency),
      message: 'أدخل أحد رموز الاسترداد المحفوظة',
    });
  });
  $('#lockEmergencyTotp')?.addEventListener('click', () => {
    const request = lockRequest;
    if (request?.mode !== 'phoneMissing' || !request.user?.totp?.secret) return;
    openGate('totp', {
      user: request.user,
      emergency: true,
      message: 'أدخل رمز المصادقة للدخول بدون هاتف',
    });
  });
  $('#lockEmergencyRecovery')?.addEventListener('click', () => {
    const request = lockRequest;
    if (request?.mode !== 'phoneMissing' || !request.user?.totp?.secret) return;
    openGate('totp', {
      user: request.user,
      recovery: true,
      emergency: true,
      message: 'أدخل أحد رموز الاسترداد للدخول بدون هاتف',
    });
  });
  ['#lockWhatsAppRequest', '#lockWhatsAppRequestAlt'].forEach((selector) => {
    $(selector)?.addEventListener('click', () => {
      if (lockRequest?.mode !== 'otp') return;
      lockRequest.requested = true;
      renderLockScreen();
    });
  });
  $('#lockOtpResend')?.addEventListener('click', () => {
    const request = lockRequest;
    if (request?.mode !== 'otp' || !request.phone) return;
    request.code = adminTempCode();
    request.codeExpiresAt = Date.now() + ADMIN_OTP_TTL;
    request.otpAttempts = 0;
    request.requested = true;
    renderLockScreen();
    $('#lockWhatsAppSend')?.click();
  });
  $('#lockBack')?.addEventListener('click', () => openGate('login'));

  $('#lockSwitch')?.addEventListener('click', () => {
    removeSessionValue(LOCK_KEY);
    openGate('login');
  });

  $('#btnAddUser')?.addEventListener('click', () => {
    if (!canCreateUsers()) {
      toast('إنشاء الحسابات متاح لمدير النظام ومدير الأسطول فقط');
      return;
    }
    const user = normalizeUser({ id: uid(), name: `مستخدم ${usersState.users.length + 1}`, role: DEFAULT_ROLE });
    user.perms = rolePerms(DEFAULT_ROLE);
    usersState.users.push(user);
    saveUsers();
    applyPermissions();
    const card = $(`#userList .user-card[data-id="${CSS.escape(user.id)}"]`);
    card?.setAttribute('data-open', '1');
    card?.querySelector('.user-perms')?.removeAttribute('hidden');
    const nameInput = card?.querySelector('.user-name');
    nameInput?.focus();
    nameInput?.select();
  });

  $('#userList')?.addEventListener('input', (event) => {
    const card = event.target.closest('.user-card');
    const user = card && usersState.users.find((item) => item.id === card.dataset.id);
    if (!user) return;
    if (event.target.classList.contains('user-name')) {
      user.name = event.target.value.slice(0, 30);
      const avatar = card.querySelector('.user-avatar');
      if (avatar) avatar.textContent = userInitials(user.name);
      if (user.id === usersState.currentId) renderUserChip();
    }
    if (event.target.classList.contains('user-phone')) {
      user.phone = event.target.value.trim();
    }
    saveUsers();
    renderUserPick();
  });

  $('#userList')?.addEventListener('change', async (event) => {
    const card = event.target.closest('.user-card');
    const user = card && usersState.users.find((item) => item.id === card.dataset.id);
    if (!user) return;

    if (event.target.classList.contains('user-phone')) {
      const normalized = normalizePhone(event.target.value);
      if (normalized && !phoneValid(normalized)) {
        toast('أدخل رقم هاتف دوليًا صحيحًا مثل +966501234567');
        event.target.focus();
        return;
      }
      user.phone = normalized;
      event.target.value = normalized;
      saveUsers();
      return;
    }

    if (event.target.classList.contains('user-pin')) {
      if (isAdminRecord(user)) {
        event.target.value = '';
        toast('غيّر رقم مدير النظام من زر «تغيير الرقم السري» في بطاقته');
        return;
      }
      const value = event.target.value.trim();
      event.target.value = '';
      if (!value) return;
      const pinIssue = userPinIssue(value);
      if (pinIssue) {
        toast(pinIssue);
        return;
      }
      user.pinSalt = randomSalt();
      user.pinHash = await hashPin(value, user.pinSalt);
      saveUsers();
      renderUserList();
      renderUserPick();
      toast(`تم حفظ الرقم السري لـ ${user.name}`);
      return;
    }

    if (event.target.classList.contains('user-role')) {
      const next = event.target.value;
      if (isAdminRecord(user) || next === 'admin') {
        event.target.value = user.role;
        toast('دور «مدير النظام» ثابت ولا يمكن منحه أو تغييره من هنا');
        return;
      }
      if (!ROLES[next]) {
        event.target.value = user.role;
        return;
      }
      const keepAdmin = isAdminUser() ? {} : adminPermsOf(user);
      user.role = next;
      user.perms = { ...rolePerms(next), ...keepAdmin };
      saveUsers();
      applyPermissions();
      return;
    }

    if (event.target.classList.contains('user-active')) {
      if (isAdminRecord(user)) {
        event.target.checked = true;
        toast('حساب مدير النظام لا يمكن تعطيله');
        return;
      }
      if (!event.target.checked && user.id === usersState.currentId) {
        event.target.checked = true;
        toast('لا يمكن تعطيل المستخدم الحالي — بدّل المستخدم أولًا');
        return;
      }
      user.active = event.target.checked;
      saveUsers();
      applyPermissions();
      return;
    }

    const perm = event.target.dataset?.perm;
    if (perm) {
      if (isAdminRecord(user)) {
        event.target.checked = Boolean(user.perms[perm]);
        toast('صلاحيات مدير النظام ثابتة');
        return;
      }
      if (!isAdminUser() && PERMS[perm]?.group === ADMIN_GROUP) {
        event.target.checked = Boolean(user.perms[perm]);
        toast('صلاحيات الإدارة يحددها المدير فقط');
        return;
      }
      if (!event.target.checked && perm === 'users' && user.active && !activeUsersWithPerm('users', user.id)) {
        event.target.checked = true;
        toast('يجب أن يبقى مستخدم واحد يملك إدارة المستخدمين');
        return;
      }
      user.perms[perm] = event.target.checked;
      saveUsers();
      applyPermissions();
    }
  });

  $('#userList')?.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && event.target.matches('input')) {
      event.preventDefault();
      event.target.blur();
    }
  });

  $('#userList')?.addEventListener('click', async (event) => {
    const adminPin = event.target.closest('[data-act="admin-pin"]');
    if (adminPin) {
      openAdminPinDialog();
      return;
    }

    const adminTotp = event.target.closest('[data-act="admin-totp"]');
    if (adminTotp) {
      openTotpDialog();
      return;
    }

    const toggle = event.target.closest('[data-act="perm-toggle"]');
    if (toggle) {
      const card = toggle.closest('.user-card');
      const panel = card.querySelector('.user-perms');
      const open = card.dataset.open === '1';
      card.dataset.open = open ? '0' : '1';
      panel.hidden = open;
      toggle.setAttribute('aria-expanded', String(!open));
      return;
    }

    const eye = event.target.closest('[data-act="pin-eye"]');
    if (eye) {
      const input = eye.closest('.pin-box')?.querySelector('.user-pin');
      if (!input) return;
      const reveal = input.type === 'password';
      input.type = reveal ? 'text' : 'password';
      eye.classList.toggle('on', reveal);
      eye.setAttribute('aria-pressed', String(reveal));
      eye.setAttribute('aria-label', reveal ? 'إخفاء الرقم السري' : 'إظهار الرقم السري');
      return;
    }

    const clearPin = event.target.closest('[data-act="pin-clear"]');
    if (clearPin) {
      const card = clearPin.closest('.user-card');
      const user = card && usersState.users.find((item) => item.id === card.dataset.id);
      if (!user) return;
      if (isAdminRecord(user)) {
        toast('الرقم السري لمدير النظام مدمج في التطبيق ولا يمكن حذفه');
        return;
      }
      user.pinHash = '';
      user.pinSalt = '';
      delete user.bio;
      saveUsers();
      renderUserList();
      renderUserPick();
      toast(`أُزيل الرقم السري عن ${user.name}`);
      return;
    }

    const bioChange = event.target.closest('[data-act="bio-change"]');
    if (bioChange) {
      const card = bioChange.closest('.user-card');
      const user = card && usersState.users.find((item) => item.id === card.dataset.id);
      if (user) await setupUserBio(user, { dialogSelector: '#usersDialog', rerender: renderUserList, change: true });
      return;
    }

    const bioToggle = event.target.closest('[data-act="bio-toggle"]');
    if (bioToggle) {
      const card = bioToggle.closest('.user-card');
      const user = card && usersState.users.find((item) => item.id === card.dataset.id);
      if (!user) return;
      if (bioOn(user)) {
        delete user.bio;
        saveUsers();
        renderUserList();
        renderUserBioPanel();
        toast(`أُوقف الدخول بالبصمة لـ${user.name}`);
        return;
      }
      await setupUserBio(user, { dialogSelector: '#usersDialog', rerender: renderUserList });
      return;
    }

    const reset = event.target.closest('[data-act="perm-reset"]');
    if (reset) {
      const card = reset.closest('.user-card');
      const user = card && usersState.users.find((item) => item.id === card.dataset.id);
      if (!user) return;
      if (isAdminRecord(user)) {
        toast('صلاحيات مدير النظام ثابتة');
        return;
      }
      const keepAdmin = isAdminUser() ? {} : adminPermsOf(user);
      user.perms = { ...rolePerms(user.role), ...keepAdmin };
      saveUsers();
      applyPermissions();
      toast(`صلاحيات ${user.name} عادت إلى دور «${roleOf(user.role).label}»`);
      return;
    }

    const button = event.target.closest('[data-act="user-del"]');
    if (!button) return;
    const card = button.closest('.user-card');
    const user = card && usersState.users.find((item) => item.id === card.dataset.id);
    if (!user) return;
    if (isAdminRecord(user)) {
      toast('حساب مدير النظام محمي ولا يمكن حذفه');
      return;
    }
    if (!isAdminUser() && user.role === 'admin') {
      toast('حذف حساب المدير للمدير فقط');
      return;
    }
    if (usersState.users.length === 1) {
      toast('لا يمكن حذف المستخدم الوحيد');
      return;
    }
    if (user.role === 'admin' && user.active && !otherActiveAdmins(user.id)) {
      toast('يجب أن يبقى مدير نشط واحد على الأقل');
      return;
    }
    if (!confirm(`حذف المستخدم «${user.name}»؟\nتبقى السجلات كما هي مع اسمه.`)) return;
    usersState.users = usersState.users.filter((item) => item.id !== user.id);
    queueSyncDelete(SUPABASE_USERS_TABLE, user.id);
    if (usersState.currentId === user.id) {
      usersState.currentId = (usersState.users.find((item) => item.active) || usersState.users[0]).id;
      saveUsers();
      applyPermissions();
      if (state.db) await refresh();
    } else {
      saveUsers();
      applyPermissions();
    }
    toast('تم حذف المستخدم');
  });
}

async function setupUsers() {
  loadUsers();
  await migratePins();
  applyPermissions();
  wireUsers();
  restoreLock();
}

/* ---------------- PWA ---------------- */
function isStandalone() {
  return window.matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
}

function setInstallVisible(visible) {
  const standalone = isStandalone();
  const button = $('#btnInstall');
  if (button) button.hidden = standalone || !visible;
  const state = $('#installState');
  if (state) state.hidden = visible && !standalone;
}

function setupPwa() {
  let promptEvent = null;

  window.addEventListener('beforeinstallprompt', (event) => {
    event.preventDefault();
    promptEvent = event;
    setInstallVisible(true);
  });

  window.addEventListener('appinstalled', () => {
    promptEvent = null;
    setInstallVisible(false);
    toast('تم تثبيت التطبيق على جهازك');
  });

  const runInstall = async () => {
    if (promptEvent) {
      promptEvent.prompt();
      const choice = await promptEvent.userChoice.catch(() => null);
      if (choice && choice.outcome === 'accepted') setInstallVisible(false);
      promptEvent = null;
      return;
    }
    const ios = /iphone|ipad|ipod/i.test(navigator.userAgent);
    toast(ios
      ? 'من زر المشاركة ⤴ اختر «إضافة إلى الشاشة الرئيسية»'
      : 'من قائمة المتصفح ⋮ اختر «تثبيت التطبيق» أو «إضافة إلى الشاشة الرئيسية»');
  };
  $('#btnInstall')?.addEventListener('click', runInstall);

  setInstallVisible(true);
  window.matchMedia('(display-mode: standalone)').addEventListener('change', (event) => {
    if (event.matches) setInstallVisible(false);
  });

  if (!navigator.serviceWorker || !/^https?:$/.test(location.protocol)) return;
  window.addEventListener('load', async () => {
    try {
      const registration = await navigator.serviceWorker.register('./sw.js', { scope: './' });
      const hadController = Boolean(navigator.serviceWorker.controller);
      registration.addEventListener('updatefound', () => {
        const worker = registration.installing;
        if (!worker) return;
        worker.addEventListener('statechange', () => {
          if (worker.state === 'installed' && hadController) {
            toast('تم تنزيل تحديث — أعد تحميل الصفحة لتفعيله');
          }
        });
      });
    } catch (error) {
      console.warn('SW registration failed', error);
    }
  });
}

document.addEventListener('DOMContentLoaded', init);
