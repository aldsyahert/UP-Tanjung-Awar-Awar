const express = require('express');
const fs = require('fs');
const path = require('path');

const app = express();
const PORT = process.env.PORT || 3000;

app.use(express.static(path.join(__dirname, 'public')));

const CACHE_DIR = path.join(__dirname, 'cache');
const CACHE_FILE = path.join(CACHE_DIR, 'bmkg-bulu-tuban.json');
const MEMORY_CACHE_TTL_MS = 10 * 60 * 1000;
const DISK_CACHE_MAX_AGE_MS = 24 * 60 * 60 * 1000;

let memoryCache = null;
let lastMemoryFetchTime = 0;
let lastDebugReport = [];

const BMKG_ENDPOINTS = [
  {
    name: 'Marine2026 Pelabuhan Bulu Tuban (JSON)',
    url: 'https://maritim.bmkg.go.id/marine2026-data/pelabuhan_slug/pelabuhan-perikanan-bulu-tuban.json'
  },
  {
    name: 'Dataweb BMKG Pelabuhan Bulu Tuban (JSON)',
    url: 'https://dataweb.bmkg.go.id/maritim/fisp/pelabuhan-perikanan-bulu-tuban.json'
  },
  {
    name: 'Dataweb BMKG Perairan Tuban (JSON)',
    url: 'https://dataweb.bmkg.go.id/maritim/fisp/perairan-tuban.json'
  },
  {
    name: 'BMKG Digital Forecast Maritim Tuban (XML)',
    url: 'https://data.bmkg.go.id/DataMKG/MEWS/DigitalForecast/DigitalForecast-JawaTimur.xml'
  }
];

function ensureCacheDir() {
  if (!fs.existsSync(CACHE_DIR)) {
    fs.mkdirSync(CACHE_DIR, { recursive: true });
  }
}

function saveDiskCache(payload) {
  try {
    ensureCacheDir();
    const diskPayload = {
      savedAt: new Date().toISOString(),
      savedAtMs: Date.now(),
      data: payload
    };
    fs.writeFileSync(CACHE_FILE, JSON.stringify(diskPayload, null, 2), 'utf8');
  } catch (err) {
    console.warn('[Disk Cache Warning] Gagal menyimpan cache BMKG:', err.message);
  }
}

function readDiskCache() {
  try {
    if (!fs.existsSync(CACHE_FILE)) return null;
    const raw = fs.readFileSync(CACHE_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed?.data?.points || !Array.isArray(parsed.data.points) || parsed.data.points.length < 3) {
      return null;
    }

    const savedMs = parsed.savedAtMs || Date.parse(parsed.savedAt || '') || 0;
    const ageMs = Date.now() - savedMs;
    if (ageMs > DISK_CACHE_MAX_AGE_MS) {
      return null;
    }

    const lastPointTs = parsed.data.points[parsed.data.points.length - 1]?.timestamp || 0;
    // Masih berguna jika ada data ke depan atau masih dalam rentang 6 jam terakhir
    if (lastPointTs < Date.now() - 6 * 3600 * 1000) {
      return null;
    }

    return {
      ...parsed.data,
      source: `${parsed.data.source} [Cache Lokal: ${formatShortWIB(savedMs)}]`,
      isFallback: false,
      isCachedDisk: true,
      cachedAt: parsed.savedAt
    };
  } catch (err) {
    console.warn('[Disk Cache Warning] Gagal membaca cache BMKG:', err.message);
    return null;
  }
}

function formatShortWIB(ts) {
  return new Date(ts).toLocaleString('id-ID', {
    timeZone: 'Asia/Jakarta',
    day: '2-digit',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false
  }) + ' WIB';
}

