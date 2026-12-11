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

// Model harmonik pesisir utara Tuban (mencakup siklus harian, semi-harian, & purnama/perbani 14.77 hari)
function computeTubanHarmonicHeight(timestampMs) {
  const hours = timestampMs / 3600000;
  const days = hours / 24;
  const z0 = 1.25;
  // Modulasi spring-neap (pasang purnama vs perbani ~14.77 hari)
  const springNeap = 1 + 0.18 * Math.cos((2 * Math.PI * days) / 14.77 - 0.4);
  const diurnal = 0.56 * springNeap * Math.sin((2 * Math.PI * hours) / 24.84 - 1.1);
  const semidiurnal = 0.22 * springNeap * Math.sin((2 * Math.PI * hours) / 12.42 + 0.6);
  return Number((z0 + diurnal + semidiurnal).toFixed(2));
}

function generateTubanHarmonicRange(startMs, endMs, stepHours = 1) {
  const points = [];
  const stepMs = stepHours * 3600 * 1000;
  for (let t = startMs; t <= endMs; t += stepMs) {
    points.push({
      timestamp: t,
      height: computeTubanHarmonicHeight(t),
      isProjected: true
    });
  }
  return points;
}

// Gabungkan titik BMKG asli (biasanya 2-3 hari ke depan) dengan proyeksi harmonik sampai durasi yang diminta
function buildDurationSeries(baseData, rangeKey) {
  const now = Date.now();
  const config = {
    '1d': { pastHours: 3, futureHours: 24, stepHours: 1, label: '24 Jam (1 Hari)' },
    '7d': { pastHours: 6, futureHours: 7 * 24, stepHours: 1, label: '7 Hari (1 Minggu)' },
    '30d': { pastHours: 12, futureHours: 30 * 24, stepHours: 3, label: '30 Hari (1 Bulan)' }
  }[rangeKey] || { pastHours: 3, futureHours: 24, stepHours: 1, label: '24 Jam (1 Hari)' };

  const startMs = Math.floor((now - config.pastHours * 3600 * 1000) / (3600 * 1000)) * (3600 * 1000);
  const endMs = now + config.futureHours * 3600 * 1000;

  const rawPoints = (baseData.points || [])
    .filter(p => p.timestamp >= startMs && p.timestamp <= endMs)
    .map(p => ({ ...p, isProjected: Boolean(baseData.isFallback) }));

  if (rawPoints.length === 0) {
    return {
      ...baseData,
      range: rangeKey,
      rangeLabel: config.label,
      hasHarmonicExtension: true,
      points: generateTubanHarmonicRange(startMs, endMs, config.stepHours)
    };
  }

  const lastKnownTs = rawPoints[rawPoints.length - 1].timestamp;
  const combined = [...rawPoints];
  let hasHarmonicExtension = Boolean(baseData.isFallback);

  // Jika target akhir melebihi batas data BMKG (misalnya 1 minggu / 1 bulan), lanjutkan dengan proyeksi harmonik Tuban
  if (lastKnownTs < endMs - 3600 * 1000) {
    hasHarmonicExtension = true;
    const stepMs = config.stepHours * 3600 * 1000;
    const lastKnownHeight = rawPoints[rawPoints.length - 1].height;
    const harmonicAtBoundary = computeTubanHarmonicHeight(lastKnownTs);
    // Blending halus agar transisi dari titik terakhir BMKG ke kurva harmonik tidak patah
    const offset = lastKnownHeight - harmonicAtBoundary;

    for (let t = lastKnownTs + stepMs; t <= endMs; t += stepMs) {
      const hoursBeyond = (t - lastKnownTs) / 3600000;
      const decayWeight = Math.exp(-hoursBeyond / 12);
      const h = computeTubanHarmonicHeight(t) + offset * decayWeight;
      combined.push({
        timestamp: t,
        height: Number(h.toFixed(2)),
        isProjected: true
      });
    }
  }

  return {
    ...baseData,
    range: rangeKey,
    rangeLabel: config.label,
    hasHarmonicExtension,
    points: combined
  };
}

async function fetchBaseBMKGData(forceRefresh = false) {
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

  const diskFallback = readDiskCache();
  if (diskFallback) {
    memoryCache = diskFallback;
    lastMemoryFetchTime = now;
    return memoryCache;
  }

  const start = Date.now() - 12 * 3600 * 1000;
  const end = Date.now() + 31 * 24 * 3600 * 1000;
  memoryCache = {
    source: 'Model Harmonik Pesisir Tuban (Referensi Pelabuhan Bulu)',
    sourceUrl: null,
    isFallback: true,
    isCachedDisk: false,
    updatedAt: new Date().toISOString(),
    points: generateTubanHarmonicRange(start, end, 1),
    weatherMeta: {
      windSpeed: '8 - 14 knot',
      waveHeight: '0.5 - 1.0 m',
      condition: 'Mode Harmonik'
    }
  };
  saveDiskCache(memoryCache);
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
      for (const item of node) walk(item, inheritedDate);
      return;
    }
    if (typeof node === 'object') {
      const currentDate = node.tanggal || node.tgl || node.date || inheritedDate || '';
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
        if (node[k] !== undefined && node[k] !== null && String(node[k]).trim() !== '') {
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
          points.push({ timestamp: ts, height: Number(rawTide.toFixed(2)) });
        }
      }

      for (const val of Object.values(node)) {
        if (typeof val === 'object' && val !== null) walk(val, currentDate);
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

app.get('/api/tide', async (req, res) => {
  try {
    const force = req.query.force === '1';
    const range = ['1d', '7d', '30d'].includes(req.query.range) ? req.query.range : '1d';
    const baseData = await fetchBaseBMKGData(force);
    const seriesData = buildDurationSeries(baseData, range);
    res.json({ ok: true, ...seriesData });
  } catch (error) {
    res.status(500).json({ ok: false, message: error.message });
  }
});

app.get('/api/debug-bmkg', async (req, res) => {
  await fetchBaseBMKGData(true);
  res.json({
    activeSource: memoryCache?.source,
    isFallback: memoryCache?.isFallback,
    isCachedDisk: memoryCache?.isCachedDisk || false,
    cacheFileExists: fs.existsSync(CACHE_FILE),
    endpointsChecked: lastDebugReport
  });
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`🌊 Monitoring Pasut Intake PLTU Tanjung Awar-Awar aktif di http://localhost:${PORT}`);
});