// Rebuilds the full locations JSON from scratch on every trigger, rather than tracking
// which item changed. This is the logic that eventually moves into the GCP cloud function
// (cloud-functions/location-sync) - kept as a standalone module so it can be lifted as-is.
const axios = require('axios');
const { updateLocationsView } = require('./zesty-view-commit');

const REQUIRED_ENV = [
  'LOCATIONS_ENDPOINT_PATH',
  'LOCATIONS_LIVE_DOMAIN',
  'LOCATIONS_PREVIEW_DOMAIN',
  'DEV_TOKEN',
  'INSTANCE_ZUID',
  'LOCATIONS_VIEW_ZUID',
  'LOCATIONS_VIEW_DEV_ZUID',
];
const RETRYABLE_STATUS_CODES = [502, 503, 504];
// Safety cap so a source that ignores skip/limit (or keeps returning full pages) can't loop forever.
const MAX_PAGES = 100;

// Read on every call so the values in effect are whatever the runtime currently provides.
// The source endpoint holds ~3500 items, too many to render in one request, so it is fetched
// in pages of `pageSize` items (skip/limit query params). Each page gets its own timeout and
// transient gateway timeouts (502/503/504) from Varnish/nginx are retried per page. The
// propagation delay avoids racing the CDN cache purge on publish events.
function getConfig() {
  return {
    endpointPath: process.env.LOCATIONS_ENDPOINT_PATH,
    liveDomain: process.env.LOCATIONS_LIVE_DOMAIN,
    previewDomain: process.env.LOCATIONS_PREVIEW_DOMAIN,
    debounceMs: Number(process.env.REBUILD_DEBOUNCE_MS) || 45000,
    pageSize: Math.max(1, Math.floor(Number(process.env.LOCATIONS_PAGE_SIZE)) || 250),
    fetchTimeoutMs: Number(process.env.LOCATIONS_FETCH_TIMEOUT_MS) || 60000,
    fetchMaxRetries: Number(process.env.LOCATIONS_FETCH_MAX_RETRIES) || 3,
    fetchRetryDelayMs: Number(process.env.LOCATIONS_FETCH_RETRY_DELAY_MS) || 15000,
    publishPropagationDelayMs: Number(process.env.PUBLISH_PROPAGATION_DELAY_MS) || 5000,
    minCount: Math.max(1, Number(process.env.LOCATIONS_MIN_COUNT) || 1),
  };
}

// In-memory run state for the current process (deploy is single-instance, concurrency 1).
// `inFlight` is the run currently executing (at most one at a time). `queued` is the single
// coalesced publish follow-up waiting for it to settle - every publish/delete/unpublish that
// arrives mid-run shares it, so a burst collapses into one extra run instead of being dropped.
let lastRunAt = 0;
let inFlight = null;
let queued = null;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isRetryableError(err) {
  if (err.code === 'ECONNABORTED' || err.code === 'ETIMEDOUT') return true;
  return Boolean(err.response && RETRYABLE_STATUS_CODES.includes(err.response.status));
}

function assertRequiredEnv() {
  const missing = REQUIRED_ENV.filter((key) => !String(process.env[key] || '').trim());
  if (!missing.length) return;
  throw new Error(`missing required env vars: ${missing.join(', ')}`);
}

