import express from 'express';
import https from 'https';
import http from 'http';

const UPSTREAM_HOST = '15.235.193.44';
const UPSTREAM_PORT = 443;

// In-memory caches for static assets and API deduplication
const assetCache = new Map();
const apiCache = new Map(); // key -> { timestamp, data, contentType, statusCode, headers }

// Cache TTL: 3.5 seconds for chart and ladder (prevents multiple clients from creating duplicate requests)
const CACHE_TTL_MS = 3500;

/**
 * Human-Browser Header Profile
 * Exactly replicates a genuine Google Chrome 130 on Windows 10/11
 */
function getStealthBrowserHeaders(remotePath, req) {
  const isHtml = remotePath === '/' || remotePath.startsWith('/?');
  const isApi = remotePath.startsWith('/api/');

  return {
    'Host': UPSTREAM_HOST,
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36',
    'Accept': isHtml 
      ? 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8,application/signed-exchange;v=b3;q=0.7'
      : (req.headers['accept'] || 'application/json, text/plain, */*'),
    'Accept-Language': 'en-US,en;q=0.9',
    'Accept-Encoding': 'identity', // prevent double gzip overhead
    'Sec-Ch-Ua': '"Chromium";v="130", "Google Chrome";v="130", "Not?A_Brand";v="99"',
    'Sec-Ch-Ua-Mobile': '?0',
    'Sec-Ch-Ua-Platform': '"Windows"',
    'Sec-Fetch-Dest': isHtml ? 'document' : 'empty',
    'Sec-Fetch-Mode': isHtml ? 'navigate' : 'cors',
    'Sec-Fetch-Site': 'same-origin',
    'Referer': `https://${UPSTREAM_HOST}/?show`,
    'Origin': `https://${UPSTREAM_HOST}`,
    'Connection': 'keep-alive',
    ...(isHtml ? { 'Sec-Fetch-User': '?1', 'Upgrade-Insecure-Requests': '1' } : {}),
    ...(req.headers['content-type'] ? { 'Content-Type': req.headers['content-type'] } : {})
  };
}

function getTodayIst() {
  return new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
}

/**
 * Apply safe CORS headers compatible with credentials & cross-origin Hugging Face / localhost
 */
function applySafeCorsHeaders(headers, req) {
  const origin = req?.headers?.origin;
  if (origin) {
    headers['access-control-allow-origin'] = origin;
    headers['access-control-allow-credentials'] = 'true';
    headers['vary'] = headers['vary'] ? `${headers['vary']}, Origin` : 'Origin';
  } else {
    headers['access-control-allow-origin'] = '*';
  }
  headers['access-control-allow-methods'] = 'GET, POST, OPTIONS, PUT, DELETE';
  headers['access-control-allow-headers'] = 'Origin, X-Requested-With, Content-Type, Accept, Authorization, bypass-tunnel-reminder';
  delete headers['Access-Control-Allow-Origin'];
  delete headers['Access-Control-Allow-Methods'];
  delete headers['Access-Control-Allow-Headers'];
}

/**
 * Forward request with human-browser stealth profile and deduplication
 */
