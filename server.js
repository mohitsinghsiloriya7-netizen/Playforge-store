
const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = process.env.PORT || 3000;
const OWNER_KEY = process.env.OWNER_KEY || 'playforge-owner-secret';
const DATA_FILE = path.join(__dirname, 'server-data.json');

const RATE_LIMIT_WINDOW_MS = 60 * 1000;
const RATE_LIMIT_MAX = 60;
const rateLimitMap = new Map();

function defaultState() {
  return {
    ownerVault: 0,
    creators: {},
    usedPaymentRefs: [],
    ads: [],
    logs: []
  };
}

function loadState() {
  try {
    if (!fs.existsSync(DATA_FILE)) {
      const init = defaultState();
      fs.writeFileSync(DATA_FILE, JSON.stringify(init, null, 2));
      return init;
    }
    const raw = fs.readFileSync(DATA_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    return { ...defaultState(), ...parsed };
  } catch (err) {
    console.error('Failed to load state:', err.message);
    return defaultState();
  }
}

let state = loadState();

function saveState() {
  try {
    fs.writeFileSync(DATA_FILE, JSON.stringify(state, null, 2));
  } catch (err) {
    console.error('Failed to save state:', err.message);
  }
}

function sendJson(res, statusCode, payload) {
  res.writeHead(statusCode, {
    'Content-Type': 'application/json',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, x-owner-key'
  });
  res.end(JSON.stringify(payload));
}

function checkRateLimit(req) {
  const ip = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || 'unknown').toString();
  const now = Date.now();
  const entry = rateLimitMap.get(ip);

  if (!entry || now - entry.start > RATE_LIMIT_WINDOW_MS) {
    rateLimitMap.set(ip, { start: now, count: 1 });
    return true;
  }
  entry.count += 1;
  if (entry.count > RATE_LIMIT_MAX) {
    return false;
  }
  return true;
}

function isOwner(req) {
  const key = req.headers['x-owner-key'];
  return typeof key === 'string' && key === OWNER_KEY;
}

function pruneExpiredAds() {
  const now = Date.now();
  const before = state.ads.length;
  state.ads = state.ads.filter((ad) => ad.expiresAt > now);
  if (state.ads.length !== before) {
    saveState();
  }
}

function parseBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk.toString();
      if (body.length > 1e6) {
        reject(new Error('Payload too large'));
        req.destroy();
      }
    });
    req.on('end', () => {
      if (!body) return resolve({});
      try {
        resolve(JSON.parse(body));
      } catch (e) {
        reject(new Error('Invalid JSON'));
      }
    });
    req.on('error', reject);
  });
}

const server = http.createServer(async (req, res) => {
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, x-owner-key'
    });
    return res.end();
  }

  if (!checkRateLimit(req)) {
    return sendJson(res, 429, { error: 'Too many requests. Please slow down.' });
  }

  pruneExpiredAds();

  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const pathname = url.pathname;

  if (req.method === 'GET' && pathname === '/health') {
    return sendJson(res, 200, {
      status: 'ok',
      activeAds: state.ads.length,
      ownerVault: Number(state.ownerVault.toFixed(2))
    });
  }

  if (req.method === 'GET' && pathname === '/ads') {
    const placement = url.searchParams.get('placement');
    const filtered = placement
      ? state.ads.filter((a) => a.placement === placement)
      : state.ads;
    return sendJson(res, 200, { ads: filtered });
  }

  if (req.method === 'POST' && pathname === '/ads/create') {
    try {
      const data = await parseBody(req);
      const {
        title,
        placement = 'website',
        creatorId = 'default-creator',
        amount = 0,
        durationDays = 7,
        paymentRef
      } = data;

      const numericAmount = Number(amount);
      const numericDays = Number(durationDays);

      if (!title || typeof title !== 'string' || title.trim().length < 2) {
        return sendJson(res, 400, { error: 'Valid ad title is required.' });
      }
      if (!['website', 'in-game'].includes(placement)) {
        return sendJson(res, 400, { error: 'Placement must be "website" or "in-game".' });
      }
      if (!Number.isFinite(numericAmount) || numericAmount <= 0) {
        return sendJson(res, 400, { error: 'Amount must be greater than 0.' });
      }
      if (!Number.isFinite(numericDays) || numericDays <= 0 || numericDays > 365) {
        return sendJson(res, 400, { error: 'durationDays must be between 1 and 365.' });
      }
      if (!paymentRef || typeof paymentRef !== 'string' || paymentRef.trim().length < 5) {
        return sendJson(res, 400, { error: 'Valid paymentRef is required.' });
      }

      const cleanRef = paymentRef.trim();
      if (state.usedPaymentRefs.includes(cleanRef)) {
        return sendJson(res, 409, { error: 'Duplicate paymentRef already used.' });
      }

      let ownerShare = 0;
      let creatorShare = 0;

      if (placement === 'website') {
        ownerShare = numericAmount;
        creatorShare = 0;
      } else {
        ownerShare = Number((numericAmount * 0.6).toFixed(2));
        creatorShare = Number((numericAmount * 0.4).toFixed(2));
      }

      state.ownerVault = Number((state.ownerVault + ownerShare).toFixed(2));
      if (creatorShare > 0) {
        const cleanCreator = String(creatorId).trim() || 'default-creator';
        state.creators[cleanCreator] = Number(
          ((state.creators[cleanCreator] || 0) + creatorShare).toFixed(2)
        );
      }

      state.usedPaymentRefs.push(cleanRef);

      const now = Date.now();
      const newAd = {
        id: `ad_${now}_${Math.random().toString(36).slice(2, 7)}`,
        title: title.trim(),
        placement,
        creatorId: String(creatorId).trim() || 'default-creator',
        amount: numericAmount,
        ownerShare,
        creatorShare,
        durationDays: numericDays,
        createdAt: now,
        expiresAt: now + numericDays * 24 * 60 * 60 * 1000,
        paymentRef: cleanRef
      };

      state.ads.push(newAd);
      state.logs.unshift({
        time: new Date(now).toISOString(),
        event: 'AD_CREATED',
        adId: newAd.id,
        placement,
        amount: numericAmount,
        ownerShare,
        creatorShare
      });
      state.logs = state.logs.slice(0, 200);

      saveState();
      return sendJson(res, 201, { message: 'Ad activated', ad: newAd });
    } catch (err) {
      return sendJson(res, 400, { error: err.message || 'Invalid request body' });
    }
  }

  if (req.method === 'GET' && pathname === '/owner/summary') {
    if (!isOwner(req)) {
      return sendJson(res, 401, { error: 'Unauthorized: invalid x-owner-key' });
    }
    return sendJson(res, 200, {
      ownerVault: Number(state.ownerVault.toFixed(2)),
      creators: state.creators,
      activeAdsCount: state.ads.length,
      recentLogs: state.logs.slice(0, 25)
    });
  }

  return sendJson(res, 404, { error: 'Route not found' });
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`PlayForge Upgraded Control Server running on port ${PORT}`);
});