// Joins domain and path with exactly one `/` (tolerating a trailing `/` on the domain and
// leading `/`s on the path), then appends `extraParams` with `?` or `&` depending on whether
// the path already carries a query string (e.g. `zpw`, `_bypassError`).
function buildUrl(domain, path, extraParams = {}) {
  const base = `${String(domain || '').replace(/\/+$/, '')}/${String(path || '').replace(/^\/+/, '')}`;
  const query = Object.entries(extraParams)
    .filter(([, value]) => value !== undefined && value !== null)
    .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`)
    .join('&');
  if (!query) return base;
  let separator = '?';
  if (base.includes('?')) separator = /[?&]$/.test(base) ? '' : '&';
  return `${base}${separator}${query}`;
}

// Strips anything URL- or credential-like from an error message before it's logged: absolute
// and protocol-relative (`//host/...`) URLs, `Bearer <token>` values, and `zpw=<value>`, which
// is removed entirely so no log line ever contains `zpw=`.
function safeMessage(err) {
  return String((err && err.message) || err)
    .replace(/[a-z][a-z0-9+.-]*:\/\/\S+/gi, '[url]')
    .replace(/(^|[^\w:/])\/\/[^\s/]\S*/g, '$1[url]')
    .replace(/\bBearer\s+\S+/gi, 'Bearer [redacted]')
    .replace(/zpw=[^&\s]*/gi, '[redacted]');
}

// Drops repeated items by `zuid`, keeping the first occurrence, so an item that shifted across a
// page boundary mid-run isn't written twice. Items without a `zuid` are always kept.
function dedupeByZuid(items) {
  const seen = new Set();
  const unique = items.filter((item) => {
    const zuid = item && item.zuid;
    if (zuid === undefined || zuid === null || zuid === '') return true;
    if (seen.has(zuid)) return false;
    seen.add(zuid);
    return true;
  });
  return { locations: unique, duplicates: items.length - unique.length };
}

// Unique query param per request so the CDN can't answer with a stale cached copy.
function withCacheBuster(url) {
  let separator = '?';
  if (url.includes('?')) separator = /[?&]$/.test(url) ? '' : '&';
  return `${url}${separator}_cb=${Date.now()}`;
}

function describePayload(data) {
  if (Array.isArray(data)) return `array of ${data.length}`;
  if (typeof data === 'string') return `string starting ${JSON.stringify(data.slice(0, 80))}`;
  return data === null ? 'null' : typeof data;
}

function assertValidPayload(data, minCount) {
  if (Array.isArray(data) && data.length >= minCount) return;
  throw new Error(`invalid payload: expected an array of at least ${minCount} item(s), got ${describePayload(data)}`);
}

// Fetches one page, retrying on gateway timeouts (502/503/504) and request timeouts. Each
// attempt gets a fresh cache-buster. No auth header: it's a public website URL (preview access
// comes from the zpw query in the path).
async function fetchPage(pageUrl, config) {
  const maxRetries = config.fetchMaxRetries;
  for (let attempt = 1; attempt <= maxRetries; attempt += 1) {
    try {
      const { data } = await axios.get(withCacheBuster(pageUrl), {
        timeout: config.fetchTimeoutMs,
        headers: { 'Content-Type': 'application/json' },
      });
      return data;
    } catch (err) {
      if (!isRetryableError(err) || attempt === maxRetries) throw err;
      await sleep(config.fetchRetryDelayMs * attempt);
    }
  }
  throw new Error('fetch failed: no attempts made');
}

// Fetches the full locations JSON page by page, from the live domain for publish/delete,
// preview otherwise. Stops at the first page shorter than `pageSize`, then dedupes the joined
// pages by `zuid` (the source is sorted by zuid, but an item published or deleted mid-run can
// still shift one across a page boundary). Any page that still fails after its retries (or isn't
// an array) fails the whole fetch; the error carries `pageIndex`.
async function fetchLocations(action, config) {
  const domain = action === 'update' ? config.previewDomain : config.liveDomain;
  const { pageSize } = config;
  const locations = [];

  for (let pageIndex = 0; pageIndex < MAX_PAGES; pageIndex += 1) {
    const pageUrl = buildUrl(domain, config.endpointPath, { skip: pageIndex * pageSize, limit: pageSize });
    try {
      const data = await fetchPage(pageUrl, config);
      if (!Array.isArray(data)) assertValidPayload(data, config.minCount);
      if (data.length > pageSize) {
        throw new Error(`page returned ${data.length} items for limit ${pageSize}; source ignores paging`);
      }
      locations.push(...data);
      if (data.length < pageSize) return { ...dedupeByZuid(locations), pages: pageIndex + 1 };
    } catch (err) {
      if (err && typeof err === 'object' && err.pageIndex === undefined) err.pageIndex = pageIndex;
      throw err;
    }
  }
  throw Object.assign(new Error(`page cap of ${MAX_PAGES} reached without a short page`), { pageIndex: MAX_PAGES - 1 });
}

// Waits out the propagation delay, fetches the source data, and writes it to the Zesty view.
async function runRebuild(publish, action) {
  assertRequiredEnv();
  const config = getConfig();
  if (config.publishPropagationDelayMs > 0) {
    await sleep(config.publishPropagationDelayMs);
  }
  const { locations, pages, duplicates } = await fetchLocations(action, config);
  assertValidPayload(locations, config.minCount);
  await updateLocationsView(locations, { publish });
  console.log(JSON.stringify({
    severity: 'INFO', event: 'locations_rebuilt', action, count: locations.length, pages, duplicates, publish,
  }));
}

// Starts a run and, once it settles (success or failure), starts the queued publish follow-up
// if one was requested meanwhile. The returned promise never rejects. Only the (sanitized) error
// message is printed: axios errors carry the request config (Authorization header, zpw in the URL).
// `page` is the 0-based index of the page that failed, or null if the failure wasn't a page fetch.
function startRun(publish, action) {
  lastRunAt = Date.now();
  const run = runRebuild(publish, action)
    .catch((err) => {
      const page = err && Number.isInteger(err.pageIndex) ? err.pageIndex : null;
      console.error(JSON.stringify({
        severity: 'ERROR', event: 'locations_rebuild_failed', action, page, message: safeMessage(err),
      }));
    })
    .then(() => {
      inFlight = null;
      if (queued) {
        const next = queued;
        queued = null;
        startRun(true, 'publish').then(next.resolve);
      }
    });
  inFlight = run;
  return run;
}

// Entry point called on webhook deliveries. Live-affecting triggers (publish/delete/unpublish,
// i.e. `publish` = true) are never debounced: they run now, or - if a run is in flight - are
// coalesced into one publish follow-up that starts after it settles. Updates are debounced and
// skipped while a run is in flight, since only the draft is affected.
function triggerRebuild(publish = true, action = 'update') {
  if (publish) {
    if (!inFlight) return startRun(true, action);
    if (!queued) {
      let resolve;
      const promise = new Promise((r) => { resolve = r; });
      queued = { promise, resolve, actions: [] };
    }
    queued.actions.push(action);
    return queued.promise;
  }

  if (inFlight) return inFlight;

  const { debounceMs } = getConfig();
  const msSinceLastRun = Date.now() - lastRunAt;
  if (msSinceLastRun < debounceMs) {
    return Promise.resolve({ skipped: true });
  }

  return startRun(false, action);
}

module.exports = { triggerRebuild, buildUrl, safeMessage };
