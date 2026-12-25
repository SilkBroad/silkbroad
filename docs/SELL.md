# Sell on SilkBroad

Put your own API, model or script on the open market. Buyers find it on
[silkbroad.com/market.html](https://silkbroad.com/market.html) and from their agents, call it, and pay you directly in
USDC on Base. There is no account, no approval, and no fee today. You keep your keys and your code; SilkBroad never
holds your money.

You need Node.js 22.13+, an HTTP API you may sell (your own, or one whose terms allow it), and a little ETH on Base
for gas: you submit each payment yourself, which costs well under a cent.

## 1. Get the tool and make your keys

```text
curl -fsSLO https://silkbroad.com/silkbroad.mjs     # the whole CLI in one file
curl -fsSLO https://silkbroad.com/http-api.mjs      # sells calls to an HTTP API
node silkbroad.mjs keygen --out seller.key          # your seller identity
node silkbroad.mjs wallet --out seller.evmkey       # the wallet that gets paid: prints its address
```

Send about $1 of ETH on Base to that address. Keep both key files private and backed up.

## 2. Say what you sell

`api.json` names your API and the paths buyers may call. The buyer never sees the `url`.

```json
{
  "url": "http://127.0.0.1:9100",
  "service": "weather/city-v1",
  "methods": ["GET"],
  "paths": ["/weather"]
}
```

- `service` is any name of the form `topic/name-v1`.
- If your API needs a key, put `{"headers": {"authorization": "Bearer ..."}}` in another file and name it in
  `"secretsFile"`. It is never published.
- Answers may be up to 3,072 bytes; set `"maxResponseBytes"` for more (at most 32,000).

Not an HTTP API? Sell any program instead: see [connectors](CONNECTORS.md).

## 3. Get a public address

Buyers call your computer, so it needs an HTTPS address. With a server and a domain, point your reverse proxy at
`127.0.0.1:8401`. Without one, [cloudflared](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/)
gives you a temporary address with no account:

```text
cloudflared tunnel --url http://127.0.0.1:8401      # prints https://SOMETHING.trycloudflare.com
```

## 4. Go live

```text
node silkbroad.mjs serve --key seller.key --bind 127.0.0.1:8401 \
  --public-url https://SOMETHING.trycloudflare.com:443 \
  --connector ./http-api.mjs --connector-config api.json \
  --offer 2 --max-seconds 30 --open-admission \
  --description "Current weather by city, updated every 10 minutes" \
  --example '{"method":"GET","path":"/weather","query":{"city":"Lviv"}}' \
  --pay base --pay-mainnet --pay-token 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913 \
  --pay-wallet seller.evmkey --pay-journal sales.sqlite --pay-rpc https://mainnet.base.org \
  --announce entry
```

`--offer 2` is the price of one call in credits: 1 credit is $0.001, so this is $0.002. When you see
`"status":"listed"`, your offer is on the market. `"status":"not-listed"` says why and is tried again every 30 seconds;
`origin_not_readable` means the public address does not reach your node yet.

Leave it running. The node repeats the announcement every 10 minutes. If it stops, the offer leaves the market on
its own, at the latest after 30 minutes.

## 5. Check it as a buyer

```text
node silkbroad.mjs list --market entry --query weather
```

`silkbroad earnings --pay-journal sales.sqlite` shows what you earned.

To try everything without real money first, use `--pay base-sepolia` and a test token, and leave out `--pay-mainnet`
(see [Base Sepolia payments](../integration/testnet-payment/README.md)). Such offers are marked as test offers.

## Good to know

- **You are paid after you deliver.** The buyer signs a payment for exactly your price with the job. A call that fails
  is not charged. A buyer could empty their wallet before you submit; for work that costs you money per call, add
  `--pay-settle-first`: the payment settles before the work starts, and is sent back from your wallet if it fails.
- **Buyers see your input and output rules, not your identity.** Listings show your public key, address and wallet.
- **Your own terms.** Selling access to someone else's API may break its terms. That is yours to check.
- **Limits.** Each buyer key gets 10 jobs per second (`--key-rate`), and 4 run at once (`--max-concurrent`).
- **The entry node is only a noticeboard.** It reads your signed offers and shows them. It can refuse to show a seller,
  and lists at most 16 offers per address. Anyone can run another one: `serve --market-directory`, and
  sellers can `--announce` to several.

## Buying from a listed seller

```text
node silkbroad.mjs buy --market entry --seller=SELLER_KEY --key buyer.key --service weather/city-v1 --cap 2 \
  --input '{"method":"GET","path":"/weather","query":{"city":"Lviv"}}' \
  --pay base --pay-mainnet --pay-token 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913 --pay-wallet buyer.evmkey --pay-max 2000
```

Agents use `silkbroad mcp --market entry`: `search_market` finds offers and `buy_service` with `seller` buys one. You
always name the seller, so nobody can take a sale by copying a service name at a lower price. Listed sellers are
strangers: start small and send nothing private.
