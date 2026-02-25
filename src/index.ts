import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { SignJWT, importPKCS8, importJWK } from 'jose';

// ══════════════════════════════════════════════════════════════════════
// ECHO CRYPTO TRADER v2.0.0 — Multi-Pair Autonomous Trading Worker
// Strategy: Grid + Momentum + Swarm Brain Intelligence
// Pairs: BTC-USDC, ETH-USDC, SOL-USDC, DOGE-USDC, LINK-USDC, AVAX-USDC
// Auth: Coinbase CDP JWT (EdDSA Ed25519)
// Cron: Every 2 minutes — scan all pairs, analyze, trade
// ══════════════════════════════════════════════════════════════════════

interface Env {
  DB: D1Database;
  CACHE: KVNamespace;
  COINBASE_API_KEY: string;
  COINBASE_PRIVATE_KEY: string;
  ECHO_API_KEY: string;
}

type Candle = { start: string; low: string; high: string; open: string; close: string; volume: string };
type OrderSide = 'BUY' | 'SELL';

// ─── Trading Pairs Config ────────────────────────────────────────────
interface PairConfig {
  product_id: string;
  symbol: string;         // BTC, ETH, SOL, etc.
  min_order_usd: number;  // Coinbase minimum
  max_position_pct: number; // Max % of portfolio in this asset
  grid_spacing: number;   // Grid spacing %
  size_decimals: number;  // Base size decimal precision for orders
  enabled: boolean;
}

const TRADING_PAIRS: PairConfig[] = [
  { product_id: 'BTC-USDC', symbol: 'BTC', min_order_usd: 1, max_position_pct: 40, grid_spacing: 0.005, size_decimals: 8, enabled: true },
  { product_id: 'ETH-USDC', symbol: 'ETH', min_order_usd: 1, max_position_pct: 25, grid_spacing: 0.006, size_decimals: 8, enabled: true },
  { product_id: 'SOL-USDC', symbol: 'SOL', min_order_usd: 1, max_position_pct: 15, grid_spacing: 0.008, size_decimals: 6, enabled: true },
  { product_id: 'DOGE-USDC', symbol: 'DOGE', min_order_usd: 1, max_position_pct: 10, grid_spacing: 0.01, size_decimals: 0, enabled: true },
  { product_id: 'LINK-USDC', symbol: 'LINK', min_order_usd: 1, max_position_pct: 5, grid_spacing: 0.008, size_decimals: 2, enabled: true },
  { product_id: 'AVAX-USDC', symbol: 'AVAX', min_order_usd: 1, max_position_pct: 5, grid_spacing: 0.008, size_decimals: 2, enabled: true },
];

// Trade cooldown — prevents rapid buy/sell on same pair (minimum 10 min between trades)
const TRADE_COOLDOWN_MS = 10 * 60 * 1000;

const SWARM_BRAIN_URL = 'https://echo-swarm-brain.bmcii1976.workers.dev';
const SHARED_BRAIN_URL = 'https://echo-shared-brain.bmcii1976.workers.dev';

// ─── JWT Auth for Coinbase CDP ─────────────────────────────────────
async function createCoinbaseJWT(apiKey: string, privateKeyStr: string, method: string, path: string): Promise<string> {
  const uri = `${method} api.coinbase.com${path}`;
  const nonce = [...crypto.getRandomValues(new Uint8Array(8))].map(b => b.toString(16).padStart(2, '0')).join('');

  let key: CryptoKey | Uint8Array;
  let alg: string;

  if (privateKeyStr.trim().startsWith('{')) {
    const jwk = JSON.parse(privateKeyStr) as JsonWebKey;
    alg = jwk.crv === 'Ed25519' ? 'EdDSA' : 'ES256';
    key = await importJWK(jwk, alg);
  } else if (privateKeyStr.includes('BEGIN')) {
    const isEd25519 = privateKeyStr.includes('BEGIN PRIVATE KEY') && !privateKeyStr.includes('BEGIN EC PRIVATE KEY');
    alg = isEd25519 ? 'EdDSA' : 'ES256';
    key = await importPKCS8(privateKeyStr.trim(), alg);
  } else {
    throw new Error('Unrecognized key format — expected JWK JSON or PEM');
  }

  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({ sub: apiKey, iss: 'cdp', aud: ['cdp_service'], uri })
    .setProtectedHeader({ alg, kid: apiKey, nonce, typ: 'JWT' })
    .setIssuedAt(now)
    .setNotBefore(now)
    .setExpirationTime(now + 120)
    .sign(key);
}

// ─── Coinbase API Client ───────────────────────────────────────────
async function coinbaseRequest(env: Env, method: string, path: string, body?: unknown): Promise<unknown> {
  const pathOnly = path.split('?')[0];
  const jwt = await createCoinbaseJWT(env.COINBASE_API_KEY, env.COINBASE_PRIVATE_KEY, method, pathOnly);
  const url = `https://api.coinbase.com${path}`;
  const opts: RequestInit = {
    method,
    headers: { 'Authorization': `Bearer ${jwt}`, 'Content-Type': 'application/json' },
  };
  if (body) opts.body = JSON.stringify(body);
  const resp = await fetch(url, opts);
  if (!resp.ok) {
    const text = await resp.text();
    throw new Error(`Coinbase ${method} ${path}: ${resp.status} ${text}`);
  }
  return resp.json();
}

