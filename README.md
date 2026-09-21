# FundTrace

On-chain forensics across EVM chains and Solana. Trace where a wallet's money
came from, trace a whole set of wallets and how they relate to each other, or
map a token's holders as a bubblemap coloured by who funded them.

Zero build step and one runtime dependency (`pg`, and only when scan history is
turned on): a static frontend of ES modules plus Vercel serverless functions
that read chain data through Alchemy.

## Chains

| Chain | Family | Wallet | Multi-wallet | Contract |
| --- | --- | --- | --- | --- |
| Robinhood Chain (default) | EVM | Yes | Yes | Yes |
| Ethereum | EVM | Yes | Yes | Yes |
| Base | EVM | Yes | Yes | Yes |
| Arbitrum One | EVM | Yes | Yes | Yes |
| Solana | SVM | Yes | Yes | — |

One Alchemy key serves all of them. The picker in the console switches chain,
and the chain is part of the URL (`#/base/wallet/0x…`), so a link carries it.

**Solana reads differently, and the UI says so.** EVM chains have an indexed
transfer API: a wallet's whole history is a few paged calls, and "first seen" is
exact. Solana has no such index — history is reconstructed from the signature
list and the balance deltas inside each transaction, one RPC call per
transaction. So on Solana:

- flows and counterparties come from a **sample** of recent signatures, not the
  whole history, and the scan says how many transactions it read;
- **age is a lower bound** when the signature walk hits its cap — it renders as
  `>2y`, never as a birthday the scan cannot prove;
- **contract mode is not offered**, because there is no ERC-20 ledger to read.
  The mode disappears from the switch when Solana is selected.

## What it does

**Wallet mode** — paste a wallet address:

| Tab | Contents |
| --- | --- |
| Overview | Balance, in/out/net flow, **wallet age**, counterparty concentration (Gini), first activity, signals, activity histogram, and every counterparty as a bubble grouped by direction |
| Funding Trace | Interactive trace graph plus a hop-by-hop ladder walking up to 4 hops back to the deepest provable source, with amount, block, timestamp and tx for each hop |
| Money Flow | Every indexed native and ERC-20 transfer — direction, counterparties, amount, asset, block, time, tx — over a bubble chart of the largest transfers |
| Linked Wallets | Sibling wallets financed by the same L1 and L2 source, with the funding amount and block for each, as bubble groups per level |
| Counterparties | Every address exchanged with, ranked by volume: received, sent, net, tx count, first/last seen, plus a bubble chart sized by volume |
| Tokens | Per-token position: received, sent, net held, transfer count, distinct counterparties, as bubbles sized by transfer count |

**Multi-wallet mode** — add wallets row by row, paste a list (newline, comma,
semicolon or tab separated) or upload a CSV, up to 50 per scan. Every wallet is
traced two levels back up its funding chain, then the wallets are related to
each other:

| Tab | Contents |
| --- | --- |
| Overview | Wallets traced, linked vs unlinked, relationship and group counts, shared funders, tightest funding window, combined balance and flow, set-wide signals, and the whole set as bubbles sized by value moved |
| Relationships | A relationship web of the submitted wallets — bubble area is how many others each is linked to — then every linked pair with what connects them, the evidence behind it (amounts, blocks, funding tx, shared addresses) and a 0–100 strength, plus the shared-counterparty ledger and its bubbles |
| Funders | Who financed whom as a graph, funding sources as bubbles sized by what they sent, then the sources that financed more than one wallet and the L1/L2 funding chain per wallet |
| Groups | One bubble cluster per group, then what links each group, the funding sources involved, and the wallets nothing connected |
| Balances | What the set holds **now**: totals, bubbles sized by value held, a balance per wallet, that wallet's holdings when you click it, and every token across the set with who holds it |
| Network | Force-directed graph: submitted wallets in the middle, funders one and two hops up, shared counterparties on the outside |
| Wallets | Bubbles sized by native balance, then per wallet: group, link count, balance, in/out/net, transfers, counterparties, hops traced, **age**, first seen and last activity |

Four relationship types are reported, all of them two-levels-deep statements
about indexed transfers:

| Relation | Meaning | Strength |
| --- | --- | --- |
| Funded it | One submitted wallet is in another's funding chain, one or two hops up | 95 / 78 |
| Direct transfer | The two wallets moved native or token value to each other | 90 |
| Shared funder | Both trace back to the same address, at level one or two | 85 / 62 / 48 |
| Shared counterparty | Both transacted with the same third address | 22–55 |

