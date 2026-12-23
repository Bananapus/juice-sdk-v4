---
"@bananapus/nana-sdk-core": minor
---

A wallet that cannot pay is told so from its balance, before it signs. `reviewPlan` refuses a Relayr round, before the fee bound and the review, when no payment chain holds more ETH than the round's calls carry (or any ETH, for calls that carry none). A direct send and the Relayr payment name the shortfall, "Not enough ETH on Base. This sends 0.5 ETH and this wallet holds 0.02 ETH.", when the check before the wallet fails and the balance is below the amount; the review-time simulation shows the same line as a failed simulation. This replaces the match on a node's "insufficient funds" text, which a gateway that words every failure alike never returns. A balance that cannot be read refuses nothing.

New exports from `/review`: `unaffordableRelayrPayments(payments, account, clientFor)` lists the quoted chains the wallet is known not to afford and refuses when that is all of them; `requireRelayrFunds`; `ethAmount`. `FundingChainOption` takes `unaffordable`: `requireFundingChainSelection` never preselects such a chain and refuses it if chosen, so a chooser should show it disabled.
