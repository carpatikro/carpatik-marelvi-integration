# Carpatik – Marelvi Integration

Standalone scheduled integration for Marelvi → Shopify Carpatik (`veprzg-ph.myshopify.com`). It uses the supplier `rss.channel.item[]` JSON feed, Prisma/PostgreSQL for sync state, and Shopify Admin GraphQL API.

## Business rules

- Shopify is the traversal source: process existing Shopify variants in cursor-based batches, then match each SKU against the current Marelvi feed. No product creation.
- A variant is eligible for either price or stock updates only when its SKU exists in the Marelvi feed, it has a unique Shopify SKU match, and it already has an active inventory level at `Rudeni Marelvi depozit`. If both Marelvi EAN and Shopify barcode exist, they must also match. Products that fail any identity check are left unchanged.
- Shopify variants at the Marelvi location whose SKU is absent from the feed are counted for visibility but left unchanged. Supplier feed items without a matching eligible Shopify variant are also left unchanged.
- Selling price is Marelvi `pret_net` × 1.20. The B2B `pret_net` shown for AH611 already includes VAT and green fee, so neither is added again. AH611: 214.55 × 1.20 = 257.46 lei.
- Artificial compare-at price is 10% above calculated selling price.
- Availability mapping: `In stoc` → 10; `Stoc limitat` → 5; `La comanda` / `Comanda speciala` / `In curs de aprovizionare` → 0. The last label was verified in the București feed on 2026-12-14; incoming supply is not currently available inventory. Blank/unknown labels remain quarantined.
- Inventory is queried and written only at the existing `Rudeni Marelvi depozit` location. Products without an active level there are not eligible for either price or stock updates; untracked items are skipped for stock. The sync does not change tracking or activate inventory.
- Missing Marelvi items never cause Shopify stock to be set to zero. Product status and other locations are not changed.
- Invalid feed entries (including empty or unknown availability) are quarantined. Every occurrence of a duplicate SKU is excluded. Valid entries continue through the existing identity checks; rejected products keep their previous Shopify values. Empty feeds, invalid envelopes and feeds without valid products abort the run.
- A run with quarantined entries is `partial`, stores aggregate validation issue counts, and logs `ok:false`, `totalErrors` and `MARELVI_FEED_PARTIAL_INVALID`. It is not a full recovery. No SKU or raw supplier data is added to runtime logs.
- Live writes are disabled unless `MARELVI_LIVE_SYNC_ENABLED=true`. Keep it false through dry-run review and enable only after explicit approval.

## Required Vercel environment variables

Set secrets in Vercel Project → Settings → Environment Variables; never put feed URLs, credentials, or `CRON_SECRET` in Git.

- `DATABASE_URL`: PostgreSQL connection string supplied by the Prisma Postgres integration connected to this Vercel project.
- `DATABASE_URL_POOLED`: existing pooled connection to the same database, preferred for runtime queries when available. Builds/migrations continue to use direct `DATABASE_URL`.
- `MARELVI_FEED_URL`: private HTTPS JSON feed URL from the Marelvi B2B account. The URL is not emitted to logs.
- `MARELVI_STOCK_SOURCE`: explicit warehouse choice: `bucuresti`, `deva` or `radauti`. The current feed provides `disponibilitate_stoc_<warehouse>` rather than the old single `disponibilitate_stoc`. Do not choose or combine warehouses without the merchant's decision. Legacy single-field feeds remain supported when this setting is absent.
- `SHOPIFY_SHOP_DOMAIN`: `veprzg-ph.myshopify.com`.
- `SHOPIFY_CLIENT_ID` and `SHOPIFY_CLIENT_SECRET`: Shopify Dev Dashboard app credentials with the required Admin API scopes.
- `SHOPIFY_INVENTORY_LOCATION_NAME`: `Rudeni Marelvi depozit` (must exist; no other location is used).
- `CRON_SECRET`: long random secret used to protect the cron endpoint.
- `MARELVI_LIVE_SYNC_ENABLED`: `false` initially; leave disabled until dry-run results are reviewed.

## Deployment and database

1. Install dependencies and run `npm run build`.
2. Connect a Prisma Postgres database to this Vercel project so `DATABASE_URL` is available in Production.
3. The deployment build runs `prisma migrate deploy` before compiling the app. The migration only creates the three `Marelvi*` tables used by this integration.
4. Add the remaining secret environment variables in Vercel and deploy.
5. Verify `/api/health`, then invoke `/api/cron/marelvi-sync` with `Authorization: Bearer <CRON_SECRET>` for a dry-run. Vercel Cron also sends this header when `CRON_SECRET` is configured.

The cron runs five minutes after the NOD schedule and processes up to 10 batches of 100 Shopify variants per invocation (configurable with `MARELVI_MAX_BATCHES_PER_RUN`, capped at 10). The opaque Shopify pagination cursor is saved after every batch, so later invocations resume where the previous one stopped. Run summaries include per-batch counts and cycle completion. Shopify writes use only feed-matched variants already assigned to the dedicated Marelvi location and use inventory compare-and-swap values. Errors store safe codes only; API response bodies and the feed URL are not logged.

Incident verified on 2026-12-12: both connection types reached the same database (7,513 snapshots). All 7,494 current feed items use warehouse-specific availability fields; the single field expected by the previous adapter is absent. A protected read-only test of the Bucharest candidate yielded 7,106 valid products and 388 quarantined availability errors; the existing Shopify location and a variant read succeeded. No commercial sync was invoked by the diagnostic and no schema migration ran. The production warehouse choice remains pending the merchant's decision. Earlier database connectivity failures remain a separate historical observation. Prisma connectivity errors now retain safe typed codes, including failures before lock acquisition. Shopify requests and body reads have a bounded 20-second deadline. Next.js was updated to 16.5.1 following its security recommendation; the older Prisma build-tool dependency advisories require a separate major-version migration review.

## Local checks

Production activation on 2026-12-13: the merchant selected **Bucharest** and `MARELVI_STOCK_SOURCE=bucuresti` is configured. PR #3 is merged and deployed. A real live invocation at 11:27:39 UTC processed 1,000 variants in 10 batches, matched 55, and applied 7 price updates and 7 stock updates. The current feed had 7,107 valid entries and 387 quarantined availability errors. The result is partial; rejected products keep prior values and the cursor continues on the established schedule. This activation supersedes the pending-choice note in the historical diagnosis above.

```sh
npm test
npm run build
```

## Private identity diagnostics

From 16 December 2026, completed sync runs persist omitted identities in the existing dedicated database, under MarelviSyncRun.details.identityIssues. Records distinguish missing_from_validated_feed from ean_mismatch and include SKU, Shopify variant/product IDs, title and both observed EANs where available. Missing from the validated feed does not prove that the supplier removed an item: quarantined entries require separate verification.

Run and batch start/end cursors are retained for reproducible inspection. No new endpoint is introduced, and identities are not added to HTTP responses or runtime summaries. The misleading unmatchedSkus empty response placeholder is omitted. Matching, quarantine, price, stock and warning rules are unchanged. Existing historical counts cannot reconstruct identity lists that were never saved.
