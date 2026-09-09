# FundTrace

On-chain forensics for Robinhood Chain. Trace where a wallet's money came from,
or map a token's holders as a bubblemap coloured by who funded them.

Zero build step, zero runtime dependencies: a static frontend of ES modules plus
two Vercel serverless functions that read indexed chain data through Alchemy.

## What it does

**Wallet mode** — paste a wallet address:

| Tab | Contents |
| --- | --- |
| Overview | Balance, in/out/net flow, counterparty concentration (Gini), first activity, signals, activity histogram |
| Funding Trace | Interactive trace graph plus a hop-by-hop ladder walking up to 4 hops back to the deepest provable source, with amount, block, timestamp and tx for each hop |
| Money Flow | Every indexed native and ERC-20 transfer — direction, counterparties, amount, asset, block, time, tx |
| Linked Wallets | Sibling wallets financed by the same L1 and L2 source, with the funding amount and block for each |
| Counterparties | Every address exchanged with, ranked by volume: received, sent, net, tx count, first/last seen |
| Tokens | Per-token position: received, sent, net held, transfer count, distinct counterparties |

**Contract mode** — paste a token contract:

| Tab | Contents |
| --- | --- |
| Overview | Minted/circulating/burned supply, holder count, top-10 and top-50 share, Gini, HHI, sniper count, activity histogram |
| Bubblemap | Force-directed map — bubble area is supply share, colour is funding cluster, edges are weighted token transfers. Drag, pinch-zoom, click to isolate a wallet, with a docked inspector |
| Holders | Balance, supply share, received/sent, buys/sells, counterparties, first seen, blocks after mint, behaviour tags |
| Top Traders | Ranked by provable native capital deployed; links, tokens in/out, remaining, sold %, entry block, plus a per-trader funding trace |
| Clusters | Wallets grouped by shared L1/L2 funder, and timing groups funded inside a 60-block window |
| Deployer | Mint recipient, mint sender, amount, still held vs moved out, mint block and transaction |
| Transfers | The raw transfer ledger with per-transfer supply share |

Every table sorts, filters, paginates and exports to CSV. On phones rows
collapse into labelled cards and the tabs become a fixed bottom rail.

### Signals

Both modes compute heuristics over the indexed history and score them 0–100:
multi-hop funding chains, wallets sprayed from one funder, tight-block-window
funding, pass-through wallets, single-counterparty relays, supply concentration,
deployer behaviour and sniper entries. They describe **patterns, not intent**.

### On USD and PNL

The trader table has Invested USD and PNL USD columns that are always blank.
That is deliberate. Robinhood Chain has no verifiable quote-price feed wired
into this build, so those numbers cannot be computed honestly — and FundTrace
does not print a number it cannot prove. `Verified native in` only counts native
value a wallet itself sent on its own token-entry transactions.

## Environment variables

Set these in the Vercel project (Settings → Environment Variables), or in a
local `.env` copied from `.env.example`.

| Variable | Required | Default | Purpose |
| --- | --- | --- | --- |
| `ALCHEMY_API_KEY` | **Yes** | — | Alchemy key with Robinhood Chain mainnet enabled. Aliases accepted: `ALCHEMY_HOOD_KEY`, `HOOD_ALCHEMY_KEY`, `ALCHEMY_KEY` |
| `ALCHEMY_RPC_URL` | No | `https://robinhood-mainnet.g.alchemy.com/v2/` | JSON-RPC base URL; the key is appended to it |
| `EXPLORER_URL` | No | `https://robinhoodchain.blockscout.com` | Explorer used for every address and tx link |
| `SCAN_BUDGET_MS` | No | `50000` | Wall-clock budget for one scan. Keep it under the function `maxDuration` (60s) so partial results still serialise |

`GET /api/health` reports whether the key is configured and the chain is
reachable, without ever echoing the key back.

## Running locally

```bash
npm run dev:mock
```

Serves the app on <http://localhost:3000> with synthetic fixtures — no API key,
no Alchemy credits. Use this for UI work.

```bash
ALCHEMY_API_KEY=your_key npm run dev
```

Serves the same app against real chain data.

The dev server is plain Node with no dependencies; `vercel dev` also works if
you prefer to exercise the real Vercel runtime.

## Deploying

Import the repository on Vercel and set `ALCHEMY_API_KEY`. No framework preset,
no build command — `vercel.json` sets the function limits and headers, and
everything else is served statically.

## Project layout

```
index.html                 App shell
assets/css/
  tokens.css               Design tokens + validated data-viz palette
  layout.css               App shell, header, tabs, responsive rules
  components.css           Panels, buttons, tiles, badges, tables
  viz.css                  Graph, chart and tooltip chrome
assets/js/
  app.js                   Controller: mode, search, routing, tabs
  api.js  dom.js  format.js
  ui/table.js              Sortable/filterable/exportable data table
  ui/components.js         Tiles, panels, badges, risk cards, cells
  viz/force.js             Dependency-free force-directed layout
  viz/graph.js             Shared interactive graph surface
  viz/bubblemap.js         Token bubblemap
  viz/trace.js             Funding trace graph
  viz/timeline.js          Diverging activity histogram
  views/wallet.js          Wallet tabs
  views/token.js           Contract tabs
api/
  analyze.js               POST { mode, address } -> analysis
  health.js                GET  -> chain/key readiness
  _lib/rpc.js              Alchemy client: retries, concurrency, time budget
  _lib/wallet.js           Wallet analyzer
  _lib/token.js            Token analyzer
  _lib/util.js             Coercion, concentration metrics, scoring
scripts/
  dev-server.js            Local static + API server
  mock.js                  Deterministic fixtures for --mock
```

### Notes on the visualisation colours

The three categorical slots, the diverging in/out pair and the status ramp in
`tokens.css` were validated against the panel surface for lightness band, chroma
floor, colour-vision-deficiency separation and contrast. Only three cluster
colours are used because only three clear the all-pairs CVD floor; clusters past
the third fold into a neutral slot. Every clustered bubble also carries its
cluster id as a direct label, so identity never depends on colour alone.

## Limitations

- Results come from Alchemy's indexed transfers. Very active wallets and tokens
  are paginated to a cap; the UI shows a **Partial history** badge and a note
  when a view is incomplete.
- Holder balances are reconstructed from indexed transfers, so they can differ
  from a live `balanceOf` call when history is truncated.
- Funding traces follow the *first* external credit at each hop. That is the
  usual origin, but a wallet funded from several sources has more ancestry than
  one chain can show.
