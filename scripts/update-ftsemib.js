const fs = require("fs");

const CHART_BASE = "https://grafici.borsaitaliana.it";
const HISTORY_FILE = "ftsemib-history.json";
const SNAPSHOT_FILE = "ftsemib-latest.json";
const BOOTSTRAP_BARS = 80;
const INCREMENTAL_BARS = 2;

const catalog = JSON.parse(fs.readFileSync("ftsemib-constituents.json", "utf8"));
function symbolFor(name) {
  const alias = { "Eni": "ENI", "Enel": "ENEL" };
  return alias[name] || name.toUpperCase().normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "").replace(/[^A-Z0-9]+/g, "_").replace(/^_|_$/g, "");
}
const INSTRUMENTS = catalog.instruments.map(x => ({
  symbol: symbolFor(x.name), name: x.name, isin: x.isin, exch: x.exchange
}));
if (INSTRUMENTS.length !== 40 ||
    new Set(INSTRUMENTS.map(x => x.symbol)).size !== 40 ||
    new Set(INSTRUMENTS.map(x => x.isin)).size !== 40 ||
    INSTRUMENTS.some(x => !/^[A-Z]{2}[A-Z0-9]{10}$/.test(x.isin) || x.exch !== "XMIL")) {
  throw new Error("Invalid 40-stock FTSE MIB catalog; refusing production update");
}
function romeDateTime() {
  return new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Rome",
    year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", hour12: false }).format(new Date());
}
function isCompletedBar(b) {
  const now = romeDateTime();
  const date = now.slice(0, 10);
  // During market hours the official chart can expose an incomplete daily candle.
  return b.date < date || (b.date === date && now.slice(11, 16) >= "18:30");
}


function round(v, d = 6) {
  return v == null || Number.isNaN(Number(v)) ? null : Number(Number(v).toFixed(d));
}

function sma(values, p) {
  const out = new Array(values.length).fill(null);
  let sum = 0;
  for (let i = 0; i < values.length; i++) {
    sum += values[i];
    if (i >= p) sum -= values[i - p];
    if (i >= p - 1) out[i] = sum / p;
  }
  return out;
}

function ema(values, p) {
  const out = new Array(values.length).fill(null);
  if (values.length < p) return out;
  let seed = 0;
  for (let i = 0; i < p; i++) seed += values[i];
  let e = seed / p;
  out[p - 1] = e;
  const k = 2 / (p + 1);
  for (let i = p; i < values.length; i++) {
    e = (values[i] - e) * k + e;
    out[i] = e;
  }
  return out;
}

function decorate(bars) {
  const sorted = [...bars].sort((a, b) => a.timestamp - b.timestamp);
  const closes = sorted.map((x) => x.close);
  const e10 = ema(closes, 10);
  const s20 = sma(closes, 20);
  const s50 = sma(closes, 50);
  return sorted.map((b, i) => ({
    ...b,
    ema10: round(e10[i]),
    sma20: round(s20[i]),
    sma50: round(s50[i])
  }));
}

function mergeBars(oldBars, newBars) {
  const m = new Map();
  for (const b of [...oldBars, ...newBars]) {
    if (b && b.date) m.set(b.date, b);
  }
  return [...m.values()].sort((a, b) => a.timestamp - b.timestamp);
}

function attr(html, name) {
  const lower = html.toLowerCase();
  const needle = name.toLowerCase() + "=";
  const pos = lower.indexOf(needle);
  if (pos < 0) return null;

  let i = pos + needle.length;
  while (html[i] === " " || html[i] === "\t" || html[i] === "\n") i++;

  const quote = html[i];
  if (quote !== '"' && quote !== "'") return null;
  const end = html.indexOf(quote, i + 1);
  if (end < 0) return null;
  return html.slice(i + 1, end);
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function fetchText(url, headers = {}) {
  let lastError;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try { return await fetchTextOnce(url, headers); }
    catch (e) {
      lastError = e;
      if (e.retryable === false || attempt === 3) throw e;
      console.warn(`Borsa Italiana request attempt ${attempt}/3 failed: ${e.message}; cause: ${e.cause?.code || e.cause?.message || "n/a"}`);
      await sleep(1000 * 2 ** (attempt - 1));
    }
  }
  throw lastError;
}

async function fetchTextOnce(url, headers = {}) {
  const res = await fetch(url, {
    headers: {
      "User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/154 Safari/537.36",
      "Accept-Language": "it-IT,it;q=0.9,en;q=0.8",
      ...headers
    },
    redirect: "follow",
    signal: AbortSignal.timeout(15000)
  });
  const text = await res.text();
  if (!res.ok) {
    const error = new Error(`Borsa Italiana HTTP ${res.status} for ${url}: ${text.slice(0, 220)}`);
    error.retryable = [408, 425, 429].includes(res.status) || res.status >= 500;
    throw error;
  }
  return { text, res };
}