// ─── Get Account Balances (paginated) ─────────────────────────────
async function getBalances(env: Env): Promise<Record<string, number>> {
  const balances: Record<string, number> = {};
  let cursor = '';
  let pages = 0;
  do {
    const qs = cursor ? `?cursor=${cursor}&limit=250` : '?limit=250';
    const data: any = await coinbaseRequest(env, 'GET', `/api/v3/brokerage/accounts${qs}`);
    for (const acct of data.accounts || []) {
      const bal = parseFloat(acct.available_balance?.value || '0');
      if (bal > 0) balances[acct.currency] = (balances[acct.currency] || 0) + bal;
    }
    cursor = data.cursor || '';
    pages++;
  } while (cursor && pages < 10);
  return balances;
}

// ─── Get Market Data for ANY pair ──────────────────────────────────
async function getMarketData(env: Env, productId: string): Promise<{ price: number; candles: Candle[]; bid: number; ask: number; volume24h: number }> {
  const [tickerData, candleData]: any[] = await Promise.all([
    coinbaseRequest(env, 'GET', `/api/v3/brokerage/products/${productId}`),
    coinbaseRequest(env, 'GET', `/api/v3/brokerage/products/${productId}/candles?granularity=FIVE_MINUTE&limit=30`),
  ]);
  return {
    price: parseFloat(tickerData.price || '0'),
    candles: candleData.candles || [],
    bid: parseFloat(tickerData.price || '0'),
    ask: parseFloat(tickerData.price || '0'),
    volume24h: parseFloat(tickerData.volume_24h || '0'),
  };
}

// ─── Technical Analysis ────────────────────────────────────────────
function calcRSI(candles: Candle[], period = 14): number {
  if (candles.length < period + 1) return 50;
  const closes = candles.slice(0, period + 1).map(c => parseFloat(c.close)).reverse();
  let gains = 0, losses = 0;
  for (let i = 1; i < closes.length; i++) {
    const diff = closes[i] - closes[i - 1];
    if (diff > 0) gains += diff;
    else losses -= diff;
  }
  const avgGain = gains / period;
  const avgLoss = losses / period;
  if (avgLoss === 0) return 100;
  return 100 - (100 / (1 + avgGain / avgLoss));
}

function calcEMA(candles: Candle[], period: number): number {
  const closes = candles.slice(0, period * 2).map(c => parseFloat(c.close)).reverse();
  if (closes.length < period) return closes[closes.length - 1] || 0;
  const k = 2 / (period + 1);
  let ema = closes.slice(0, period).reduce((a, b) => a + b, 0) / period;
  for (let i = period; i < closes.length; i++) {
    ema = closes[i] * k + ema * (1 - k);
  }
  return ema;
}

function calcVolatility(candles: Candle[]): number {
  const closes = candles.slice(0, 20).map(c => parseFloat(c.close));
  if (closes.length < 2) return 0;
  const returns: number[] = [];
  for (let i = 1; i < closes.length; i++) {
    returns.push((closes[i - 1] - closes[i]) / closes[i]);
  }
  const mean = returns.reduce((a, b) => a + b, 0) / returns.length;
  const variance = returns.reduce((a, b) => a + (b - mean) ** 2, 0) / returns.length;
  return Math.sqrt(variance);
}

function calcMACD(candles: Candle[]): { macd: number; signal: number; histogram: number } {
  const ema12 = calcEMA(candles, 12);
  const ema26 = calcEMA(candles, 26);
  const macd = ema12 - ema26;
  // Signal line approximation (9-period EMA of MACD is complex, use simple approach)
  const signal = macd * 0.8; // Simplified
  return { macd, signal, histogram: macd - signal };
}

function calcBollingerBands(candles: Candle[], period = 20): { upper: number; middle: number; lower: number; width: number } {
  const closes = candles.slice(0, period).map(c => parseFloat(c.close));
  if (closes.length < period) return { upper: 0, middle: 0, lower: 0, width: 0 };
  const middle = closes.reduce((a, b) => a + b, 0) / closes.length;
  const stdDev = Math.sqrt(closes.reduce((a, b) => a + (b - middle) ** 2, 0) / closes.length);
  return { upper: middle + 2 * stdDev, middle, lower: middle - 2 * stdDev, width: (4 * stdDev) / middle };
}

// ─── Swarm Brain Intelligence ─────────────────────────────────────
interface SwarmSignal {
  action: 'BUY' | 'SELL' | 'HOLD';
  confidence: number;
  reasoning: string;
  source: string;
}

async function getSwarmBrainSignal(pair: string, price: number, rsi: number, emaCross: number, volatility: number): Promise<SwarmSignal> {
  try {
    const resp = await fetch(`${SWARM_BRAIN_URL}/decide`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        question: `Should I ${rsi < 40 ? 'buy' : rsi > 60 ? 'sell' : 'hold'} ${pair}? Current price: $${price.toFixed(2)}, RSI: ${rsi.toFixed(1)}, EMA cross: ${emaCross.toFixed(2)}%, Volatility: ${(volatility * 100).toFixed(2)}%`,
        context: `Crypto trading decision for ${pair}. Portfolio allocation check. Market conditions: RSI=${rsi.toFixed(1)}, EMA_cross=${emaCross.toFixed(2)}%, vol=${(volatility*100).toFixed(2)}%`,
        urgency: rsi < 25 || rsi > 75 ? 'high' : 'medium',
        agents: ['SAGE', 'NYX', 'THORNE'],
      }),
    });
    if (!resp.ok) throw new Error(`Swarm ${resp.status}`);
    const data: any = await resp.json();

    // Parse swarm decision into trading signal
    const decision = (data.decision || data.consensus || '').toLowerCase();
    let action: 'BUY' | 'SELL' | 'HOLD' = 'HOLD';
    if (decision.includes('buy') || decision.includes('long') || decision.includes('accumulate')) action = 'BUY';
    else if (decision.includes('sell') || decision.includes('short') || decision.includes('reduce')) action = 'SELL';

    return {
      action,
      confidence: data.confidence || 0.5,
      reasoning: (data.reasoning || data.decision || 'Swarm consensus').slice(0, 500),
      source: 'swarm_brain',
    };
  } catch (e: any) {
    // Swarm Brain offline — degrade gracefully, use technical analysis only
    return { action: 'HOLD', confidence: 0, reasoning: `Swarm offline: ${e.message}`, source: 'fallback' };
  }
}