async function fetchBMKGTideData(forceRefresh = false) {
  const now = Date.now();
  if (!forceRefresh && memoryCache && (now - lastMemoryFetchTime) < MEMORY_CACHE_TTL_MS) {
    return memoryCache;
  }

  const debugReport = [];

  for (const ep of BMKG_ENDPOINTS) {
    const entry = {
      name: ep.name,
      url: ep.url,
      status: null,
      pointsFound: 0,
      error: null
    };

    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 9000);

      const response = await fetch(ep.url, {
        signal: controller.signal,
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
          'Accept': 'application/json, text/plain, */*',
          'Referer': 'https://maritim.bmkg.go.id/'
        }
      });
      clearTimeout(timeout);

      entry.status = response.status;
      if (!response.ok) {
        entry.error = `HTTP ${response.status}`;
        debugReport.push(entry);
        continue;
      }

      const rawText = await response.text();
      let parsed = null;

      try {
        const jsonObj = JSON.parse(rawText);
        parsed = extractPointsFromJSON(jsonObj);
      } catch {
        parsed = extractPointsFromXML(rawText);
      }

      if (parsed && parsed.points.length >= 3) {
        entry.pointsFound = parsed.points.length;
        debugReport.push(entry);
        lastDebugReport = debugReport;

        const livePayload = {
          source: `BMKG Asli — ${ep.name}`,
          sourceUrl: ep.url,
          isFallback: false,
          isCachedDisk: false,
          updatedAt: new Date().toISOString(),
          points: parsed.points,
          weatherMeta: parsed.weatherMeta
        };

        saveDiskCache(livePayload);
        memoryCache = livePayload;
        lastMemoryFetchTime = now;
        return memoryCache;
      } else {
        entry.error = 'Respon diterima, tetapi field pasang surut tidak ditemukan/kosong';
      }
    } catch (err) {
      entry.error = err.cause?.code || err.message || 'Gagal terhubung';
    }

    debugReport.push(entry);
  }

  lastDebugReport = debugReport;

  // 1. Cek cache BMKG terakhir di disk lokal bila live fetch gagal
  const diskFallback = readDiskCache();
  if (diskFallback) {
    memoryCache = diskFallback;
    lastMemoryFetchTime = now;
    return memoryCache;
  }

  // 2. Fallback model harmonik pesisir utara Tuban bila live & cache tidak tersedia
  const fallbackPoints = generateTubanHarmonicFallback();
  memoryCache = {
    source: 'Model Harmonik Cadangan (Referensi Pelabuhan Bulu Tuban)',
    sourceUrl: null,
    isFallback: true,
    isCachedDisk: false,
    updatedAt: new Date().toISOString(),
    points: fallbackPoints,
    weatherMeta: {
      windSpeed: '8 - 14 knot',
      waveHeight: '0.5 - 1.0 m',
      condition: 'Mode Cadangan'
    }
  };
  lastMemoryFetchTime = now;
  return memoryCache;
}

function extractPointsFromJSON(root) {
  const points = [];
  const seenTimestamps = new Set();
  const weatherMeta = { windSpeed: '-', waveHeight: '-', condition: '-' };

  const tideKeys = [
    'tide', 'tide_height', 'pasang_surut', 'pasut', 'water_level',
    'tinggi_pasut', 'tinggi_air', 'height', 'level', 'wl'
  ];
  const timeKeys = [
    'valid_from', 'datetime', 'date_time', 'waktu', 'time', 'tgl',
    'tanggal', 'timestamp', 'forecast_time', 'jam'
  ];

  function walk(node, inheritedDate = '') {
    if (!node) return;

    if (Array.isArray(node)) {
      for (const item of node) {
        walk(item, inheritedDate);
      }
      return;
    }

    if (typeof node === 'object') {
      const currentDate =
        node.tanggal || node.tgl || node.date || inheritedDate || '';

      let rawTime = null;
      for (const k of timeKeys) {
        if (node[k] !== undefined && node[k] !== null && String(node[k]).trim() !== '') {
          rawTime = String(node[k]).trim();
          break;
        }
      }

      if (rawTime && /^\d{1,2}:?\d{2}(:\d{2})?$/.test(rawTime) && currentDate) {
        const cleanJam = rawTime.includes(':')
          ? rawTime
          : `${rawTime.slice(0, 2)}:${rawTime.slice(2, 4)}`;
        rawTime = `${currentDate} ${cleanJam}`;
      }

      let rawTide = null;
      for (const k of tideKeys) {
        if (node[k] !== undefined && node[k] !== null && node[k] !== '') {
          const val = parseFloat(String(node[k]).replace(',', '.').replace(/[^0-9.-]/g, ''));
          if (!isNaN(val) && Math.abs(val) <= 10) {
            rawTide = val;
            break;
          }
        }
      }

      if (rawTime && rawTide !== null) {
        const ts = parseFlexibleDate(rawTime);
        if (!isNaN(ts) && !seenTimestamps.has(ts)) {
          seenTimestamps.add(ts);
          points.push({
            timestamp: ts,
            height: Number(rawTide.toFixed(2))
          });
        }
      }

      for (const val of Object.values(node)) {
        if (typeof val === 'object' && val !== null) {
          walk(val, currentDate);
        }
      }
    }
  }

  walk(root);
  points.sort((a, b) => a.timestamp - b.timestamp);
  return { points, weatherMeta };
}