async function getChartConfig(cfg) {
  const page = `${CHART_BASE}/interactive-chart/${cfg.isin}-${cfg.exch}?lang=it`;
  const { text } = await fetchText(page, { Accept: "text/html,application/xhtml+xml" });

  const token = attr(text, "token");
  const apiUrl = attr(text, "url") || `${CHART_BASE}/api/`;
  const code = attr(text, "code") || cfg.isin;
  const exch = attr(text, "exchcode") || cfg.exch;

  if (!token) throw new Error(`Chart token not found for ${cfg.symbol}`);
  return { token, apiUrl, code, exch };
}

function joinUrl(base, path) {
  return base.replace(/\/+$/, "") + "/" + path.replace(/^\/+/, "");
}

function parseDate(dt) {
  const s = String(dt || "");
  if (!/^\d{8}$/.test(s)) return null;
  const y = Number(s.slice(0, 4));
  const m = Number(s.slice(4, 6));
  const d = Number(s.slice(6, 8));
  const timestamp = Date.UTC(y, m - 1, d);
  return {
    timestamp,
    date: `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}`
  };
}

function parseHistoryRow(row) {
  const d = parseDate(row?.dt);
  if (!d) return null;
  const open = Number(row?.openPx);
  const high = Number(row?.highPx);
  const low = Number(row?.lowPx);
  const close = Number(row?.closePx);
  if (![open, high, low, close].every(Number.isFinite)) return null;
  return {
    timestamp: d.timestamp,
    date: d.date,
    open,
    high,
    low,
    close
  };
}