// ─── Fetch market sentiment from Shared Brain ─────────────────────
async function getMarketSentiment(symbol: string): Promise<{ sentiment: number; news: string }> {
  try {
    const resp = await fetch(`${SHARED_BRAIN_URL}/search`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: `${symbol} crypto price market sentiment news`, limit: 5 }),
    });
    if (!resp.ok) return { sentiment: 0, news: '' };
    const data: any = await resp.json();
    const results = data.results || [];
    if (results.length === 0) return { sentiment: 0, news: '' };

    // Crude sentiment: count bullish vs bearish words
    const text = results.map((r: any) => r.content).join(' ').toLowerCase();
    const bullish = ['bullish', 'moon', 'pump', 'rally', 'surge', 'breakout', 'accumulate', 'buy'].filter(w => text.includes(w)).length;
    const bearish = ['bearish', 'dump', 'crash', 'drop', 'sell', 'correction', 'fear'].filter(w => text.includes(w)).length;
    const sentiment = (bullish - bearish) / Math.max(bullish + bearish, 1); // -1 to +1

    return { sentiment, news: results[0]?.content?.slice(0, 200) || '' };
  } catch {
    return { sentiment: 0, news: '' };
  }
}

// ─── Combined Trading Strategy ────────────────────────────────────
interface Signal {
  action: 'BUY' | 'SELL' | 'HOLD';
  confidence: number;
  reason: string;
  size_pct: number;
  indicators: {
    rsi: number;
    ema_cross: number;
    volatility: number;
    macd: number;
    bb_position: number;
    swarm_action: string;
    swarm_confidence: number;
    sentiment: number;
  };
}

async function analyzeMarketFull(
  env: Env, pair: PairConfig, price: number, candles: Candle[], balances: Record<string, number>, totalPortfolio: number
): Promise<Signal> {
  const rsi = calcRSI(candles);
  const ema9 = calcEMA(candles, 9);
  const ema21 = calcEMA(candles, 21);
  const volatility = calcVolatility(candles);
  const emaCross = ema21 > 0 ? (ema9 - ema21) / ema21 * 100 : 0;
  const macd = calcMACD(candles);
  const bb = calcBollingerBands(candles);
  const bbPosition = bb.upper > bb.lower ? (price - bb.lower) / (bb.upper - bb.lower) : 0.5;

  // Get Swarm Brain + sentiment in parallel
  const [swarmSignal, sentiment] = await Promise.all([
    getSwarmBrainSignal(pair.product_id, price, rsi, emaCross, volatility),
    getMarketSentiment(pair.symbol),
  ]);

  const indicators = {
    rsi, ema_cross: emaCross, volatility, macd: macd.histogram,
    bb_position: bbPosition, swarm_action: swarmSignal.action,
    swarm_confidence: swarmSignal.confidence, sentiment: sentiment.sentiment,
  };

  // Safety: Don't trade in extreme volatility
  if (volatility > 0.04) {
    return { action: 'HOLD', confidence: 0, reason: `High volatility: ${(volatility * 100).toFixed(2)}%`, size_pct: 0, indicators };
  }

  // Check position limits — don't exceed max_position_pct
  const currentHolding = (balances[pair.symbol] || 0) * price;
  const currentPct = totalPortfolio > 0 ? (currentHolding / totalPortfolio) * 100 : 0;
  const overweight = currentPct > pair.max_position_pct;

  // ─── Scoring system: combine TA + Swarm + Sentiment ───
  let buyScore = 0;
  let sellScore = 0;

  // RSI signals (weight: 30%)
  if (rsi < 25) buyScore += 3.0;
  else if (rsi < 30) buyScore += 2.5;
  else if (rsi < 35) buyScore += 1.5;
  else if (rsi < 40) buyScore += 0.5;
  if (rsi > 75) sellScore += 3.0;
  else if (rsi > 70) sellScore += 2.5;
  else if (rsi > 65) sellScore += 1.5;
  else if (rsi > 60) sellScore += 0.5;

  // EMA cross (weight: 20%)
  if (emaCross > 0.5) buyScore += 2.0;
  else if (emaCross > 0.2) buyScore += 1.0;
  else if (emaCross > 0.05) buyScore += 0.5;
  if (emaCross < -0.5) sellScore += 2.0;
  else if (emaCross < -0.2) sellScore += 1.0;
  else if (emaCross < -0.05) sellScore += 0.5;

  // MACD histogram (weight: 15%)
  if (macd.histogram > 0) buyScore += 1.5 * Math.min(Math.abs(macd.histogram) / price * 1000, 1);
  else sellScore += 1.5 * Math.min(Math.abs(macd.histogram) / price * 1000, 1);

  // Bollinger Bands position (weight: 15%)
  if (bbPosition < 0.1) buyScore += 1.5;  // Near lower band
  else if (bbPosition < 0.2) buyScore += 1.0;
  if (bbPosition > 0.9) sellScore += 1.5;  // Near upper band
  else if (bbPosition > 0.8) sellScore += 1.0;

  // Swarm Brain signal (weight: 10%)
  if (swarmSignal.action === 'BUY' && swarmSignal.confidence > 0.3) buyScore += 1.0 * swarmSignal.confidence;
  if (swarmSignal.action === 'SELL' && swarmSignal.confidence > 0.3) sellScore += 1.0 * swarmSignal.confidence;

  // Sentiment (weight: 10%)
  if (sentiment.sentiment > 0.3) buyScore += 1.0 * sentiment.sentiment;
  if (sentiment.sentiment < -0.3) sellScore += 1.0 * Math.abs(sentiment.sentiment);

  // Position management: if overweight, boost sell score
  if (overweight) {
    sellScore += 2.0;
    buyScore *= 0.3; // Heavily penalize buying when overweight
  }

  // Determine action
  const netScore = buyScore - sellScore;
  const maxScore = Math.max(buyScore, sellScore);
  const confidence = Math.min(maxScore / 10, 0.95);

  if (netScore > 1.5 && buyScore >= 2.0 && !overweight) {
    const sizePct = Math.min(5 + buyScore * 2, 20); // 5-20% based on strength
    return {
      action: 'BUY', confidence,
      reason: `Score +${netScore.toFixed(1)} | RSI=${rsi.toFixed(0)} EMA=${emaCross.toFixed(2)}% BB=${bbPosition.toFixed(2)} MACD=${macd.histogram > 0 ? '+' : ''}${(macd.histogram/price*1000).toFixed(2)} Swarm=${swarmSignal.action} Sent=${sentiment.sentiment.toFixed(2)}`,
      size_pct: sizePct, indicators,
    };
  }

  if (netScore < -1.5 && sellScore >= 2.0) {
    const sizePct = Math.min(10 + sellScore * 3, 40);
    return {
      action: 'SELL', confidence,
      reason: `Score ${netScore.toFixed(1)} | RSI=${rsi.toFixed(0)} EMA=${emaCross.toFixed(2)}% BB=${bbPosition.toFixed(2)} MACD=${(macd.histogram/price*1000).toFixed(2)} Swarm=${swarmSignal.action} Sent=${sentiment.sentiment.toFixed(2)}`,
      size_pct: sizePct, indicators,
    };
  }

  return {
    action: 'HOLD', confidence: 0,
    reason: `Neutral (buy=${buyScore.toFixed(1)} sell=${sellScore.toFixed(1)}) | RSI=${rsi.toFixed(0)} EMA=${emaCross.toFixed(2)}% Vol=${(volatility*100).toFixed(1)}% Swarm=${swarmSignal.action}`,
    size_pct: 0, indicators,
  };
}