The last one is the weakest signal in the app and is labelled as such: a common
exchange, router or bridge looks exactly like a common operator. Funders already
reported as shared are never double-counted as shared counterparties.

Groups are the connected components of that relationship graph, so a wallet
linked only to one other still lands in the same group as everything that wallet
touches.

**Contract mode** — paste a token contract:

| Tab | Contents |
| --- | --- |
| Overview | Minted/circulating/burned supply, holder count, top-10 and top-50 share, Gini, HHI, sniper count, activity histogram, and a bubble split of who holds the mint |
| Bubblemap | Force-directed map — bubble area is supply share, colour is funding cluster, edges are weighted token transfers. Drag, pinch-zoom, click to isolate a wallet, with a docked inspector |
| Fund Flow | Start-to-end tracer: origin source → direct funder → trader → exit wallet in ordered lanes, with USD on every link and PNL on every node. Click any wallet to isolate its whole chain, pan and pinch-zoom |
| PNL | Funding clusters as bubbles sized by capital deployed and coloured by gain or loss, then cumulative PNL by funding cluster, by funding source, and by exit wallet — invested, realized, still holding, net, and the winner/loser split |
| Holders | A bubble chart sized by supply share and coloured by cluster, then balance, supply share, received/sent, buys/sells, counterparties, **age**, first seen, blocks after mint, behaviour tags |
| Top Traders | Bubbles sized by capital deployed and coloured by PNL, then the ranking: invested, realized, still holding, PNL, value moved out, links, tokens in/out, sold %, entry block, plus a per-trader funding trace |
| Clusters | One bubble cluster per shared funder, ringed where the wallets were also funded inside a tight window, then the cluster and timing-group tables |
| Deployer | Mint recipient, mint sender, amount, still held vs moved out as two bubbles, mint block and transaction |
| Transfers | Bubbles of the largest transfers by supply share — mint, burn or wallet to wallet — over the raw transfer ledger |

**Every tab leads with a picture.** Where the rows describe a network the tab
draws that network; otherwise it draws them as a packed bubble chart, where
bubble *area* is the measure (`r = sqrt(value / max)`), colour is the category,
and each bubble is labelled directly so identity never rests on colour. Both
kinds of picture pan, pinch-zoom, drag and click to isolate, and every bubble
carries the row's numbers in its tooltip.

Every table sorts, filters, paginates and exports to CSV. On phones rows
collapse into labelled cards and the tabs become a fixed bottom rail.

### Balances are a different claim from history

Every other tab is reconstructed from transfers: received minus sent. The
Balances tab asks the chain what each wallet holds right now — `getTokenBalances`
plus token metadata on EVM, `getTokenAccountsByOwner` against both token
programs on Solana. The two disagree whenever a transfer history was truncated
at a page boundary, and when they disagree the chain is right.

USD comes from the same DexScreener quotes the PNL views use, and is never
invented: a token with no priced pool shows a blank value, not a zero, and the
totals say how many wallets could be valued at all. A total is therefore a
floor, not a portfolio valuation.

### Wallet age

Every wallet reports how long it has been active, from its earliest indexed
activity: a tile in wallet mode, a sortable column in the multi-wallet and
holder tables, and a line in every wallet bubble's tooltip. A set of wallets
that are all the same age is itself a finding, so the multi-wallet Overview
calls out the youngest and oldest in the set.

On EVM the first transfer really is the first, because transfers are read oldest
first. On Solana it is the oldest the scan reached, marked `>` for that reason.

## Scan history and trace IDs

Every scan gets a time-sortable trace id (`ft_<time>_<random>`), shown next to
the result and returned in the response. With `DATABASE_URL` set it is also a
key you can come back to.

```bash
DATABASE_URL=postgres://... npm run migrate   # once, creates the schema
```

Three tables:

| Table | One row per | Answers |
| --- | --- | --- |
| `scans` | scan, with the whole response as `jsonb` | replay a scan exactly as served |
| `scan_wallets` | wallet in that scan | where else have I seen this address |
| `scan_groups` | group, with a stable `group_key` | has this cluster shown up before |

`G1` is a per-scan ordinal and means nothing across scans, so each group also
carries `group_key` — a hash of its sorted members. The same set of wallets keys
the same way every time, which is what makes "recurring cluster" a real query.

```
GET /api/scans                  recent scans
GET /api/scans?chain=base       ... on one chain
GET /api/scans?address=0x…      ... that included this wallet
GET /api/scans?trace=ft_…       replay one scan
GET /api/scans?related=0x…      every wallet ever grouped with this one
GET /api/scans?recurring=1      clusters seen in more than one scan
```