async function fetchHistory(cfg, period) {
  const chart = await getChartConfig(cfg);
  const path = `instruments/${chart.code},${chart.exch},ISIN/history/period`;
  const url = joinUrl(chart.apiUrl, path) + `?period=${encodeURIComponent(period)}`;

  let lastErr = null;
  for (const authorization of [chart.token, `Bearer ${chart.token}`]) {
    try {
      const { text, res } = await fetchText(url, {
        Accept: "application/json",
        Authorization: authorization
      });
      const json = JSON.parse(text);
      const hist = json.history || json;
      const rows = Array.isArray(hist.historyDt) ? hist.historyDt : [];
      const bars = rows.map(parseHistoryRow).filter(Boolean);
      if (!bars.length) throw new Error(`No valid history rows for ${cfg.symbol}`);
      return { bars, status: res.status };
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr || new Error(`History request failed for ${cfg.symbol}`);
}

function romeNowIso() {
  return new Intl.DateTimeFormat("sv-SE", {
    timeZone: "Europe/Rome",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false
  }).format(new Date()).replace(" ", "T");
}

(async () => {
  const requestedMode = String(process.env.FTSEMIB_REFRESH_MODE || "auto").toLowerCase();
  if (!["auto", "incremental", "full"].includes(requestedMode)) {
    throw new Error(`Invalid FTSEMIB_REFRESH_MODE: ${requestedMode}`);
  }

  const history = fs.existsSync(HISTORY_FILE)
    ? JSON.parse(fs.readFileSync(HISTORY_FILE, "utf8"))
    : { instruments: {} };
  if (!history.instruments) history.instruments = {};
  // Keep the operational history aligned with the current constituent catalog.
  const active = new Map(INSTRUMENTS.map(x => [x.symbol, x.isin]));
  for (const [symbol, entry] of Object.entries(history.instruments)) {
    if (!active.has(symbol) || active.get(symbol) !== entry.isin) {
      console.log("Removing obsolete operational history: " + symbol);
      delete history.instruments[symbol];
    }
  }


  const output = {
    ok: true,
    generatedAtUtc: new Date().toISOString(),
    generatedAtEuropeRome: romeNowIso(),
    timeframe: "1d",
    source: "Borsa Italiana official chart API",
    indicators: ["EMA10", "SMA20", "SMA50"],
    requestedMode,
    instruments: {},
    errors: {},
    expectedInstruments: INSTRUMENTS.length
  };

  // Freeze the target session for the entire run. Weekday rule is fail-closed
  // on exchange holidays until a verified exchange calendar is integrated.
  const now = romeDateTime();
  const target = new Date(now.slice(0,10) + "T12:00:00Z");
  if (now.slice(11,16) < "18:30") target.setUTCDate(target.getUTCDate()-1);
  while ([0,6].includes(target.getUTCDay())) target.setUTCDate(target.getUTCDate()-1);
  const expected = target.toISOString().slice(0,10);
  console.log("Expected completed session: " + expected);
  for (let pass = 1; pass <= 2; pass++) {
    const pending = INSTRUMENTS.filter(cfg => !output.instruments[cfg.symbol]);
    if (!pending.length) break;
    if (pass === 2) { console.warn("Retrying failed symbols: " + pending.map(x => x.symbol).join(", ")); await sleep(5000); }
    for (const cfg of pending) {
    try {
      const old = history.instruments[cfg.symbol]?.bars || [];
      const hasBase = old.length >= 50;
      const doFull = requestedMode === "full" || !hasBase;
      const period = doFull ? "6M" : "1M";
      const got = await fetchHistory(cfg, period);
      got.bars = got.bars.filter(isCompletedBar);
      // A wider request can recover a stale monthly response.
      if (!doFull) {
        const newest = bars => bars.reduce((v,b) => b.date > v ? b.date : v, "");
        if (newest(got.bars) < expected) {
          console.warn(cfg.symbol + ": monthly data stale (" + newest(got.bars) + "); trying 6M");
          try {
            const wider = await fetchHistory(cfg, "6M");
            wider.bars = wider.bars.filter(isCompletedBar);
            if (newest(wider.bars) >= newest(got.bars)) got.bars = mergeBars(got.bars, wider.bars);
          } catch (e) { console.warn(cfg.symbol + ": wider request failed: " + e.message); }
        }
      }

      if (doFull && got.bars.length < BOOTSTRAP_BARS) {
        throw new Error(`Only ${got.bars.length} daily bars returned for ${cfg.symbol}; need at least ${BOOTSTRAP_BARS}`);
      }
      if (!doFull && got.bars.length < INCREMENTAL_BARS) {
        throw new Error(`Only ${got.bars.length} daily bars returned for incremental ${cfg.symbol}`);
      }

      // Merge the entire returned monthly window to repair missed sessions.
      // Sort explicitly; never assume the provider returns chronological rows.
      got.bars.sort((a,b) => a.timestamp - b.timestamp);
      const selected = doFull
        ? got.bars.slice(-BOOTSTRAP_BARS)
        : got.bars;

      const merged = decorate(mergeBars(old, selected));
      if (!merged.length) throw new Error(`No completed bars stored for ${cfg.symbol}`);
      if (merged.at(-1).date !== expected) throw new Error(`Stale or unexpected session for ${cfg.symbol}: ${merged.at(-1).date}; expected ${expected}`);
      if (!merged.slice(-30).every(b => ["open","high","low","close","ema10","sma20","sma50"].every(k => Number.isFinite(b[k])) ) || merged.length < 30) throw new Error(`Incomplete OHLC/indicators for ${cfg.symbol}`);
      history.instruments[cfg.symbol] = {
        name: cfg.name,
        isin: cfg.isin,
        exchange: cfg.exch,
        source: "Borsa Italiana official chart API",
        bars: merged
      };

      const latest = merged.at(-1) || null;
      const previous = merged.at(-2) || null;
      output.instruments[cfg.symbol] = {
        name: cfg.name,
        isin: cfg.isin,
        exchange: cfg.exch,
        barsStored: merged.length,
        mode: doFull ? (hasBase ? "full-refresh" : "bootstrap") : "incremental",
        requestedMode,
        sourcePeriod: period,
        sourceBarsReceived: got.bars.length,
        barsMergedFromFetch: selected.length,
        latestCompleted: latest,
        previousCompleted: previous,
        indicators: latest
          ? { ema10: latest.ema10, sma20: latest.sma20, sma50: latest.sma50 }
          : null
      };
      delete output.errors[cfg.symbol];
    } catch (e) {
      output.errors[cfg.symbol] = (e instanceof Error ? e.message : String(e)) + (e.cause ? `; cause: ${e.cause.code || e.cause.message}` : "");
      console.warn(`${cfg.symbol} pass ${pass}: ${output.errors[cfg.symbol]}`);
    }
    }
  }

  output.completedInstruments = Object.keys(output.instruments).length;
  output.failedInstruments = Object.keys(output.errors).length;
  output.ok = output.completedInstruments === 40 && output.failedInstruments === 0;
  if (!output.ok) {
    console.error(JSON.stringify({expected, completed: output.completedInstruments, errors: output.errors}, null, 2));
    process.exitCode = 1;
    return;
  }
  fs.writeFileSync(HISTORY_FILE, JSON.stringify(history, null, 2) + "\n");
  fs.writeFileSync(SNAPSHOT_FILE, JSON.stringify(output, null, 2) + "\n");

  console.log(JSON.stringify({
    ok: output.ok,
    requestedMode,
    instruments: output.instruments,
    errors: output.errors
  }, null, 2));

  if (!output.ok) process.exitCode = 1;
})().catch((e) => {
  console.error(e.stack || e.message);
  process.exit(1);
});