// ─── Place Order on Coinbase ───────────────────────────────────────
async function placeOrder(env: Env, side: OrderSide, product: string, quoteSize: string): Promise<any> {
  const clientOrderId = crypto.randomUUID();
  const order: any = {
    client_order_id: clientOrderId,
    product_id: product,
    side,
    order_configuration: {
      market_market_ioc: side === 'BUY'
        ? { quote_size: quoteSize }
        : { base_size: quoteSize }
    },
  };
  return coinbaseRequest(env, 'POST', '/api/v3/brokerage/orders', order);
}

// ─── Grid Orders for a given pair ──────────────────────────────────
async function placeGridOrders(env: Env, pair: PairConfig, price: number, usdc: number): Promise<any[]> {
  const results = [];
  const orderSize = Math.min(usdc * 0.05, 15); // 5% of USDC, max $15 per grid order
  if (orderSize < 1) return results;

  // Place 2 limit buy orders below current price
  for (let i = 1; i <= 2; i++) {
    const buyPrice = (price * (1 - pair.grid_spacing * i)).toFixed(2);
    const baseSize = (orderSize / parseFloat(buyPrice)).toFixed(pair.size_decimals);
    try {
      const r = await coinbaseRequest(env, 'POST', '/api/v3/brokerage/orders', {
        client_order_id: crypto.randomUUID(),
        product_id: pair.product_id,
        side: 'BUY',
        order_configuration: {
          limit_limit_gtc: { base_size: baseSize, limit_price: buyPrice, post_only: true }
        },
      });
      results.push({ pair: pair.product_id, side: 'BUY', price: buyPrice, size_usd: orderSize.toFixed(2), result: 'submitted' });
    } catch (e: any) {
      results.push({ pair: pair.product_id, side: 'BUY', price: buyPrice, error: e.message });
    }
  }
  return results;
}

// ─── Cancel open orders for a pair ─────────────────────────────────
async function cancelOpenOrders(env: Env, productId: string): Promise<number> {
  try {
    const data: any = await coinbaseRequest(env, 'GET', `/api/v3/brokerage/orders/historical/batch?product_id=${productId}&order_status=OPEN&limit=50`);
    const orders = data.orders || [];
    if (orders.length === 0) return 0;

    const orderIds = orders.map((o: any) => o.order_id);
    await coinbaseRequest(env, 'POST', '/api/v3/brokerage/orders/batch_cancel', { order_ids: orderIds });
    return orderIds.length;
  } catch {
    return 0;
  }
}