In the app, **Recent scans** lists them and opening one replays it; a trace id
is also a link (`#/t/ft_…`). Without `DATABASE_URL` nothing changes except that
scans are not stored — the trace id still exists (shown dashed), and
`/api/scans` says history is off rather than erroring. **A failed write never
fails a scan**: the response reports `history.persisted: false` and the scan is
served anyway.

Scans are stored with no access control, so anyone who can reach the deployment
and knows a trace id can replay it. Ids are long and random, which makes
guessing impractical — but that is obscurity, not authorization. A stored scan
is someone's investigation: decide a retention window before turning this on.

### Signals

Both modes compute heuristics over the indexed history and score them 0–100:
multi-hop funding chains, wallets sprayed from one funder, tight-block-window
funding, pass-through wallets, single-counterparty relays, supply concentration,
deployer behaviour and sniper entries. They describe **patterns, not intent**.

### How USD and PNL are computed

Prices come from **DexScreener**, which indexes Robinhood Chain under the slug
`robinhood`. No key or account is needed. For each token the deepest pool wins,
since a thin pool is the easy one to push around.

Cost basis is reconstructed from what each wallet actually put on the wire:

- For every transaction where a wallet **received** the scanned token, whatever
  else it **sent** in that same transaction is the purchase leg.
- For every transaction where it **sent** the token, whatever it **received** is
  the sale leg.
- Anything it sent outside a purchase, from the block it first touched the
  token onward, is a withdrawal to an **exit wallet**. That window scoping
  matters: without it a wallet's entire unrelated history lands in the answer.
  It still is not exclusively *this* token's proceeds, and the UI says so.

Then:

```
PNL = realized proceeds + current value of tokens still held − invested
```

Two honest caveats, both surfaced in the UI:

1. **Leg amounts are historical and exact; prices are current.** USD on an older
   trade in a volatile quote asset approximates the value at trade time. Legs
   quoted in a stablecoin are exact.
2. **A cell stays blank when a leg cannot be priced.** Unpriced never renders as
   zero — a confident zero is worse than an honest dash.

Cumulative PNL is rolled up three ways: by funding **cluster** (wallets financed
from one source, totalled as a single book), by funding **source** (every backer
and how the wallets it financed performed), and by **exit wallet** (where the
money ended up, plus the combined PNL of the wallets that sent it — labelled
*attributed*, since an exit wallet did not necessarily trade).

Token contract addresses are sent to DexScreener to resolve prices. They are
public on-chain identifiers, and no wallet address is ever sent. Set
`PRICE_SOURCE=none` to switch pricing off entirely.

## Environment variables

Set these in the Vercel project (Settings → Environment Variables), or in a
local `.env` copied from `.env.example`.

| Variable | Required | Default | Purpose |
| --- | --- | --- | --- |
| `ALCHEMY_API_KEY` | **Yes** | — | Alchemy key with Robinhood Chain mainnet enabled. Aliases accepted: `ALCHEMY_HOOD_KEY`, `HOOD_ALCHEMY_KEY`, `ALCHEMY_KEY` |
| `ALCHEMY_RPC_URL` | No | `https://robinhood-mainnet.g.alchemy.com/v2/` | JSON-RPC base URL; the key is appended to it |
| `EXPLORER_URL` | No | `https://robinhoodchain.blockscout.com` | Explorer used for every address and tx link |
| `PRICE_SOURCE` | No | `dexscreener` | Set to `none` to disable pricing; USD fields then stay blank |
| `DEXSCREENER_CHAIN` | No | `robinhood` | DexScreener's chain slug |
| `NATIVE_PRICE_TOKEN` | No | WETH | Token whose price stands in for native ETH |
| `NATIVE_SYMBOL` | No | `ETH` | Label for the native asset |
| `SCAN_BUDGET_MS` | No | `50000` | Wall-clock budget for one scan. Keep it under the function `maxDuration` (60s) so partial results still serialise |
| `MULTI_MAX_WALLETS` | No | `50` | Wallets traced per multi-wallet scan. Anything past the cap is dropped and the UI says so |
| `DATABASE_URL` | No | — | Postgres for scan history. Unset means no history; everything else works. `POSTGRES_URL` is accepted as an alias |
| `DATABASE_SSL` | No | verify | `no-verify` skips certificate verification, `disable` turns TLS off (local sockets only) |
| `DATABASE_POOL_MAX` | No | `3` | Connections per serverless instance |
| `RPC_URL_<CHAIN>` | No | Alchemy | Point one chain at your own node, e.g. `RPC_URL_SOLANA` |
| `EXPLORER_URL_<CHAIN>` | No | per chain | Override one chain's explorer, e.g. `EXPLORER_URL_BASE` |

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