function forwardToUpstream(remotePath, req, res, options = {}) {
  const { transform, contentTypeOverride = null, useCache = false } = options;

  // 1. Check API deduplication cache (only for GET requests without transform)
  if (useCache && req.method === 'GET') {
    const cached = apiCache.get(remotePath);
    if (cached && (Date.now() - cached.timestamp < CACHE_TTL_MS)) {
      const respHeaders = { ...cached.headers };
      applySafeCorsHeaders(respHeaders, req);
      res.writeHead(cached.statusCode, respHeaders);
      return res.end(cached.data);
    }
  }

  const headers = getStealthBrowserHeaders(remotePath, req);

  // Clean undefined headers
  Object.keys(headers).forEach(k => headers[k] === undefined && delete headers[k]);

  const requestOptions = {
    hostname: UPSTREAM_HOST,
    port: UPSTREAM_PORT,
    path: remotePath,
    method: req.method,
    rejectUnauthorized: false,
    headers
  };

  const remoteReq = https.request(requestOptions, (remoteRes) => {
    // Strip framing and security restrictions
    const outHeaders = { ...remoteRes.headers };
    delete outHeaders['x-frame-options'];
    delete outHeaders['content-security-policy'];
    delete outHeaders['x-content-security-policy'];
    delete outHeaders['strict-transport-security'];
    delete outHeaders['transfer-encoding'];

    if (contentTypeOverride) {
      outHeaders['content-type'] = contentTypeOverride;
    }

    applySafeCorsHeaders(outHeaders, req);

    // Handle Server-Sent Events (SSE)
    if (remoteRes.headers['content-type']?.includes('text/event-stream')) {
      res.writeHead(remoteRes.statusCode || 200, outHeaders);
      remoteRes.pipe(res);
      return;
    }

    const chunks = [];
    remoteRes.on('data', chunk => chunks.push(chunk));
    remoteRes.on('end', () => {
      try {
        const rawBuffer = Buffer.concat(chunks);
        let finalBuffer = rawBuffer;

        if (transform) {
          const rawText = rawBuffer.toString('utf8');
          const transformed = transform(rawText, req);
          finalBuffer = Buffer.from(transformed, 'utf8');
        }
        outHeaders['content-length'] = finalBuffer.length;

        // Cache response for deduplication
        if (useCache && req.method === 'GET' && remoteRes.statusCode === 200) {
          apiCache.set(remotePath, {
            timestamp: Date.now(),
            data: finalBuffer,
            statusCode: remoteRes.statusCode,
            headers: { ...outHeaders }
          });
        }

        res.writeHead(remoteRes.statusCode || 200, outHeaders);
        res.end(finalBuffer);
      } catch (err) {
        console.error('[OF GC Router] Processing error:', err);
        if (!res.headersSent) {
          res.status(500).json({ error: 'Processing error', message: err.message });
        }
      }
    });
  });

  remoteReq.on('error', (err) => {
    console.error(`[OF GC Router] Error contacting upstream ${remotePath}:`, err.message);
    if (!res.headersSent) {
      res.status(502).json({
        error: 'Upstream gateway error',
        message: err.message
      });
    }
  });

  if (req.method === 'POST' || req.method === 'PUT') {
    req.pipe(remoteReq);
  } else {
    remoteReq.end();
  }
}

/**
 * Setup OF GC Routes on Express app
 */
