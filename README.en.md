# thailand-post-api

[ภาษาไทย](README.md)

Track Thailand Post parcels through the official API, from TypeScript, JavaScript, Go or Java. Comes with a mock server, so you can start before you have an API key.

```ts
import { ThailandPost } from 'thailand-post-api';

const post = new ThailandPost({ apiKey: process.env.THAILAND_POST_KEY! });
const { items, quota } = await post.track(['RC338848854TH'], 'EN');
items['RC338848854TH'].at(-1)?.phase; // 'delivered'
```

It gets and renews the token, stays under the rate limit (15 calls in 3 seconds gets you blocked for 30), turns Buddhist-year dates into real ones, notices an exhausted quota even when the API answers HTTP 200, and checks the key on webhook calls.

## Install

```sh
npm install github:nuttakulsv/thailand-post-api            # Node 20+
go get github.com/nuttakulsv/thailand-post-api/go@latest
```

Java 17+: `com.github.nuttakulsv:thailand-post-api:v1.0.0` from [JitPack](https://jitpack.io).

```go
items, quota, err := thailandpost.New(key).Track(ctx, thailandpost.English, "RC338848854TH")
```

```java
var events = new ThailandPost(key).track("RC338848854TH").items().get("RC338848854TH");
```

## Without a key

Run `npm install && npm run mock` in a clone, and set `baseUrl: 'http://localhost:9500'`. The eighth digit of the barcode decides how far the parcel is: 0 not found, 1 accepted, 2 in transit, 3 out for delivery, 5 failed attempt, others delivered. Try `EB000000045TH`.

Real keys come from the [dashboard](https://track.thailandpost.co.th/dashboard). Keep them on your server.

## Webhooks

Register your URL and a key in the dashboard, call `subscribe()`, and pass each incoming call to `readWebhook(authorizationHeader, body, webhookKey)`. It throws unless the key is right.

## Good to know

- Up to 1,000 barcodes or 10 receipts per call. Each barcode costs one unit of the daily quota.
- `isBarcode()` checks the check digit offline. `track()` does not insist on it, in case of unusual parcels.
- Create one client and share it. The rate limit is kept per client, so several machines with one key need their own coordination.
- Written from the official guide and tested against the mock. The real servers are checked weekly with a made-up key. It has not been tried with a real key yet, so please open an issue if something differs.

Not affiliated with Thailand Post Co., Ltd. MIT.
