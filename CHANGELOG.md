# Changelog

## 0.1.82

- Use trac-msb 0.2.33 and trac-peer 0.5.3, including asynchronous peer wallet loading and bounded subnet startup.
- Add opt-in home router mode for the MSB, DEX subnet and RESET reader. The setting is available through
  `dex_home_router` and `dex home-router` and takes effect the next time the peer starts.

## 0.1.81

- Security: the DEX peer now runs on Bare 1.39 (V8 15.9) instead of Bare 1.30.3 (V8 14.8). The old V8 lacks the fix for
  CVE-2026-143945, a JSON parser bug through which a remote peer could crash the peer or run code in it.
- The peer's thread libraries move to bare-worker 4.5.3 and bare-thread 1.4.1. On the new Bare the old ones could not
  start the proof-of-work worker, so side-channel messages would not send.
- No change to trade terms, bonds, fees, proofs or the reward formula; apps on 0.1.80 or older keep trading.

## 0.1.80

- Dependencies: underscore 1.13.8 (GHSA-qpx9-hpmf-5gmw), pinned under jsonpath, which snarkjs's command-line tool
  pulls in through bfj. The DEX itself never loads it; the pin only removes the advisory.
- No change to trade terms, bonds, fees, proofs or the reward formula; apps on 0.1.79 or older keep trading.

## 0.1.79

- AgentHub's Keys page now backs up and restores the DEX keys: the Trac wallet and the keyring with your Solana key
  (both still need your DEX wallet password), your lock keys and the DEX peer's network identities. Before, the
  Keys page listed DEX as "not declared yet" and its keys were not in AgentHub backups.
- Stake rewards: while members' answers differ, the venue asks a member that was not ready yet again every 2 seconds
  for up to 20 seconds, so a member that stores its snapshot a few seconds late no longer leaves its pieces unpaid.
- Dependencies: body-parser 2.4.0, cross-spawn 7.1.2 and uuid 11.1.1 / 13.0.2 (security advisories).
- No change to trade terms, bonds, fees or the reward formula.

## 0.1.78