function extractPointsFromXML(xmlText) {
  const points = [];
  const weatherMeta = { windSpeed: '-', waveHeight: '-', condition: '-' };

  const tubanMatch = xmlText.match(/<area[^>]*description="[^"]*Tuban[^"]*"[\s\S]*?<\/area>/i);
  const scope = tubanMatch ? tubanMatch[0] : xmlText;

  const paramMatch = scope.match(/<parameter[^>]*id="(?:tide|pasut|pasang_surut|wl)[^"]*"[\s\S]*?<\/parameter>/i);
  if (!paramMatch) return { points, weatherMeta };

  const timerangeRegex = /<timerange[^>]*datetime="([^"]+)"[^>]*>[\s\S]*?<value[^>]*>([^<]+)<\/value>[\s\S]*?<\/timerange>/gi;
  let match;
  while ((match = timerangeRegex.exec(paramMatch[0])) !== null) {
    const ts = parseFlexibleDate(match[1]);
    const h = parseFloat(match[2]);
    if (!isNaN(ts) && !isNaN(h)) {
      points.push({ timestamp: ts, height: Number(h.toFixed(2)) });
    }
  }

  points.sort((a, b) => a.timestamp - b.timestamp);
  return { points, weatherMeta };
}

function parseFlexibleDate(str) {
  if (/^\d{10,13}$/.test(str)) {
    const n = Number(str);
    return str.length === 10 ? n * 1000 : n;
  }
  if (/^\d{12}$/.test(str)) {
    const y = str.slice(0, 4);
    const m = str.slice(4, 6);
    const d = str.slice(6, 8);
    const hh = str.slice(8, 10);
    const mm = str.slice(10, 12);
    return Date.parse(`${y}-${m}-${d}T${hh}:${mm}:00Z`);
  }
  const normalized = str.includes('T') ? str : str.replace(' ', 'T');
  const hasTz = /Z|[+-]\d{2}:?\d{2}$/.test(normalized);
  return Date.parse(hasTz ? normalized : `${normalized}Z`);
}

function generateTubanHarmonicFallback() {
  const points = [];
  const start = Date.now() - 6 * 3600 * 1000;
  const end = Date.now() + 42 * 3600 * 1000;

  for (let t = start; t <= end; t += 3600 * 1000) {
    const hours = t / 3600000;
    const z0 = 1.25;
    const diurnal = 0.58 * Math.sin((2 * Math.PI * hours) / 24.8 - 1.1);
    const semidiurnal = 0.22 * Math.sin((2 * Math.PI * hours) / 12.42 + 0.6);
    const height = Number((z0 + diurnal + semidiurnal).toFixed(2));
    points.push({ timestamp: t, height });
  }
  return points;
}

app.get('/api/tide', async (req, res) => {
  try {
    const force = req.query.force === '1';
    const data = await fetchBMKGTideData(force);
    res.json({ ok: true, ...data });
  } catch (error) {
    res.status(500).json({ ok: false, message: error.message });
  }
});

app.get('/api/debug-bmkg', async (req, res) => {
  await fetchBMKGTideData(true);
  res.json({
    activeSource: memoryCache?.source,
    isFallback: memoryCache?.isFallback,
    isCachedDisk: memoryCache?.isCachedDisk || false,
    cacheFileExists: fs.existsSync(CACHE_FILE),
    endpointsChecked: lastDebugReport
  });
});

app.listen(PORT, () => {
  console.log(`==========================================================`);
  console.log(`🌊 Monitoring Pasut Intake PLTU Tanjung Awar-Awar aktif!`);
  console.log(`🌐 Dashboard : http://localhost:${PORT}`);
  console.log(`🔎 Cek BMKG  : http://localhost:${PORT}/api/debug-bmkg`);
  console.log(`💾 Cache Dir : ${CACHE_DIR}`);
  console.log(`==========================================================`);
});