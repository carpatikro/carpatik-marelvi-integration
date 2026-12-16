-- Read-only inspection in the existing Marelvi database. No catalog or sync state changes.
-- Null captured counts mean the older run did not retain identities; they do not mean zero issues.
SELECT id, "startedAt", "completedAt", status, "unmatchedCount",
       details->>'unmatchedLocationSkuCount' AS missing_from_validated_feed,
       details->>'identityMismatchCount' AS ean_mismatches,
       details->>'identityIssuesCaptured' AS identities_captured
FROM "MarelviSyncRun"
ORDER BY "startedAt" DESC
LIMIT 20;

-- Run separately after a completed automatic invocation of the updated version.
SELECT r.id AS run_id, r."startedAt", r."completedAt",
       issue->>'reason' AS reason, issue->>'sku' AS sku, issue->>'title' AS title,
       issue->>'variantId' AS variant_id, issue->>'productId' AS product_id,
       issue->>'shopifyEan' AS shopify_ean, issue->>'feedEan' AS marelvi_ean
FROM "MarelviSyncRun" r
CROSS JOIN LATERAL jsonb_array_elements(COALESCE(r.details->'identityIssues', '[]'::jsonb)) issue
WHERE r."startedAt" >= now() - interval '24 hours'
ORDER BY r."startedAt" DESC, issue->>'reason', issue->>'sku';