```bash
npm test
```

Runs the unit tests over swap-leg classification, PNL valuation, the
concentration metrics, the multi-wallet relationship builder, Solana transaction
parsing, the history row builder, the chain registry and the wallet-list parsing
- the logic that is easiest to get quietly wrong.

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
  viz/flow.js              Start-to-end fund-flow tracer (layered layout)
  viz/trace.js             Funding trace graph
  viz/relations.js         Multi-wallet relationship, web and funder graphs
  viz/bubbles.js           Packed bubble chart shared by every tab
  viz/timeline.js          Diverging activity histogram
  views/wallet.js          Wallet tabs
  views/multi.js           Multi-wallet tabs
  views/token.js           Contract tabs
  ui/walletinput.js        Row-by-row, paste and CSV wallet list builder
  walletlist.js            Address list/CSV parsing (pure, unit tested)
api/
  analyze.js               POST { mode, address | addresses } -> analysis
  health.js                GET  -> chain/key readiness
  _lib/rpc.js              Alchemy client: retries, concurrency, time budget
  _lib/wallet.js           Wallet analyzer
  _lib/multi.js            Multi-wallet analyzer and relationship builder
  _lib/solana.js           Solana analyzer: signatures, balance deltas, funding
  _lib/balances.js         Live native + token balances, priced where possible
  _lib/chains.js           Chain registry: RPC hosts, explorers, address shapes
  _lib/db.js               Scan history in Postgres
  _lib/trace.js            Trace ids
  scans.js                 GET  -> scan history, replay, related wallets
  _lib/token.js            Token analyzer
  _lib/trades.js           Swap-leg classification and PNL valuation
  _lib/prices.js           DexScreener price resolution
  _lib/util.js             Coercion, concentration metrics, scoring
scripts/
  dev-server.js            Local static + API server
  migrate.js               Creates the scan-history schema
  mock.js                  Deterministic fixtures for --mock
  test.js                  Unit tests
```

### Notes on the visualisation colours

The three categorical slots, the diverging in/out pair and the status ramp in
`tokens.css` were validated against the panel surface for lightness band, chroma
floor, colour-vision-deficiency separation and contrast. Only three cluster
colours are used because only three clear the all-pairs CVD floor; clusters past
the third fold into a neutral slot. Every clustered bubble also carries its
cluster id as a direct label, so identity never depends on colour alone. Bubble
packs split into groups get a caption under each cluster for the same reason,
and a bubble that cannot be priced is grey rather than a coloured zero.

## Limitations

- Results come from Alchemy's indexed transfers. Very active wallets and tokens
  are paginated to a cap; the UI shows a **Partial history** badge and a note
  when a view is incomplete.
- Holder balances are reconstructed from indexed transfers, so they can differ
  from a live `balanceOf` call when history is truncated.
- Funding traces follow the *first* external credit at each hop. That is the
  usual origin, but a wallet funded from several sources has more ancestry than
  one chain can show.
- Balances are read for the multi-wallet mode only, and a scan that runs out of
  its time budget before that step says so rather than showing an empty set.
  Token metadata is resolved for the first 60 distinct tokens in a set; past
  that a holding is listed by contract with assumed decimals, and flagged.
- Solana relationship quality is lower than EVM by construction: it compares
  sampled counterparty sets, not complete ones, so an absent link means "not in
  the sample", not "not there".
- Multi-wallet scans trace two levels back per wallet, so a shared ancestor
  three or more hops up is not reported. Wallets the scan could not reach before
  its time budget ran out are marked **not traced** rather than counted as
  unlinked.
- One scan has one time budget however many wallets it carries, so a set of more
  than 25 indexes one page of transfers per wallet instead of two. That is a
  shallower read of every wallet rather than a deep read of the first few and
  nothing after them, and the **Partial history** badge says when it applies.
- PNL covers the ranked traders, not every wallet that ever touched the token,
  and the fund-flow graph shows the largest of those plus their largest exits.
  The PNL tab carries the full exit list.
- A wallet that acquired tokens without a priced counter-leg (an airdrop, an
  OTC transfer, a bridge) has no cost basis, so its PNL is blank rather than
  counted as pure profit.
- **Robinhood Chain does not index internal transfers.** Sale proceeds paid out
  by a swap router are therefore invisible, so a wallet that has sold shows a
  blank PNL rather than a fabricated loss. Wallets still holding are unaffected.
  The Fund Flow and PNL tabs carry a standing note when this applies.