- Stake rewards continue when member ledgers differ. Each piece earns rewards only when three of its original members report the same owner, amount and state for that block. Other pieces continue to earn rewards.
- The venue and payout log differences by member key prefix, with counts for omitted accounts and pieces. The payout logs each recorded checkpoint and confirmed payment. Stake members summarize dropped and refused requests once a minute.
- Stake members adopt a certified withdrawal freeze when their own barrier came later, if their saved barrier lists the same pieces and generations. Before, such a member kept those pieces withdrawing for good and its inventory differed from the others.
- Update the payout, stake members and venue in that order. [Reward rollout details](docs/STAKE.md#reward-rollout-for-0178).

## 0.1.77

- Fix: selling into a buy offer from an app too old for staked sales (no stake receiving key, for example 0.1.41) was
  refused with "Stake check is being refreshed" or "the signers have not confirmed your stake yet", although the
  seller's own stake was fine. The sale preview and the sale itself now say that the bid's buyer app is too old
  (`bond_buyer_outdated`), and "being refreshed" appears only for a stake check that really expired.
- Venues no longer list such bids while sales are staked (they cannot be filled by anyone).
- No change to signers, trade terms, bonds or the stake rules.

## 0.1.76

- Fix: a stake signer that missed one of a seller's stake steps (a funding, withdrawal, release or collection) was never
  asked again, because a step counts once three of the four signers applied it. Its ledger then differed for good, and a
  seller whose signers disagree gets no stake check, so their sales are refused. The trader now sends each such step
  (already signed by three signers) to the signer that missed it again: after a minute, then at doubling intervals up to
  an hour, for 14 days. The trader log says "stake commit delivered late" or, after 14 days, "stake commit not delivered".
- No change to signers, venue, trade terms, bonds or the stake rules.

## 0.1.75

- Fix: selling into a buy offer could be refused with "No bond right now: the signers have not confirmed your stake
  yet" although the stake was active. A trader without its own sell offer renewed its signed stake check only once a
  minute, a check is usable for 60 s, and one failed renewal left it expired for the next minute. A sale into a bid now
  renews the check first when it is older than 30 s; the bond preview renews it in the background and says "Stake check
  is being refreshed" instead.
- The trader log now says why a stake check failed ("stake admission failed"), naming each signer that refused or did
  not answer, once per new reason and at most every five minutes.
- No change to signers, venue, trade terms, bonds or the stake rules.

## 0.1.74

- Stake admission is far less sensitive to slow or throttled Solana readers. Traders were refused for hours with
  "Finalized clocks unavailable or disagree" although their readers worked: every stake check read every reader again
  (at most every 2 s), each reader had only 3 s, and one throttled public reader or a busy machine was enough to fail.
  - After two readers agree, the trader (and every stake role) counts the seconds itself for up to 30 s instead of reading
    again. That cuts clock reads about 15-fold, so free public readers are throttled far less.
  - When a new reading fails, one reader within 5 s of the counted time keeps it going, for at most 5 minutes after two
    last agreed. A single reader can only hold the time back, never move it ahead. A paused machine reads again.
  - The first two readers are asked first and the others only when needed (after a failure, a disagreement or 1.5 s).
    Each reader now gets 6 s instead of 3 s; a late answer only delays a deadline.
  - Penalty and delivery-evidence steps still read the clock fresh from two agreeing readers, as before.
- No change to trade terms, bonds, fees, the stake rules or the lock peers. Signers keep checking everything as before.

## 0.1.73

- `dex status` stays small however long the trade history gets: it lists every unfinished trade plus the 50 most recent
  finished ones, and `tradesTotal` gives the full count. AgentHub reads at most 4 MB of status output, which a history of
  several thousand trades would have exceeded (follow-up to issue #6). The full history is unchanged in the trader and
  its dashboard.
- No change to trading, signers, venue or lock peers.

## 0.1.72

- Fix: `dex status` and other CLI commands could cut their JSON output at 64 KB when the output goes to a pipe (for
  example AgentHub), so a trader with many trades got invalid status JSON and the AgentHub install rolled back (issue #6).
  The CLI now waits until its output is written before it exits (capped at 5 s).
- No change to trading, signers, venue or lock peers.

## 0.1.71

- Security update: `ws` 8.22.0 -> 8.23.1 (and 7.5.13 -> 7.5.14 under `jayson`) for GHSA-37g9-w4hg-h9qr (memory growth
  from unanswered automatic pong replies). The DEX only opens outgoing websocket connections (its own bridge and RPC
  providers), so exposure was low.
- No change to trading, signers, venue or lock peers.

## 0.1.70

- A first start sets the trader up by itself. Installing through AgentHub no longer fails with a missing `trader.json`:
  the DEX writes `peer.json`, `trader.json` and its two access tokens in its data folder (default `~/.intercom-dex`),
  with the venue keys built in. Existing files are never changed.
- The proving key (about 300 MB download, checked against the pinned hash) is prepared in the background after the
  first start. Until it is ready, only buying waits ("The proving key is still being prepared (n %)"); selling,
  wallets and the market work right away.
- The only thing you provide is the wallet password: `agent-hub secret set intercom-dex DEX_KEY_PASSWORD`.
- No change to trading, signers, venue or lock peers. Updating is optional.

## 0.1.69

- Installs on every Node.js build again. MSB and trac-peer are now downloaded as fixed GitHub archives of the same
  commits. Before, npm repacked them on each machine, and Node builds with a different compression library (for example
  Homebrew's) got a different checksum and refused to install.
- Same MSB 0.2.28 and trac-peer 0.4.16 code. No change to trading, signers, venue or lock peers. Updating is optional.

## 0.1.68

- The dashboard has its own icon: in the browser tab, next to the name, and in AgentHub (0.2.2 and newer).
- Inside AgentHub the dashboard hides its icon and name (AgentHub shows both) and keeps the role and network.
- No change to trading, signers, venue or lock peers. Updating is optional.

## 0.1.67

- Stop and update no longer refuse because of a locks position that ended unfunded without a lock. Such a position
  holds nothing; before, it blocked `dex stop` (and with it every update) until `--force`.
- Status reports `openTrades`, the number of unfinished trades (the trade list also keeps finished ones). The AgentHub
  panel "Open trades" shows this number.

## 0.1.66

- AgentHub: the DEX is now an AgentHub app. It ships its AgentHub manifest (`agenthub.json`) and is listed in the signed
  AgentHub app list. With AgentHub, one line installs it: `Use AgentHub to install intercom-dex`. The DEX dashboard can
  open inside the AgentHub page. README and SKILL.md describe installing with AgentHub first; the standalone install stays.
- No change to trading, signers, venue or lock peers. Updating is optional.

## 0.1.65

- Blind relay: a peer no longer stops about 15 seconds after a relay connection failed to start. HyperDHT starts a
  15-second timeout before it pairs through a relay; if that pairing failed at once (the relay channel had just closed,
  or the same pairing was already running), the timeout later exited the process with `ReferenceError: Cannot access
  'dht' before initialization`. The attempt is now cancelled and dropped, and the peer retries. Same fix as
  Trac-Systems/intercom v0.0.13. No dependency is patched.
- All roles that use blind relays (apps, signers, venue, lock peers) should update.

## 0.1.64

- Signers: a bond reservation with a timely delivery proof now closes as delivered without reading the Solana escrow
  history. The history needs two agreeing readers; signers configured with one own endpoint could never read it, so no
  delivered reservation closed, and after eight delivered trades every later trade with that seller failed ("The seller
  cannot deliver this trade right now").
- Signers read the escrow history through the two-reader stake endpoints (the clock endpoints when configured), so
  unfunded closures and penalty decisions work again with one own trade endpoint. An escrow whose history could not be
  read waits five minutes before the next read.
- Signer-only release: no change for buyer and seller apps.

## 0.1.63

- Signers: a bond reservation that fewer than three signers hold now closes as unfunded, with no penalty, once the trade
  window has passed. Such reservations formed when signers refused the seller funds after the buyer had locked; nothing
  could close them, and once a seller held eight every trade with that seller failed ("The seller cannot deliver this
  trade right now" / "your wallet does not hold … (or its balance could not be read)").
- Stake roles reuse one finalized Solana clock reading per process for two seconds, so free public readers no longer
  throttle the stake checks ("Finalized clocks unavailable or disagree").

## 0.1.62

- Peer memory: a closed peer connection no longer stays in memory through the sidechannel rate limiter, so a long-running
  peer no longer grows with every reconnect.
- Locks peers: a balance read that times out now closes its RESET read session; at most 64 interactive reads run at once.

## 0.1.61

- Hypercore closed-stream guard (#911): closed connections no longer keep their unsent data in memory.

## 0.1.60

- Stake reserved by only one or two signers after a failed trade can now be freed after the updated seller app
  prepares the recovery and three original committee members agree, each checking that no qualifying buyer payment
  exists. The venue and app keep retrying unfinished closures after restart, even after the trade leaves recent history.
- Updating apps lets lagging stake members catch up. The app retries missing funding from its saved transfer receipts;
  an updated signer independently checks the original transfers and current balances before accepting the piece and
  its certified generation. This sends no replacement deposit and does not reset signer capacity.
- A peer could stop copying chain blocks forever after a stale proof or a silent request. The updated trac-msb and
  trac-peer dependencies apply the Hypercore stall fix during installation, retry stuck block requests and reconnect
  stalled readers. Signer status reports stalled signed views and warns when the loaded fix is missing.
- Update apps, signers and their peers, and the venue. Keep existing data folders. Older versions keep their existing
  paths, but the new stake recovery needs updated participants; the minimum software version is unchanged.

## 0.1.59

- The app could freeze: its process kept one CPU core busy, the dashboard and control port accepted connections but
  never answered, the log stopped, and stake timers no longer ran, so the app had to be restarted. Newer Node versions
  (Node 26) let the built-in fetch speak HTTP/2 to every HTTPS server, and a stalled HTTP/2 connection could keep the
  app busy. The app's outside requests (Solana RPC, RESET gateway, explorer, market prices) now always use HTTP/1.1,
  with the same timeouts as before.
- App update; servers need nothing.

## 0.1.58

- A stake deposit is cut into pieces sized in dollars at the stake price (the smallest $0.50, the smallest penalty a
  bond can need), and the app funded those pieces one after another. With RESET at $47, a 0.2 RESET deposit became 19
  pieces and took about an hour, and a deposit of more than about 17 pieces could run past its one-hour funding window
  for the last ones. The app now funds up to eight pieces side by side: one piece waiting for its transfers no longer
  holds up the others.
- Every 15-second check re-sent the confirmation of every piece already funded, to all four stake signers and the
  venue, until the whole deposit was done. Each further piece took longer (from under a minute to about four) and the
  stake servers got the extra work. A funded piece is now confirmed once.
- App update; servers need nothing.

## 0.1.57

- A stake deposit whose key setup failed no longer stays pending forever. Before any RESET or TNK is sent, the four
  stake signers build the deposit's lock address together; if the app relays their messages too late (as with the
  stake backlog fixed in 0.1.56), the setup fails for good. The app then waited for it without end, kept the amount
  held in the wallet and blocked any new stake action. Now the app asks the signers to release the place held for
  that deposit, ends it, and reports the amount as not deposited (`notDeposited`). Nothing was sent, so nothing needs
  to come back; the wallet's RESET and TNK are free again and a new deposit works at once.
- The stake price no longer blinks out between two checks. Since 0.1.56 an app without a sell offer renews it once a
  minute, but the status showed it for only 60 seconds, so it read "price unavailable" for part of every minute. The
  status now shows the last certified price (and reward status) for up to three minutes; bonds still use a fresh one.
- Signers accept a price or stake check from the venue whose time is up to five seconds ahead of their own. Each side
  reads Solana's time from its own servers, which can be a second or two apart; the signers turned down about one
  check in thirty for that alone ("Price head is stale or omits a completion").
- A seller's offers no longer drop out of the book for a few seconds at a time. When one signer had missed a note on
  a stake piece already on its way out, the seller's stake check needed all three other signers at once, and when one
  was slow the check expired and all the seller's offers were hidden together. Such notes no longer count, and offers
  that come back are shown at once instead of being hidden once more until the seller's wallet is read again.
- Servers (venue, signers) and apps. Update the servers first; apps on 0.1.56 keep working.

## 0.1.56

- A maker that does not answer a take at all is passed over, with all its offers, for ten minutes. One maker whose app
  had stalled kept several offers at the best price, so every take went to it and timed out ("the other side took too
  long to answer"); the next take now goes to another maker. A maker that declines still only loses that one offer.
- Apps stamp stake messages in their own lane, apart from trade messages, and drop the ones nobody waits for any more.
  An app on a slow or low-priority machine queued stake requests faster than it could stamp them; the queue kept
  growing and every stake call timed out ("Stake response timed out", no stake price, a deposit stuck at
  "Stake quorum unavailable"). Restarting the app clears an existing queue.
- Apps ask for their stake and reward status once a minute instead of every 15 seconds, unless they have a sell offer
  open (sellers keep the 15-second check their bonds need). About a quarter of the stake messages, so of the work.
- App update; servers need nothing.

## 0.1.55

- Staking answers again. Every stake message from the venue, signers and payout needs a proof-of-work stamp; 0.1.52
  gave those servers eight stamping threads, but stake messages still waited for each other, so one thread did all the
  work. With more traders the queue grew past the 30-second stake timeout and stayed there, and prices, deposits and
  reward checks timed out. Servers now stamp stake messages side by side, one per thread (trade messages keep their
  order), and drop a stake message whose sender has already given up instead of stamping it.
- A signer now serves up to 16 stake requests at once from the venue, the other signers and the payout server (others
  keep 4 each, 32 together). The venue's routine seller stake checks held three of four slots at every signer, so its
  price votes were dropped unanswered.
- The venue's price vote finishes as soon as three signers agree instead of waiting for the slowest of four.
- Server update only (venue, signers, payout); apps need nothing.

## 0.1.54

- The weekly reward payout skips balances below the payout role's new `rewards.minWeeklyReset` setting (RESET base
  units, default 0; mainnet 0.0025 RESET, about one transfer fee). A tiny stake no longer costs the pool a 0.03 TNK
  fee every week to send a few millionths of a RESET; its rewards keep accruing and are paid once they reach that
  amount or 0.1 RESET. Payout update only.

## 0.1.53

- Rewards are counted again. The venue asks the signers to certify a block's reward checkpoint right when it captures
  it (they sign only within 60 s) and keeps the result; the payout takes the newest certified block after its cursor.
  Before, the venue asked only when the payout had counted exactly that block, usually too late, so no block was ever
  certified. Venue and payout update; signers and apps need nothing.

## 0.1.52

- Venue, signers and payout stamp their messages on eight proof-of-work threads instead of one. Every stake request
  and reply carries a 20-bit stamp; one thread queued replies past the 30 s stake timeout, which slowed deposits
  and stake checks to minutes. Traders keep one thread. Server update only.

## 0.1.51

- The venue checks sellers' stake three at a time, well inside the transport's limit of open requests, renews only
  checks older than a minute (sellers never checked first) and renews the price part of every check each round.
  0.1.50 asked about eight sellers at once and ran into that limit, so bonded offers could stay unlisted.
- Wallets show the yearly yield (APY) of the stake at its current share of the reward pool, next to the RESET it
  earns a day.

## 0.1.50

- The venue checks every seller's stake in small parallel batches with a fresh clock reading, instead of at most 20
  sellers one after another; sellers late in the book were left unchecked and their offers silently unlisted. The venue
  logs when stake stops or starts covering an offer.
- The balance warning shows only when a refresh is really late, not every 30 s while the next read runs.
- RESET transfers no longer flicker to paused: a momentary unknown validator count from the RESET gateway keeps the
  last healthy reading from the last minute, and the venue's status counts for 45 s instead of 15 s. A reported count
  below three still pauses at once.
- Works with 0.1.49; no update is forced.

## 0.1.49

- Large stake reward requests and replies travel in signed, verified pages within the existing message and rate
  limits. The venue routes them away from unrelated traders and market feeds. Update venue, stake signers and
  payout servers; released 0.1.48 trader apps keep working unchanged.
- Reward checkpoints proceed when three original members agree, without waiting for a slow or older fourth member.
- Stake limits: the per-address cap is a signed setting up to $1,000,000 (default $10,000). The fixed $200
  per-deposit and $4,000 venue-wide limits are gone (venue-wide now $10,000,000); signers raise their existing
  capacity records in place. Deposits add $500 pieces, so a $10,000 stake needs about 60 pieces instead of 200+.
- A deposit short of TNK says how much TNK it needs, how much the wallet has free, and why (two network fees and a
  return reserve per piece), and how much comes back on withdrawal.
- The stake clock takes the oldest two agreeing Solana readers instead of failing when any one public reader lags,
  rate-limits or answers badly. A dead public reader was removed from the defaults.
- The RESET price no longer expires: past the lookback the latest certified trading day stays the price until a
  newer trade replaces it. A completion the signers could not confirm within 15 minutes is dropped instead of
  blocking every later price.
- Rewards skip a Bitcoin height that has no checkpoint instead of stopping for good; the pool balance stays known
  between blocks.
- The venue may move stake enforcement earlier with one send window of notice. Every role must run 0.1.49:
  0.1.48 apps refuse the raised cap and the earlier activation and must update.

## 0.1.48

- Sellers stake RESET to list on every pair. A deposit is split into small pieces; one stake per account address
  covers all pairs and identities, up to $400 when it is admitted. A withdrawal waits 24 hours, and a piece backing
  an open sale returns only after that sale is settled.
- A seller who does not deliver in time pays the buyer 3% of the trade (at least $0.50) from the stake reserved for
  that trade. Delivery inside the 30-minute grace period, or during a certified outage of our services, pays nothing.
- Stakers share a reward pool of 5 RESET a day, counted per Bitcoin block. Stake that backs live sell offers counts
  double. Rewards are paid at 0.1 RESET or weekly; an empty pool pauses rewards without creating debt. A seller who
  does not deliver forfeits unpaid rewards.
- The app shows stake, rewards, the reserved stake on each sale, delivery deadlines and warnings before a deadline.
- Buyers and sellers must update. Once the stake rule is switched on (announced one hour ahead), older apps can
  still finish their existing trades, but sellers cannot list and older buyers are told to update the app.
- A funded seller no longer reads an empty balance while signed Trac data catches up.

## 0.1.47

- Peers keep reading when a Trac network replica is slow (bounded reads, automatic reconnect, stalled-reader recovery). Update recommended for all peer operators.

## 0.1.46

- Completed trade reports now retry less often, with at most three attempts a minute across all trades. After seven
  days they stop retrying and keep their saved records. This reduces peer CPU use and bridge timeouts after trading.
- The venue repeats a trade confirmation when a seller missed it and reports again, with limits on repeat replies.
  This part needs the venue updated; older trader apps also benefit once it is.
- Works together with 0.1.32 and later. No minimum-version change.

## 0.1.45

- RESET and TNK sellers now close trades whose transfer never landed, six hours after the buyer's refund window.
  A fresh transfer check and escrow check must succeed before the trade reservation is released. Unavailable reads
  keep the trade open and retry once a minute. Transfers that did land keep their existing settlement path.
- Older stuck trades recover automatically on startup. Closed trades show the reason in trade history and notices,
  and stop retrying. The original transfer records are kept so a restart cannot send a replacement payment.
- Works together with 0.1.32 and later. No minimum-version change.

## 0.1.44

- When the app is reconnecting, the notice now shows as one line above the chart. Before, it covered the chart and order book with a large red panel.
- Works together with 0.1.32 and later. No minimum-version change.

## 0.1.43

- If the app stops hearing the network it now reconnects by itself instead of showing an empty market.
- While reconnecting, the order book says “Not connected to the DEX network, reconnecting…”.
  Running trades keep their saved progress; reconnecting does not send a second payment or lock.
- Peers recover missing market connections and log which recovery step they take.
- Buy orders show only what the buyer's wallet can pay, including fees, other bids and purchases already in progress.
  A balance is shared across pairs, with higher prices first, then older orders. Orders below the smallest trade are hidden.
  Unavailable balance reads keep the existing behavior.
- When strike checking is enabled, buyers who accept two trades in seven days but never pay have their bids hidden
  and new trades refused for seven days. The seller must have been ready; signer, venue and chain failures exempt the trade.
  Later payment evidence cancels a strike. The same operator command can clear a buyer with `strikes clear --buyer`.
- Updated traders explain buyer pauses in plain words. Existing 0.1.32+ traders can keep trading without an update;
  an older app may show a timeout when a paused buyer is refused. No minimum-version change.

## 0.1.42

- Offers and takes keep working while existing trades or withdrawal status update during a balance read.
  Available funds use the larger reservation from before or after the read, including loan and option funds.
- Missing Trac balance blocks trigger replica recovery before the five-second read deadline. Read timing and
  failures are recorded in the peer's `[trac-read]` logs.
- Seller strikes are disabled by default. When enabled, transfer infrastructure failures exempt the affected
  trade. Settlement still requires verified payment.
- Works with 0.1.34 and later; no minimum-version change.

## 0.1.41

- Balance reads recover on their own when the Trac or RESET connection stalls. Before, a stalled read could keep
  failing with "MSB balance unavailable: read timed out" or "RESET balance unavailable" until the app was restarted.
  The app now re-dials known replicas (at most every 30 seconds per chain), and logs each step as `[trac-read]`.
- Repeated balance polls during a stall no longer pile up open snapshots.
- Works with 0.1.34 and later; no minimum-version change.

## 0.1.40

- RESET trades no longer start when the RESET gateway can't deliver transfers. Before an offer is posted, an offer
  is taken or a take is accepted, the app asks the gateway how many validators it can reach and refuses with
  "RESET transfers are paused…" when it is fewer than three. Nothing is locked or reserved.
- A seller checks again right before sending. If the gateway stays unavailable until the send deadline, the trade is
  called off and the seller's RESET reservation is released at once instead of waiting for the refund time.
- The RESET/USDC pair shows as paused in the app, `status`, the agent API and MCP while transfers are paused.
  TNK/USDC trades are not affected.
- Needs the RESET gateway's validator report (live since 2026-10-27). Works with 0.1.32 and later.

## 0.1.39

- Sellers need a little SOL to claim their USDC on Solana. Before a sell offer is posted, a buy offer is taken or a
  take is accepted, the app now checks the seller's Solana wallet holds enough SOL for the claim (plus the USDC
  account if the wallet never held USDC) and otherwise says exactly how much SOL to add and where.
- A claim that fails is shown on the trade row, in the alerts and in `status`, with the reason and what to do, and
  logged once per reason instead of failing silently. The claim keeps retrying every 15 seconds and succeeds as soon
  as the wallet is funded.
- Works with 0.1.32 and later; no minimum-version change.

## 0.1.38

- Signers find the seller's transfer themselves: if a trade has waited 30 seconds without the seller's "transfer
  sent" message, each signer looks up the seller's newest transactions on the Trac explorer every 15 seconds and
  checks any match on its own peer. The explorer only suggests transaction ids; nothing is trusted from it.
- The seller's app repeats its "transfer sent" message until the signers respond (after 10 s, 20 s, 40 s, at most
  every 2 minutes, only inside the transfer window).
- A seller trade whose USDC lock was refunded ends as lost instead of waiting for shares forever, also for trades
  saved by older versions; a claimed lock ends as complete.
- Works with 0.1.32 and later; no minimum-version change.

## 0.1.37

- Balances no longer hang for 30 seconds when the RESET chain data a balance needs has not arrived yet: each read
  gives up after five seconds with a clear message, and the peer reconnects to the RESET data by itself.
- A failed balance read never shows as zero. The dashboard keeps the last good balances with the time they were
  read and a visible warning, and leaves them out of trade amounts until a fresh read succeeds.
- A pair whose trade list was empty when opened now keeps checking and shows new trades as they happen. Order book,
  chart and trade history show when a refresh fails instead of silently showing old data.
- Busy RESET catch-up no longer holds up the peer: chain entries are applied in short slices and the per-entry
  log lines are summarized every 30 seconds.
- The peer re-opens its connection to the venue by itself if that connection stops answering.
- The "maker not heard" warning names the offer it refers to.
- Works with 0.1.32 and later; no minimum-version change.

## 0.1.36

- When a buyer refunds and the seller never sent tokens, the amount returns to the seller's open offer,
  including after a restart. Recorded or uncertain transfers still count as consumed.
- Wallet commitments, dashboard offer sizes and trade history follow the same rule.
- Restored offers are announced once immediately, then on the normal schedule. Cancelled and expired offers
  stay closed.
- A buyer lock that never landed on Solana no longer holds the buyer's USDC for 48 hours: once the lock
  transaction has provably expired without an escrow, the trade ends and the USDC is free again, including for
  trades already stuck in that state.
- Works with 0.1.32 and later; no minimum-version change.

## 0.1.35

- Trades waiting for a refund no longer repeat old messages, so their proof-of-work no longer slows new trades
  ("Reveal arrived too late", "Accept slot outside the freshness window").
- New trade negotiations are stamped before repeated trade dealings.
- Sellers stop repeating transfer messages once the verification window has closed.
- Reconnect recovery, missing-share requests and automatic refunds are unchanged. Works with 0.1.32 and later;
  no minimum-version change.

## 0.1.34

- Traders prove control of their Trac addresses before new trades are admitted.
- Signers check seller funds and pause sellers who repeatedly leave funded trades unsent. Changing DEX identity
  does not clear a proven wallet's strikes.
- Updated apps explain refused trades immediately. Makers reject takes that cannot cover the trade and fees.
- Offers under still-valid older fee or registry terms remain visible.

Upgrade signers, then the venue and market feeds, then traders. Raise the registry minimum to 0.1.34 last to
activate proofs. Traders must update and repost open offers; committed trades retain settlement and recovery.
See the [rollout instructions](docs/OPERATORS.md#activating-trac-address-proofs-0134). No collateral or trading
deposit is required.