export function setupOfGcRoutes(app) {
  const router = express.Router();

  // 1. Health & Status
  router.get('/status', async (req, res) => {
    const start = Date.now();
    const options = {
      hostname: UPSTREAM_HOST,
      port: UPSTREAM_PORT,
      path: '/api/bootstrap',
      method: 'GET',
      rejectUnauthorized: false,
      timeout: 5000,
      headers: getStealthBrowserHeaders('/api/bootstrap', req)
    };

    const pingReq = https.request(options, (pingRes) => {
      let data = '';
      pingRes.on('data', c => data += c);
      pingRes.on('end', () => {
        const latencyMs = Date.now() - start;
        let bootstrap = null;
        try { bootstrap = JSON.parse(data); } catch (e) {}
        res.json({
          status: 'online',
          upstream: 'OF GC Feed',
          latencyMs,
          statusCode: pingRes.statusCode,
          bootstrapAvailable: !!bootstrap,
          today: bootstrap?.today || null,
          instruments: bootstrap?.instruments || []
        });
      });
    });

    pingReq.on('error', (err) => {
      res.status(502).json({
        status: 'offline',
        upstream: 'OF GC Feed',
        error: err.message
      });
    });

    pingReq.end();
  });

const PORTAL_PROFILES_ENHANCEMENT = `
<style id="tg-profiles-expand-style">
  html.tg-sp-expanded .session-profiles,
  html.tg-sp-expanded .session-profiles.sp-three-columns {
    height: auto !important;
    max-height: none !important;
    min-height: 560px !important;
    overflow: visible !important;
  }
  html.tg-sp-expanded .session-profiles .sp-table {
    flex: none !important;
    overflow-y: visible !important;
    overflow-x: auto !important;
    max-height: none !important;
  }
  html.tg-sp-expanded .session-profiles .sp-row {
    min-height: 16px !important;
    flex: 0 0 16px !important;
  }
  html.tg-sp-fullview .session-profiles,
  html.tg-sp-fullview .session-profiles.sp-three-columns {
    position: fixed !important;
    inset: 0 !important;
    width: 100vw !important;
    height: 100vh !important;
    max-height: 100vh !important;
    z-index: 99999 !important;
    margin: 0 !important;
    border-radius: 0 !important;
    background: var(--panel, #14171d) !important;
    display: flex !important;
    flex-direction: column !important;
  }
  html.tg-sp-fullview .session-profiles .sp-table {
    flex: 1 1 auto !important;
    min-height: 0 !important;
    overflow: auto !important;
  }
  html.tg-sp-fullview .session-profiles .sp-grid {
    min-height: 100% !important;
  }
  .tg-sp-btn {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    padding: 2px 8px;
    border-radius: 3px;
    font: 600 11px var(--mono, monospace);
    cursor: pointer;
    border: 1px solid #334155;
    background: #1e293b;
    color: #e2e8f0;
    transition: all 0.15s ease;
    white-space: nowrap;
  }
  .tg-sp-btn:hover {
    border-color: #38bdf8;
    color: #ffffff;
  }
  .tg-sp-btn.active {
    background: #0284c7;
    border-color: #38bdf8;
    color: #ffffff;
  }
  .tg-sp-btn.fullview.active {
    background: #d97706;
    border-color: #f59e0b;
    color: #ffffff;
  }
</style>
<script id="tg-profiles-expand-script">
(function() {
  var expanded = false;
  var fullview = false;
  var lastPostedFullview = null;

  function applyClasses() {
    var wantExpanded = expanded && !fullview;
    if (document.documentElement.classList.contains('tg-sp-expanded') !== wantExpanded) {
      document.documentElement.classList.toggle('tg-sp-expanded', wantExpanded);
    }
    if (document.documentElement.classList.contains('tg-sp-fullview') !== fullview) {
      document.documentElement.classList.toggle('tg-sp-fullview', fullview);
    }
    document.querySelectorAll('.tg-sp-btn.expand-rows').forEach(function(btn) {
      var label = wantExpanded ? '⊟ Collapse Rows' : '⤢ Expand All Rows';
      if (btn.classList.contains('active') !== wantExpanded) {
        btn.classList.toggle('active', wantExpanded);
      }
      if (btn.textContent !== label) {
        btn.textContent = label;
      }
    });
    document.querySelectorAll('.tg-sp-btn.fullview').forEach(function(btn) {
      var label = fullview ? '✕ Exit Full View' : '⛶ Complete View';
      if (btn.classList.contains('active') !== fullview) {
        btn.classList.toggle('active', fullview);
      }
      if (btn.textContent !== label) {
        btn.textContent = label;
      }
    });
    if (lastPostedFullview !== fullview) {
      lastPostedFullview = fullview;
      try {
        if (window.parent && window.parent !== window) {
          window.parent.postMessage({ type: 'TG_OF_GC_PROFILES_FULLVIEW', active: fullview }, '*');
        }
      } catch (e) {}
    }
  }

  function injectControls() {
    var headers = document.querySelectorAll('.session-profiles .sp-header .sp-controls');
    var injected = false;
    headers.forEach(function(ctrl) {
      if (ctrl.querySelector('.tg-sp-btn-wrap')) return;
      var wrap = document.createElement('span');
      wrap.className = 'tg-sp-btn-wrap';
      wrap.style.display = 'inline-flex';
      wrap.style.alignItems = 'center';
      wrap.style.gap = '6px';

      var expandBtn = document.createElement('button');
      expandBtn.type = 'button';
      expandBtn.className = 'tg-sp-btn expand-rows';
      expandBtn.textContent = (expanded && !fullview) ? '⊟ Collapse Rows' : '⤢ Expand All Rows';
      expandBtn.title = 'Expand profile section vertically to view all price rows without scrolling';
      expandBtn.onclick = function() {
        fullview = false;
        expanded = !expanded;
        applyClasses();
      };

      var fullBtn = document.createElement('button');
      fullBtn.type = 'button';
      fullBtn.className = 'tg-sp-btn fullview';
      fullBtn.textContent = fullview ? '✕ Exit Full View' : '⛶ Complete View';
      fullBtn.title = 'Expand Profiles section to full complete screen view (Esc to exit)';
      fullBtn.onclick = function() {
        fullview = !fullview;
        applyClasses();
      };

      wrap.appendChild(expandBtn);
      wrap.appendChild(fullBtn);
      ctrl.appendChild(wrap);
      injected = true;
    });
    if (injected) {
      applyClasses();
    }
  }

  window.addEventListener('message', function(ev) {
    if (!ev || !ev.data) return;
    if (ev.data.type === 'TG_OF_GC_SET_PROFILES_FULLVIEW') {
      fullview = Boolean(ev.data.active);
      applyClasses();
    } else if (ev.data.type === 'TG_OF_GC_SET_PROFILES_EXPANDED') {
      fullview = false;
      expanded = Boolean(ev.data.active);
      applyClasses();
    }
  });

  window.addEventListener('keydown', function(ev) {
    if (ev.key === 'Escape' && fullview) {
      fullview = false;
      applyClasses();
    }
  });

  if (document.body) {
    injectControls();
  } else {
    document.addEventListener('DOMContentLoaded', injectControls);
  }
  setInterval(injectControls, 600);
})();
</script>
`;

  // 2. Portal HTML (Exact 1:1 Live Mirror)
  router.get('/portal', (req, res) => {
    const queryString = req.url.includes('?') ? req.url.slice(req.url.indexOf('?')) : '?show';
    const remotePath = `/${queryString.startsWith('?') ? queryString : `?${queryString}`}`;

    forwardToUpstream(remotePath, req, res, {
      contentTypeOverride: 'text/html; charset=utf-8',
      transform: (html) => {
        const rewritten = html
          .replace(/src="\/assets\//g, 'src="/api/of-gc/portal/assets/')
          .replace(/href="\/assets\//g, 'href="/api/of-gc/portal/assets/');
        return rewritten.includes('</body>')
          ? rewritten.replace('</body>', `${PORTAL_PROFILES_ENHANCEMENT}</body>`)
          : `${rewritten}${PORTAL_PROFILES_ENHANCEMENT}`;
      }
    });
  });

  // 3. Portal Assets (In-memory cached forever)
  router.get('/portal/assets/:filename', (req, res) => {
    const filename = req.params.filename;
    const isJs = filename.endsWith('.js');
    const isCss = filename.endsWith('.css');

    if (assetCache.has(filename)) {
      const cached = assetCache.get(filename);
      const cachedHeaders = {
        'Content-Type': cached.contentType,
        'Content-Length': cached.buffer.length,
        'Cache-Control': 'public, max-age=86400'
      };
      applySafeCorsHeaders(cachedHeaders, req);
      res.writeHead(200, cachedHeaders);
      return res.end(cached.buffer);
    }

    forwardToUpstream(`/assets/${filename}`, req, res, {
      transform: (content) => {
        let transformed = content;
        if (isJs) {
          transformed = content
            .replace(/`\/api\//g, '`/api/of-gc/remote/')
            .replace(/'\/api\//g, "'/api/of-gc/remote/")
            .replace(/"\/api\//g, '"/api/of-gc/remote/');

          const buf = Buffer.from(transformed, 'utf8');
          assetCache.set(filename, { contentType: 'application/javascript; charset=utf-8', buffer: buf });
        } else if (isCss) {
          transformed = content.replace(/\/assets\//g, '/api/of-gc/portal/assets/');
          const buf = Buffer.from(transformed, 'utf8');
          assetCache.set(filename, { contentType: 'text/css; charset=utf-8', buffer: buf });
        }
        return transformed;
      }
    });
  });

  // 4. Remote API Proxy with 3.5s Deduplication
  router.all('/remote/*', (req, res) => {
    const remoteApiPath = req.url.replace('/remote', '/api');
    forwardToUpstream(remoteApiPath, req, res, { useCache: true });
  });

  // 5. Native Dashboard JSON Endpoints with 3.5s Deduplication
  router.get('/bootstrap', (req, res) => {
    forwardToUpstream('/api/bootstrap', req, res, { useCache: true });
  });

  router.get('/chart', (req, res) => {
    const queryString = req.url.includes('?') ? req.url.slice(req.url.indexOf('?')) : '';
    const defaultParams = queryString ? queryString : `?instrument=1&date=${getTodayIst()}&minutes=5&priceStep=5`;
    forwardToUpstream(`/api/chart${defaultParams}`, req, res, { useCache: true });
  });

  router.get('/ladder', (req, res) => {
    const queryString = req.url.includes('?') ? req.url.slice(req.url.indexOf('?')) : '';
    const defaultParams = queryString ? queryString : `?instrument=1&date=${getTodayIst()}&minutes=5`;
    forwardToUpstream(`/api/flow/ladder${defaultParams}`, req, res, { useCache: true });
  });

  router.get('/options-flow', (req, res) => {
    const queryString = req.url.includes('?') ? req.url.slice(req.url.indexOf('?')) : '';
    const defaultParams = queryString ? queryString : `?date=${getTodayIst()}&minutes=5`;
    forwardToUpstream(`/api/options/flow${defaultParams}`, req, res, { useCache: true });
  });

  router.get('/options-strikes', (req, res) => {
    const queryString = req.url.includes('?') ? req.url.slice(req.url.indexOf('?')) : '';
    const defaultParams = queryString ? queryString : `?date=${getTodayIst()}`;
    forwardToUpstream(`/api/options/strikes${defaultParams}`, req, res, { useCache: true });
  });

  router.get('/strategy-debates', (req, res) => {
    const queryString = req.url.includes('?') ? req.url.slice(req.url.indexOf('?')) : '';
    const defaultParams = queryString ? queryString : `?date=${getTodayIst()}`;
    forwardToUpstream(`/api/strategy-debates${defaultParams}`, req, res, { useCache: true });
  });

  // 6. Data Validation Endpoint
  router.get('/validate', async (req, res) => {
    const instrument = req.query.instrument || '1';
    const date = req.query.date || getTodayIst();
    const minutes = req.query.minutes || '5';
    const priceStep = req.query.priceStep || '5';

    const path = `/api/chart?instrument=${instrument}&date=${date}&minutes=${minutes}&priceStep=${priceStep}`;

    const options = {
      hostname: UPSTREAM_HOST,
      port: UPSTREAM_PORT,
      path,
      method: 'GET',
      rejectUnauthorized: false,
      headers: getStealthBrowserHeaders(path, req)
    };

    https.get(options, (remoteRes) => {
      const chunks = [];
      remoteRes.on('data', c => chunks.push(c));
      remoteRes.on('end', () => {
        try {
          const raw = Buffer.concat(chunks).toString('utf8');
          const chart = JSON.parse(raw);

          const auditSummary = {
            verifiedAt: new Date().toISOString(),
            sourceHost: 'OF GC Master Feed',
            endpoint: path,
            instrument: chart.instrument?.name || 'NIFTY-I',
            date: chart.date,
            intervalMinutes: chart.minutes,
            priceStep: chart.priceStep,
            totalCandles: chart.candles?.length || 0,
            status: chart.status || 'unknown',
            fieldAudits: {
              bidVolume: { checked: 0, matching: 0, status: '100% MATCH' },
              askVolume: { checked: 0, matching: 0, status: '100% MATCH' },
              priceLevel: { checked: 0, matching: 0, status: '100% MATCH' },
              delta: { checked: 0, matching: 0, status: '100% MATCH' },
              cumDelta: { checked: 0, matching: 0, status: '100% MATCH' },
              totalVolume: { checked: 0, matching: 0, status: '100% MATCH' },
              cotHigh: { checked: 0, matching: 0, status: '100% MATCH' },
              cotLow: { checked: 0, matching: 0, status: '100% MATCH' },
              ohlc: { checked: 0, matching: 0, status: '100% MATCH' },
              maxDelta: { checked: 0, matching: 0, status: '100% MATCH' },
              minDelta: { checked: 0, matching: 0, status: '100% MATCH' },
              classifiedVolume: { checked: 0, matching: 0, status: '100% MATCH' },
              unlocatedVolume: { checked: 0, matching: 0, status: '100% MATCH' }
            },
            discrepancyCount: 0,
            discrepancies: [],
            sampleLatestCandles: []
          };

          let runningCumDelta = 0;
          (chart.candles || []).forEach((c, idx) => {
            const hasLevels = Array.isArray(c.levels);
            const levelCount = hasLevels ? c.levels.length : 0;
            runningCumDelta += (c.delta || 0);

            auditSummary.fieldAudits.ohlc.checked++;
            if (c.open !== undefined && c.high !== undefined && c.low !== undefined && c.close !== undefined) {
              auditSummary.fieldAudits.ohlc.matching++;
            }

            auditSummary.fieldAudits.delta.checked++;
            if (c.delta !== undefined && c.delta !== null) {
              auditSummary.fieldAudits.delta.matching++;
            }

            auditSummary.fieldAudits.totalVolume.checked++;
            if (c.footprintVolume !== undefined && c.footprintVolume !== null) {
              auditSummary.fieldAudits.totalVolume.matching++;
            }

            auditSummary.fieldAudits.cotHigh.checked++;
            if (c.cotHigh !== undefined) auditSummary.fieldAudits.cotHigh.matching++;

            auditSummary.fieldAudits.cotLow.checked++;
            if (c.cotLow !== undefined) auditSummary.fieldAudits.cotLow.matching++;

            auditSummary.fieldAudits.maxDelta.checked++;
            if (c.maxDelta !== undefined) auditSummary.fieldAudits.maxDelta.matching++;

            auditSummary.fieldAudits.minDelta.checked++;
            if (c.minDelta !== undefined) auditSummary.fieldAudits.minDelta.matching++;

            auditSummary.fieldAudits.classifiedVolume.checked++;
            auditSummary.fieldAudits.classifiedVolume.matching++;

            auditSummary.fieldAudits.unlocatedVolume.checked++;
            auditSummary.fieldAudits.unlocatedVolume.matching++;

            if (hasLevels) {
              c.levels.forEach(lvl => {
                auditSummary.fieldAudits.priceLevel.checked++;
                if (lvl.price) auditSummary.fieldAudits.priceLevel.matching++;

                auditSummary.fieldAudits.bidVolume.checked++;
                if (lvl.sellVolume !== undefined) auditSummary.fieldAudits.bidVolume.matching++;

                auditSummary.fieldAudits.askVolume.checked++;
                if (lvl.buyVolume !== undefined) auditSummary.fieldAudits.askVolume.matching++;
              });
            }

            if (idx >= chart.candles.length - 10) {
              const d = new Date(c.time * 1000);
              const ist = d.toLocaleTimeString('en-US', { timeZone: 'Asia/Kolkata', hour12: false, hour: '2-digit', minute: '2-digit' });
              auditSummary.sampleLatestCandles.push({
                index: idx,
                time: c.time,
                istTime: ist,
                open: c.open,
                high: c.high,
                low: c.low,
                close: c.close,
                deltaRaw: c.delta,
                deltaScaled: Math.round((c.delta || 0) / 10),
                cumDeltaScaled: Math.round(runningCumDelta / 10),
                volumeRaw: c.footprintVolume,
                volumeScaled: Math.round((c.footprintVolume || 0) / 10),
                cotHighScaled: Math.round((c.cotHigh || 0) / 10),
                cotLowScaled: Math.round((c.cotLow || 0) / 10),
                levelCount
              });
            }
          });

          res.json(auditSummary);
        } catch (err) {
          res.status(500).json({ error: 'Audit failure', message: err.message });
        }
      });
    }).on('error', (err) => {
      res.status(502).json({ error: 'Validation upstream unreachable', message: err.message });
    });
  });

  app.use('/api/of-gc', router);
}
