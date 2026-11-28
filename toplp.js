import { logger } from "./logger.js";

const DEFILLAMA_CHAINS = "https://api.llama.fi/v2/chains";
const DEFILLAMA_POOLS = "https://yields.llama.fi/pools";

const TOP_CHAINS = 5;
const MIN_TVL_USD = 100_000;
const DISPLAY_LIMIT = 10;

// EVM chains Uniswap v3/v4 is deployed on (DefiLlama names; match both /v2/chains
// and /pools `chain`). Used only to gate the top-5 chain pick and pool filter.
const UNISWAP_CHAINS = new Set([
  "Ethereum", "BSC", "Base", "Arbitrum", "Polygon", "OP Mainnet", "Avalanche", "Unichain"
]);

// DefiLlama chain name -> Uniswap app chain slug (for the add-liquidity deep link).
const CHAIN_SLUG = {
  Ethereum: "ethereum", BSC: "bnb", Base: "base", Arbitrum: "arbitrum",
  Polygon: "polygon", "OP Mainnet": "optimism", Avalanche: "avalanche", Unichain: "unichain"
};

const BTC_SYMBOLS = new Set(["WBTC", "CBBTC"]);
const ETH_SYMBOLS = new Set(["WETH", "ETH"]);
// USDC / USDT and their common bridged/omnichain variants (USDC.e, USDbC, USDT0, ...).
const isStable = (sym) => /^USD[CT]/.test(sym) || sym === "USDBC";

async function fetchJson(url, timeout = 30000) {
  const response = await fetch(url, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(timeout) });
  if (!response.ok) throw new Error(`${url} -> ${response.status}`);
  return response.json();
}

// Top EVM chains by TVL that Uniswap is deployed on.
async function getTopEvmChains(exclude) {
  const chains = await fetchJson(DEFILLAMA_CHAINS);
  return chains
    .filter((c) => Number.isFinite(c.chainId) && Number.isFinite(c.tvl) && UNISWAP_CHAINS.has(c.name) && !exclude.has(c.name))
    .sort((a, b) => b.tvl - a.tvl)
    .slice(0, TOP_CHAINS)
    .map((c) => ({ name: c.name, tvl: c.tvl }));
}

// Only pools pairing a BTC or ETH token WITH a stablecoin qualify.
function categoryOf(a, b) {
  if (!(isStable(a) || isStable(b))) return null;
  if (BTC_SYMBOLS.has(a) || BTC_SYMBOLS.has(b)) return "btc";
  if (ETH_SYMBOLS.has(a) || ETH_SYMBOLS.has(b)) return "eth";
  return null;
}

// DefiLlama yields pool -> candidate. `poolMeta` is the fee as a human string
// ("0.3%", "Dynamic fee (hook)"); `volumeUsd1d` is the most-populated volume
// field, so 30d ≈ vol1d*30 (constant factor — doesn't change the ranking).
function buildCandidate(pool) {
  const [a = "", b = ""] = (pool.symbol || "").toUpperCase().split("-");
  const category = categoryOf(a, b);
  if (!category) return null;

  const tvl = pool.tvlUsd;
  const vol1d = pool.volumeUsd1d;
  if (!Number.isFinite(tvl) || tvl <= MIN_TVL_USD || !Number.isFinite(vol1d)) return null;

  const vol30d = vol1d * 30;
  const feePct = parseFloat(pool.poolMeta); // NaN for dynamic-fee hooks -> score 0 (sorts last)
  const score = tvl > 0 ? (vol30d / tvl) * (Number.isFinite(feePct) ? feePct : 0) : -1;

  const version = pool.project === "uniswap-v4" ? "v4" : "v3";
  // Deep-link to Uniswap add-liquidity for this pair (DefiLlama has token addresses,
  // not the pool address, so link by currencies — lands on the right pair+chain).
  const [t0, t1] = pool.underlyingTokens || [];
  const slug = CHAIN_SLUG[pool.chain];
  const url = t0 && t1 && slug
    ? `https://app.uniswap.org/positions/create/${version}?currencyA=${t0}&currencyB=${t1}&chain=${slug}`
    : null;

  return {
    chain: pool.chain,
    version,
    feeLabel: Number.isFinite(feePct) ? `${feePct}%` : "dynamic",
    tvl,
    vol30d,
    symbol: `${a}/${b}`,
    category,
    score,
    url
  };
}

function topByScore(candidates, category) {
  return candidates
    .filter((c) => c.category === category)
    .sort((a, b) => b.score - a.score)
    .slice(0, DISPLAY_LIMIT);
}

export async function getTopLpPools(options = {}) {
  const exclude = new Set(options.excludeChains || []);
  const chains = await getTopEvmChains(exclude);
  if (chains.length === 0) throw new Error("No supported EVM chains resolved");

  const chainNames = new Set(chains.map((c) => c.name));
  const { data } = await fetchJson(DEFILLAMA_POOLS);
  const candidates = data
    .filter((p) => /^uniswap-v[34]$/.test(p.project) && chainNames.has(p.chain))
    .map(buildCandidate)
    .filter(Boolean);
  logger.info({ chains: chains.map((c) => c.name), candidates: candidates.length }, "Top LP scan");

  return {
    chains,
    btc: topByScore(candidates, "btc"),
    eth: topByScore(candidates, "eth")
  };
}

// self-check: `node toplp.js` — exits non-zero if lists are empty or mis-ranked.
if (import.meta.url === `file://${process.argv[1]}`) {
  const r = await getTopLpPools({ excludeChains: ["Ethereum"] });
  const sorted = (l) => l.every((c, i) => i === 0 || l[i - 1].score >= c.score);
  const ok = r.btc.length > 0 && r.eth.length > 0 && sorted(r.btc) && sorted(r.eth);
  console.log("chains:", r.chains.map((c) => c.name).join(","), "| btc:", r.btc.length, "| eth:", r.eth.length);
  if (r.btc[0]) console.log("top btc:", r.btc[0].symbol, r.btc[0].chain, r.btc[0].feeLabel, "score", r.btc[0].score.toFixed(2));
  console.assert(ok, "toplp self-check FAILED");
  process.exit(ok ? 0 : 1);
}