// ─── Main Multi-Pair Trading Loop ──────────────────────────────────
async function tradingCycle(env: Env): Promise<any> {
  const startTime = Date.now();
  const log: string[] = [];
  const pairResults: any[] = [];

  try {
    const config = await getConfig(env);
    if (!config.enabled) return { status: 'disabled' };

    // 1. Get balances
    const balances = await getBalances(env);
    const usdc = balances['USDC'] || 0;
    log.push(`USDC: $${usdc.toFixed(2)}`);

    // 2. Get all enabled pairs' market data in parallel
    const enabledPairs = TRADING_PAIRS.filter(p => p.enabled);
    const marketDataPromises = enabledPairs.map(p =>
      getMarketData(env, p.product_id).catch(e => ({ price: 0, candles: [] as Candle[], bid: 0, ask: 0, volume24h: 0, error: e.message }))
    );
    const marketsRaw = await Promise.all(marketDataPromises);

    // 3. Calculate total portfolio value
    let totalPortfolio = usdc;
    const markets: Record<string, any> = {};
    for (let i = 0; i < enabledPairs.length; i++) {
      const pair = enabledPairs[i];
      const mkt = marketsRaw[i];
      markets[pair.symbol] = mkt;
      if (mkt.price > 0) {
        totalPortfolio += (balances[pair.symbol] || 0) * mkt.price;
      }
    }
    log.push(`Portfolio: $${totalPortfolio.toFixed(2)}`);

    // Safety floor
    if (totalPortfolio < config.min_portfolio) {
      log.push(`SAFETY: $${totalPortfolio.toFixed(2)} < $${config.min_portfolio} floor`);
      await logTrade(env, 'HOLD', 0, 0, 'ALL', 'safety_floor', log.join(' | '));
      return { status: 'safety_hold', portfolio: totalPortfolio, log };
    }

    // Daily loss check
    const dailyPnL = await getDailyPnL(env);
    if (dailyPnL < -config.daily_loss_limit) {
      log.push(`SAFETY: Daily P&L $${dailyPnL.toFixed(2)} < -$${config.daily_loss_limit}`);
      await logTrade(env, 'HOLD', 0, 0, 'ALL', 'daily_loss_limit', log.join(' | '));
      return { status: 'daily_loss_halt', daily_pnl: dailyPnL, log };
    }

    // 4. Cancel stale open orders first (prevent order buildup)
    let cancelledTotal = 0;
    for (const pair of enabledPairs) {
      cancelledTotal += await cancelOpenOrders(env, pair.product_id);
    }
    if (cancelledTotal > 0) log.push(`Cancelled ${cancelledTotal} stale orders`);

    // 5. Load cooldown timestamps from KV
    const cooldownRaw = await env.CACHE.get('trade_cooldowns');
    const cooldowns: Record<string, number> = cooldownRaw ? JSON.parse(cooldownRaw) : {};
    const now = Date.now();

    // 5b. Analyze and trade each pair
    let availableUsdc = usdc;
    for (let i = 0; i < enabledPairs.length; i++) {
      const pair = enabledPairs[i];
      const mkt = markets[pair.symbol];
      if (!mkt || mkt.price === 0 || mkt.error) {
        pairResults.push({ pair: pair.product_id, error: mkt?.error || 'no data' });
        continue;
      }

      // Cooldown check — skip trading this pair if we traded it recently
      const lastTradeTime = cooldowns[pair.product_id] || 0;
      const onCooldown = (now - lastTradeTime) < TRADE_COOLDOWN_MS;

      // Full analysis with Swarm Brain + sentiment
      const signal = await analyzeMarketFull(env, pair, mkt.price, mkt.candles, balances, totalPortfolio);

      const holding = (balances[pair.symbol] || 0) * mkt.price;
      const pairLog = `${pair.symbol}: $${mkt.price.toFixed(2)} | ${signal.action} (${(signal.confidence*100).toFixed(0)}%) | Holding: $${holding.toFixed(2)}`;
      log.push(pairLog);

      if (signal.action === 'BUY' && signal.confidence >= 0.3 && availableUsdc > 2 && !onCooldown) {
        const orderAmount = Math.min(
          availableUsdc * (signal.size_pct / 100),
          config.max_order_size,
          availableUsdc * 0.4, // Never use more than 40% of remaining USDC on one pair
        );
        if (orderAmount >= pair.min_order_usd) {
          try {
            const result = await placeOrder(env, 'BUY', pair.product_id, orderAmount.toFixed(2));
            const filled = parseOrderResult(result, orderAmount);
            await logTrade(env, 'BUY', filled.amount, mkt.price, pair.product_id, signal.reason, JSON.stringify(result));
            availableUsdc -= orderAmount;
            cooldowns[pair.product_id] = now; // Set cooldown
            log.push(`  → BUY $${orderAmount.toFixed(2)} ${pair.symbol}`);
            pairResults.push({ pair: pair.product_id, action: 'BUY', amount_usd: orderAmount, result: 'executed' });
          } catch (e: any) {
            log.push(`  → BUY FAILED: ${e.message}`);
            await logTrade(env, 'ERROR', orderAmount, mkt.price, pair.product_id, `BUY failed: ${e.message}`, '');
            pairResults.push({ pair: pair.product_id, action: 'BUY', error: e.message });
          }
        }
      } else if (signal.action === 'BUY' && onCooldown) {
        log.push(`  → ${pair.symbol} BUY skipped (cooldown ${Math.round((TRADE_COOLDOWN_MS - (now - lastTradeTime)) / 60000)}m remaining)`);
      } else if (signal.action === 'SELL' && signal.confidence >= 0.3 && !onCooldown) {
        const assetBalance = balances[pair.symbol] || 0;
        const sellAmount = assetBalance * (signal.size_pct / 100);
        const sellValue = sellAmount * mkt.price;
        if (sellValue >= pair.min_order_usd && assetBalance > 0) {
          try {
            const result = await placeOrder(env, 'SELL', pair.product_id, sellAmount.toFixed(pair.size_decimals));
            const filled = parseOrderResult(result, sellValue);
            await logTrade(env, 'SELL', filled.amount, mkt.price, pair.product_id, signal.reason, JSON.stringify(result));
            cooldowns[pair.product_id] = now; // Set cooldown
            log.push(`  → SELL ${sellAmount.toFixed(pair.size_decimals)} ${pair.symbol} (~$${sellValue.toFixed(2)})`);
            pairResults.push({ pair: pair.product_id, action: 'SELL', amount: sellAmount, amount_usd: sellValue, result: 'executed' });
          } catch (e: any) {
            log.push(`  → SELL FAILED: ${e.message}`);
            await logTrade(env, 'ERROR', sellValue, mkt.price, pair.product_id, `SELL failed: ${e.message}`, '');
            pairResults.push({ pair: pair.product_id, action: 'SELL', error: e.message });
          }
        }
      } else if (signal.action === 'SELL' && onCooldown) {
        log.push(`  → ${pair.symbol} SELL skipped (cooldown ${Math.round((TRADE_COOLDOWN_MS - (now - lastTradeTime)) / 60000)}m remaining)`);
      } else if (signal.action === 'HOLD' && availableUsdc > 10) {
        // Grid orders for BTC and ETH only when holding
        if ((pair.symbol === 'BTC' || pair.symbol === 'ETH') && availableUsdc > 20) {
          const gridResults = await placeGridOrders(env, pair, mkt.price, availableUsdc);
          if (gridResults.length > 0) {
            const gridTotal = gridResults.filter(g => !g.error).length;
            await logTrade(env, 'GRID', gridTotal * 5, mkt.price, pair.product_id, 'grid_orders', JSON.stringify(gridResults));
            log.push(`  → ${gridTotal} grid orders placed`);
          }
        }
      }

      // Store signal for this pair
      pairResults.push({
        pair: pair.product_id,
        price: mkt.price,
        signal: signal.action,
        confidence: signal.confidence,
        indicators: signal.indicators,
        holding_usd: holding,
      });
    }

    // 6. Persist cooldowns to KV
    await env.CACHE.put('trade_cooldowns', JSON.stringify(cooldowns));

    // 7. Cache cycle results
    const cycleData = {
      time: new Date().toISOString(),
      portfolio: totalPortfolio,
      usdc: availableUsdc,
      daily_pnl: dailyPnL,
      pairs: pairResults,
      cancelled_orders: cancelledTotal,
      elapsed_ms: Date.now() - startTime,
    };
    await env.CACHE.put('last_cycle', JSON.stringify(cycleData));

    // 8. Ingest to Shared Brain periodically (every 10th cycle to save D1 writes)
    const cycleCount = parseInt(await env.CACHE.get('cycle_count') || '0') + 1;
    await env.CACHE.put('cycle_count', cycleCount.toString());
    if (cycleCount % 10 === 0) {
      const tradeActions = pairResults.filter(p => p.action === 'BUY' || p.action === 'SELL');
      if (tradeActions.length > 0) {
        fetch(`${SHARED_BRAIN_URL}/ingest`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            instance_id: 'echo_crypto_trader',
            role: 'system',
            content: `CRYPTO TRADE: Portfolio $${totalPortfolio.toFixed(2)} | ${tradeActions.map(t => `${t.action} ${t.pair} $${(t.amount_usd||0).toFixed(2)}`).join(', ')} | P&L: $${dailyPnL.toFixed(2)}`,
            importance: 6,
            tags: ['crypto', 'trade', 'automated'],
          }),
        }).catch(() => {}); // Fire and forget
      }
    }

    return { status: 'ok', portfolio: totalPortfolio, pairs: pairResults.length, elapsed: Date.now() - startTime, log };

  } catch (error: any) {
    log.push(`ERROR: ${error.message}`);
    await logTrade(env, 'ERROR', 0, 0, 'ALL', error.message, error.stack || '');
    return { status: 'error', error: error.message, log };
  }
}

// ─── Parse order result to get actual fill amount ──────────────────
function parseOrderResult(result: any, requestedAmount: number): { amount: number; filled: boolean } {
  try {
    const sr = result?.success_response || result;
    if (sr?.order_id) {
      // Order submitted — use requested amount as estimate (actual fill may differ)
      return { amount: requestedAmount, filled: true };
    }
    // If there's an error_response, order was rejected
    if (result?.error_response) {
      return { amount: 0, filled: false };
    }
    return { amount: requestedAmount, filled: true };
  } catch {
    return { amount: requestedAmount, filled: true };
  }
}

// ─── Config ────────────────────────────────────────────────────────
async function getConfig(env: Env): Promise<any> {
  const cached = await env.CACHE.get('config');
  if (cached) return JSON.parse(cached);
  const config = {
    max_order_size: 20,        // Max $20 per single trade (smaller account)
    daily_loss_limit: 15,      // Stop if down $15
    min_portfolio: 30,         // Don't trade below $30
    take_profit_pct: 0.025,    // 2.5% take profit
    stop_loss_pct: 0.035,      // 3.5% stop loss
    enabled: true,
  };
  await env.CACHE.put('config', JSON.stringify(config));
  return config;
}

// ─── Database Operations ───────────────────────────────────────────
async function logTrade(env: Env, action: string, amount: number, price: number, pair: string, reason: string, details: string) {
  try {
    await env.DB.prepare(
      `INSERT INTO trades (action, amount, price, pair, reason, details, created_at) VALUES (?, ?, ?, ?, ?, ?, datetime('now'))`
    ).bind(action, amount, price, pair, reason, (details || '').slice(0, 4000)).run();
  } catch (e: any) {
    // Table might need migration — try old schema
    try {
      await env.DB.prepare(
        `INSERT INTO trades (action, amount, price, reason, details, created_at) VALUES (?, ?, ?, ?, ?, datetime('now'))`
      ).bind(action, amount, price, `[${pair}] ${reason}`, (details || '').slice(0, 4000)).run();
    } catch {
      console.error('logTrade error:', e);
    }
  }
}

async function getDailyPnL(env: Env): Promise<number> {
  try {
    const result = await env.DB.prepare(`
      SELECT COALESCE(SUM(CASE WHEN action='SELL' THEN amount WHEN action='BUY' THEN -amount ELSE 0 END), 0) as pnl
      FROM trades WHERE action IN ('BUY','SELL') AND created_at > datetime('now', '-1 day')
    `).first<{ pnl: number }>();
    return result?.pnl || 0;
  } catch {
    return 0;
  }
}

async function getTradeHistory(env: Env, limit = 50, pair?: string): Promise<any[]> {
  try {
    if (pair) {
      const result = await env.DB.prepare(
        `SELECT * FROM trades WHERE pair = ? ORDER BY created_at DESC LIMIT ?`
      ).bind(pair, limit).all();
      return result.results || [];
    }
    const result = await env.DB.prepare(
      `SELECT * FROM trades ORDER BY created_at DESC LIMIT ?`
    ).bind(limit).all();
    return result.results || [];
  } catch {
    return [];
  }
}

// ─── API Routes ────────────────────────────────────────────────────
const app = new Hono<{ Bindings: Env }>();
app.use('*', cors());

// Health
app.get('/', (c) => c.json({
  service: 'echo-crypto-trader',
  version: '2.0.0',
  status: 'operational',
  strategy: 'Multi-Pair Grid + Momentum + Swarm Brain Intelligence',
  pairs: TRADING_PAIRS.filter(p => p.enabled).map(p => p.product_id),
  exchange: 'Coinbase Advanced Trade',
  swarm_brain: SWARM_BRAIN_URL,
}));

app.get('/health', (c) => c.json({ ok: true, time: new Date().toISOString(), version: '2.0.0' }));

// Auth middleware for write endpoints
const authMiddleware = async (c: any, next: any) => {
  const key = c.req.header('X-Echo-API-Key');
  if (key !== c.env.ECHO_API_KEY) return c.json({ error: 'Unauthorized' }, 401);
  await next();
};
app.use('/trade/*', authMiddleware);
app.use('/config/*', authMiddleware);

// Status — full multi-pair state
app.get('/status', async (c) => {
  const last = await c.env.CACHE.get('last_cycle');
  const config = await getConfig(c.env);
  const dailyPnL = await getDailyPnL(c.env);
  const balances = await getBalances(c.env);
  return c.json({
    last_cycle: last ? JSON.parse(last) : null,
    config,
    daily_pnl: dailyPnL,
    balances,
    pairs: TRADING_PAIRS.filter(p => p.enabled).map(p => p.product_id),
  });
});

// Balances
app.get('/balances', async (c) => {
  try {
    const balances = await getBalances(c.env);
    return c.json({ ok: true, balances });
  } catch (e: any) {
    return c.json({ ok: false, error: e.message }, 500);
  }
});

// Market data for all pairs or specific
app.get('/market', async (c) => {
  const pairFilter = c.req.query('pair');
  try {
    const pairs = pairFilter
      ? TRADING_PAIRS.filter(p => p.product_id === pairFilter || p.symbol === pairFilter)
      : TRADING_PAIRS.filter(p => p.enabled);

    const results = await Promise.all(pairs.map(async (p) => {
      try {
        const mkt = await getMarketData(c.env, p.product_id);
        const rsi = calcRSI(mkt.candles);
        const ema9 = calcEMA(mkt.candles, 9);
        const ema21 = calcEMA(mkt.candles, 21);
        const vol = calcVolatility(mkt.candles);
        return {
          pair: p.product_id, price: mkt.price, volume24h: mkt.volume24h,
          rsi, ema_cross: ema21 > 0 ? ((ema9 - ema21) / ema21 * 100) : 0,
          volatility: vol, bb: calcBollingerBands(mkt.candles),
        };
      } catch (e: any) {
        return { pair: p.product_id, error: e.message };
      }
    }));
    return c.json({ ok: true, markets: results });
  } catch (e: any) {
    return c.json({ ok: false, error: e.message }, 500);
  }
});

// Manual trade trigger
app.post('/trade/cycle', async (c) => {
  const result = await tradingCycle(c.env);
  return c.json(result);
});

// Manual buy (specific pair)
app.post('/trade/buy', async (c) => {
  const body = await c.req.json();
  const amount = body.amount || '10';
  const pair = body.pair || 'BTC-USDC';
  try {
    const result = await placeOrder(c.env, 'BUY', pair, amount);
    await logTrade(c.env, 'MANUAL_BUY', parseFloat(amount), 0, pair, 'manual', JSON.stringify(result));
    return c.json({ ok: true, pair, amount, result });
  } catch (e: any) {
    return c.json({ ok: false, error: e.message }, 500);
  }
});

// Manual sell (specific pair)
app.post('/trade/sell', async (c) => {
  const body = await c.req.json();
  const amount = body.amount || '0.001';
  const pair = body.pair || 'BTC-USDC';
  try {
    const result = await placeOrder(c.env, 'SELL', pair, amount);
    await logTrade(c.env, 'MANUAL_SELL', parseFloat(amount), 0, pair, 'manual', JSON.stringify(result));
    return c.json({ ok: true, pair, amount, result });
  } catch (e: any) {
    return c.json({ ok: false, error: e.message }, 500);
  }
});

// Trade history
app.get('/trades', async (c) => {
  const limit = parseInt(c.req.query('limit') || '50');
  const pair = c.req.query('pair');
  const trades = await getTradeHistory(c.env, limit, pair);
  return c.json({ ok: true, total: trades.length, trades });
});

// P&L summary
app.get('/pnl', async (c) => {
  const daily = await getDailyPnL(c.env);
  try {
    const weekly = await c.env.DB.prepare(`
      SELECT COALESCE(SUM(CASE WHEN action='SELL' THEN amount WHEN action='BUY' THEN -amount ELSE 0 END), 0) as pnl
      FROM trades WHERE action IN ('BUY','SELL') AND created_at > datetime('now', '-7 days')
    `).first<{ pnl: number }>();
    const allTime = await c.env.DB.prepare(`
      SELECT COALESCE(SUM(CASE WHEN action='SELL' THEN amount WHEN action='BUY' THEN -amount ELSE 0 END), 0) as pnl,
             COUNT(*) as total_trades
      FROM trades WHERE action IN ('BUY','SELL')
    `).first<{ pnl: number; total_trades: number }>();
    return c.json({ daily, weekly: weekly?.pnl || 0, all_time: allTime?.pnl || 0, total_trades: allTime?.total_trades || 0 });
  } catch {
    return c.json({ daily, weekly: 0, all_time: 0, total_trades: 0 });
  }
});

// Config endpoints
app.get('/config', authMiddleware, async (c) => c.json(await getConfig(c.env)));

app.post('/config/update', async (c) => {
  const body = await c.req.json();
  const config = await getConfig(c.env);
  const updated = { ...config, ...body };
  await c.env.CACHE.put('config', JSON.stringify(updated));
  return c.json({ ok: true, config: updated });
});

// Pairs management
app.get('/pairs', (c) => c.json({ pairs: TRADING_PAIRS }));

// Pause/Resume
app.post('/trade/pause', async (c) => {
  const config = await getConfig(c.env);
  config.enabled = false;
  await c.env.CACHE.put('config', JSON.stringify(config));
  return c.json({ ok: true, message: 'Trading paused' });
});

app.post('/trade/resume', async (c) => {
  const config = await getConfig(c.env);
  config.enabled = true;
  await c.env.CACHE.put('config', JSON.stringify(config));
  return c.json({ ok: true, message: 'Trading resumed' });
});

// Init schema v2 (adds pair column)
app.get('/init-schema', async (c) => {
  try {
    await c.env.DB.exec(`
      CREATE TABLE IF NOT EXISTS trades (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        action TEXT NOT NULL,
        amount REAL NOT NULL DEFAULT 0,
        price REAL NOT NULL DEFAULT 0,
        pair TEXT DEFAULT 'BTC-USDC',
        reason TEXT,
        details TEXT,
        created_at TEXT DEFAULT (datetime('now'))
      );
      CREATE INDEX IF NOT EXISTS idx_trades_action ON trades(action);
      CREATE INDEX IF NOT EXISTS idx_trades_created ON trades(created_at);
      CREATE INDEX IF NOT EXISTS idx_trades_pair ON trades(pair);
    `);
    // Try to add pair column to existing table (will fail silently if exists)
    try { await c.env.DB.exec(`ALTER TABLE trades ADD COLUMN pair TEXT DEFAULT 'BTC-USDC'`); } catch {}
    try { await c.env.DB.exec(`CREATE INDEX IF NOT EXISTS idx_trades_pair ON trades(pair)`); } catch {}
    return c.json({ ok: true, message: 'Schema v2 initialized (multi-pair)' });
  } catch (e: any) {
    return c.json({ ok: false, error: e.message }, 500);
  }
});

// Debug JWT
app.get('/debug/jwt', async (c) => {
  try {
    const jwt = await createCoinbaseJWT(c.env.COINBASE_API_KEY, c.env.COINBASE_PRIVATE_KEY, 'GET', '/api/v3/brokerage/accounts');
    const resp = await fetch('https://api.coinbase.com/api/v3/brokerage/accounts?limit=5', {
      headers: { 'Authorization': `Bearer ${jwt}`, 'Content-Type': 'application/json' },
    });
    return c.json({ status: resp.status, ok: resp.ok, body: await resp.text().then(t => t.slice(0, 500)) });
  } catch (e: any) {
    return c.json({ error: e.message }, 500);
  }
});

// ─── Cron Handler ──────────────────────────────────────────────────
export default {
  fetch: app.fetch,
  async scheduled(event: ScheduledEvent, env: Env, ctx: ExecutionContext) {
    const config = await getConfig(env);
    if (!config.enabled) return;
    ctx.waitUntil(tradingCycle(env));
  },
};
