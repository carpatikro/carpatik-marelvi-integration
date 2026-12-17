import { createHash, randomUUID } from "node:crypto";
import { prisma } from "@/app/db.server";
import { safeErrorCode } from "@/lib/error-code";
import {
  configuredStockSource,
  parseMarelviFeedWithQuarantine,
  type FeedValidation,
  type MarelviProduct,
} from "@/lib/marelvi";
import {
  findMarelviLocation,
  findMarelviShopifyBatch,
  writeShopifyUpdates,
  type MarelviIdentityIssue,
} from "@/lib/shopify.server";

const BATCH_SIZE = Math.min(
  Math.max(Number(process.env.MARELVI_BATCH_SIZE || 100), 25),
  100,
);

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`MISSING_${name}`);
  return value;
}

function validateFeedUrl(): string {
  const value = required("MARELVI_FEED_URL");
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error("INVALID_MARELVI_FEED_URL");
  }
  if (url.protocol !== "https:" || !/(^|\.)marelvi\.ro$/i.test(url.hostname)) {
    throw new Error("INVALID_MARELVI_FEED_HOST");
  }
  return url.toString();
}

export async function fetchFeed(): Promise<FeedValidation> {
  const url = validateFeedUrl();
  let body = "";
  let contentType = "";
  // Two bounded attempts leave time for Shopify batches within the 300s invocation.
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const response = await fetch(url, {
        cache: "no-store",
        signal: AbortSignal.timeout(60_000),
      });
      if (!response.ok) {
        const code = `MARELVI_FEED_HTTP_${response.status}`;
        await response.body?.cancel();
        if (
          attempt === 0 &&
          (response.status === 408 ||
            response.status === 429 ||
            response.status >= 500)
        ) {
          await new Promise((resolve) => setTimeout(resolve, 2_000));
          continue;
        }
        throw new Error(code);
      }
      contentType = response.headers.get("content-type") || "";
      body = await response.text();
      break;
    } catch (error) {
      const name = error instanceof Error ? error.name : "";
      const transient =
        name === "TimeoutError" ||
        name === "AbortError" ||
        name === "TypeError";
      if (!transient) throw error;
      if (attempt === 1) {
        throw new Error(
          name === "TypeError"
            ? "MARELVI_FEED_NETWORK_ERROR"
            : "MARELVI_FEED_TIMEOUT",
        );
      }
      await new Promise((resolve) => setTimeout(resolve, 2_000));
    }
  }
  if (body.length > 25_000_000) throw new Error("MARELVI_FEED_TOO_LARGE");
  let json: unknown;
  try {
    json = JSON.parse(body);
  } catch {
    throw new Error("MARELVI_FEED_INVALID_JSON");
  }
  if (
    !contentType.toLowerCase().includes("json") &&
    !body.trimStart().startsWith("{")
  ) {
    throw new Error("MARELVI_FEED_NOT_JSON");
  }
  return parseMarelviFeedWithQuarantine(
    json,
    configuredStockSource(process.env.MARELVI_STOCK_SOURCE),
  );
}

function mapForSnapshot(product: MarelviProduct) {
  return {
    sku: product.sku,
    title: product.title || product.sku,
    brand: product.brand,
    availability: product.availability,
    netPrice: product.netPrice.toFixed(2),
    greenFeeNet: product.greenFeeNet.toFixed(2),
    calculatedPrice: product.price?.toFixed(2) ?? null,
    compareAtPrice: product.compareAtPrice?.toFixed(2) ?? null,
    desiredStock: product.stock,
    sourceHash: product.hash,
    lastSeenAt: new Date(),
  };
}

export type MarelviSyncResult = {
  status: "dry_run" | "completed" | "partial" | "busy";
  validationRejectedCount?: number;
  validationIssues?: Record<string, number>;
  dryRun: boolean;
  runId?: string;
  feedCount?: number;
  batchCount?: number;
  processedCount?: number;
  matchedCount?: number;
  unmatchedCount?: number;
  ambiguousCount?: number;
  priceCandidates?: number;
  stockCandidates?: number;
  priceUpdated?: number;
  stockUpdated?: number;
  stockSkipped?: number;
  unmatchedLocationSkuCount?: number;
  identityMismatchCount?: number;
  cycleComplete?: boolean;
  zeroPriceSkus?: string[];
  unmatchedSkus?: string[];
  ambiguousSkus?: string[];
};

export async function runMarelviSync(): Promise<MarelviSyncResult> {
  try {
    return await executeMarelviSync();
  } catch (error) {
    throw new Error(safeErrorCode(error));
  }
}

async function executeMarelviSync(): Promise<MarelviSyncResult> {
  const token = randomUUID();
  const stateId = "primary";
  const now = new Date();
  const lockExpiry = new Date(now.getTime() + 6 * 60 * 1000);
  const maxBatches = Math.min(
    Math.max(Number(process.env.MARELVI_MAX_BATCHES_PER_RUN || 10), 1),
    10,
  );

  await prisma.marelviSyncState.upsert({
    where: { id: stateId },
    create: { id: stateId },
    update: {},
  });
  const lock = await prisma.marelviSyncState.updateMany({
    where: {
      id: stateId,
      OR: [{ lockedUntil: null }, { lockedUntil: { lt: now } }],
    },
    data: { lockToken: token, lockedUntil: lockExpiry },
  });
  if (lock.count !== 1)
    return {
      status: "busy",
      dryRun: process.env.MARELVI_LIVE_SYNC_ENABLED !== "true",
    };

  let runId: string | undefined;
  try {
    const dryRun = process.env.MARELVI_LIVE_SYNC_ENABLED !== "true";
    runId = (
      await prisma.marelviSyncRun.create({
        data: { dryRun },
        select: { id: true },
      })
    ).id;
    const validation = await fetchFeed();
    const feed = validation.products;
    await prisma.marelviSyncRun.update({
      where: { id: runId },
      data: { feedCount: feed.length },
    });
    const state = await prisma.marelviSyncState.findUniqueOrThrow({
      where: { id: stateId },
    });
    const location = await findMarelviLocation();
    let cursor: string | null = state.shopifyCursor;
    let processedCount = 0;
    let matchedCount = 0;
    let unmatchedCount = 0;
    let ambiguousCount = 0;
    let priceCandidates = 0;
    let stockCandidates = 0;
    let priceUpdated = 0;
    let stockUpdated = 0;
    let stockSkipped = 0;
    let unmatchedLocationSkuCount = 0;
    let identityMismatchCount = 0;
    let completedBatches = 0;
    let cycleComplete = false;
    const ambiguousSkus: string[] = [];
    const identityIssues: MarelviIdentityIssue[] = [];
    const zeroPriceSkus = new Set<string>();
    const batchDetails: Array<
      Record<string, number | boolean | string | null>
    > = [];

    for (let batchNo = 0; batchNo < maxBatches; batchNo += 1) {
      const startCursor = cursor;
      const page = await findMarelviShopifyBatch(
        feed,
        cursor,
        location.id,
        BATCH_SIZE,
      );
      completedBatches += 1;
      processedCount += page.processedCount;
      matchedCount += page.matches.length;
      unmatchedCount += page.unmatchedCount;
      ambiguousCount += page.ambiguousSkus.length;
      unmatchedLocationSkuCount += page.unmatchedLocationSkuCount;
      identityMismatchCount += page.identityMismatchCount;
      identityIssues.push(...page.identityIssues);
      ambiguousSkus.push(...page.ambiguousSkus);
      cursor = page.nextCursor;
      cycleComplete = page.cycleComplete;

      const pageProducts = page.matches.map((match) => match.supplier);
      const skus = pageProducts.map((product) => product.sku);
      const snapshots = skus.length
        ? await prisma.marelviProductSnapshot.findMany({
            where: { sku: { in: skus } },
          })
        : [];
      const bySku = new Map(snapshots.map((item) => [item.sku, item]));
      const matches = page.matches.map((match) => {
        const old = bySku.get(match.supplier.sku);
        return {
          ...match,
          needsPriceSync:
            !old || old.lastPriceSyncedHash !== match.supplier.hash,
          needsStockSync:
            !old || old.lastStockSyncedHash !== match.supplier.hash,
        };
      });
      const pending = matches.filter(
        (match) => match.needsPriceSync || match.needsStockSync,
      );
      priceCandidates += pending.filter((match) => match.needsPriceSync).length;
      stockCandidates += pending.filter((match) => match.needsStockSync).length;
      for (const match of matches) {
        if (match.supplier.price === null)
          zeroPriceSkus.add(match.supplier.sku);
      }
      stockSkipped += matches.filter(
        (match) =>
          match.needsStockSync &&
          (!match.inventoryTracked ||
            !match.inventoryLevelActive ||
            match.currentAvailable === null),
      ).length;

      if (!dryRun && pending.length > 0) {
        const written = await writeShopifyUpdates(pending, location.id, runId);
        priceUpdated += written.priceUpdated;
        stockUpdated += written.stockUpdated;
      }

      if (!dryRun) {
        const priceSyncedSkus = new Set(
          matches
            .filter(
              (match) => match.needsPriceSync && match.supplier.price !== null,
            )
            .map((match) => match.supplier.sku),
        );
        const stockSyncedSkus = new Set(
          matches
            .filter(
              (match) =>
                match.needsStockSync &&
                match.inventoryTracked &&
                match.inventoryLevelActive &&
                match.currentAvailable !== null,
            )
            .map((match) => match.supplier.sku),
        );
        const syncedAt = new Date();
        for (const product of pageProducts) {
          const data = mapForSnapshot(product);
          const priceDone = priceSyncedSkus.has(product.sku);
          const stockDone = stockSyncedSkus.has(product.sku);
          await prisma.marelviProductSnapshot.upsert({
            where: { sku: product.sku },
            create: {
              ...data,
              lastPriceSyncedHash: priceDone ? product.hash : null,
              lastStockSyncedHash: stockDone ? product.hash : null,
              lastSyncedAt: priceDone || stockDone ? syncedAt : null,
            },
            update: {
              ...data,
              ...(priceDone ? { lastPriceSyncedHash: product.hash } : {}),
              ...(stockDone ? { lastStockSyncedHash: product.hash } : {}),
              ...(priceDone || stockDone ? { lastSyncedAt: syncedAt } : {}),
            },
          });
        }
      } else {
        for (const product of pageProducts) {
          await prisma.marelviProductSnapshot.upsert({
            where: { sku: product.sku },
            create: mapForSnapshot(product),
            update: mapForSnapshot(product),
          });
        }
      }

      batchDetails.push({
        batch: completedBatches,
        startCursor,
        endCursor: page.nextCursor,
        processedCount: page.processedCount,
        matchedCount: page.matches.length,
        priceCandidates: pending.filter((match) => match.needsPriceSync).length,
        stockCandidates: pending.filter((match) => match.needsStockSync).length,
        cycleComplete: page.cycleComplete,
      });

      // Persist after each batch so a timeout resumes from the next Shopify variant.
      await prisma.marelviSyncState.update({
        where: { id: stateId },
        data: {
          shopifyCursor: cursor,
          lastCycleAt: page.cycleComplete ? new Date() : undefined,
        },
      });
      if (page.cycleComplete || page.processedCount === 0) break;
    }

    await prisma.marelviSyncRun.update({
      where: { id: runId },
      data: {
        status: validation.rejectedCount
          ? "partial"
          : dryRun
            ? "dry_run"
            : "completed",
        errorCode: validation.rejectedCount
          ? "MARELVI_FEED_PARTIAL_INVALID"
          : null,
        completedAt: new Date(),
        processedCount,
        matchedCount,
        unmatchedCount,
        ambiguousCount,
        priceCandidates,
        stockCandidates,
        priceUpdated,
        stockUpdated,
        skippedCount: unmatchedCount + ambiguousCount + stockSkipped,
        details: {
          validationRejectedCount: validation.rejectedCount,
          validationIssues: validation.issues,
          batches: batchDetails,
          unmatchedLocationSkuCount,
          identityMismatchCount,
          // JSON details stay in the dedicated database. Aggregate HTTP/log summaries stay unchanged.
          identityIssues: identityIssues.map((issue) => ({ ...issue })),
          identityIssuesCaptured: identityIssues.length,
          shopifyStartCursor: state.shopifyCursor,
          stockSkipped,
          zeroPriceSkus: Array.from(zeroPriceSkus),
          ambiguousSkus: ambiguousSkus.slice(0, 200),
          shopifyCursor: cursor,
          cycleComplete,
        },
      },
    });

    return {
      status: validation.rejectedCount
        ? "partial"
        : dryRun
          ? "dry_run"
          : "completed",
      validationRejectedCount: validation.rejectedCount,
      validationIssues: validation.issues,
      dryRun,
      runId,
      feedCount: feed.length,
      batchCount: completedBatches,
      processedCount,
      matchedCount,
      unmatchedCount,
      ambiguousCount,
      priceCandidates,
      stockCandidates,
      priceUpdated,
      stockUpdated,
      stockSkipped,
      unmatchedLocationSkuCount,
      identityMismatchCount,
      cycleComplete,
      ambiguousSkus: ambiguousSkus.slice(0, 50),
      zeroPriceSkus: Array.from(zeroPriceSkus).slice(0, 50),
    };
  } catch (error) {
    if (runId) {
      await prisma.marelviSyncRun
        .update({
          where: { id: runId },
          data: {
            status: "failed",
            completedAt: new Date(),
            errorCode: safeErrorCode(error),
          },
        })
        .catch(() => undefined);
    }
    throw new Error(safeErrorCode(error));
  } finally {
    await prisma.marelviSyncState
      .updateMany({
        where: { id: stateId, lockToken: token },
        data: { lockToken: null, lockedUntil: null },
      })
      .catch(() => undefined);
  }
}
export function feedFingerprint(products: MarelviProduct[]): string {
  return createHash("sha256")
    .update(products.map((product) => product.hash).join("|"))
    .digest("hex");
}

// Read-only Hub preview: never calls sync, advances a cursor, or updates snapshots.
export async function previewMarelviSync(checkOnly = false) {
  await prisma.$queryRaw`SELECT 1`;
  const state = await prisma.marelviSyncState.findUnique({
    where: { id: "primary" },
  });
  const location = await findMarelviLocation();
  const validation = await fetchFeed();
  const metrics = {
    scanned: 0,
    matched: 0,
    proposed: 0,
    errors: validation.rejectedCount,
  };
  if (checkOnly) return metrics;
  let cursor = state?.shopifyCursor ?? null;
  const max = Math.min(
    Math.max(Number(process.env.MARELVI_MAX_BATCHES_PER_RUN || 10), 1),
    10,
  );
  for (let batch = 0; batch < max; batch++) {
    const page = await findMarelviShopifyBatch(
      validation.products,
      cursor,
      location.id,
      BATCH_SIZE,
    );
    metrics.scanned += page.processedCount;
    metrics.matched += page.matches.length;
    const skus = page.matches.map((m) => m.supplier.sku);
    const snapshots = await prisma.marelviProductSnapshot.findMany({
      where: { sku: { in: skus } },
    });
    const old = new Map(snapshots.map((x) => [x.sku, x]));
    metrics.proposed += page.matches.filter((m) => {
      const before = old.get(m.supplier.sku);
      return (
        !before ||
        before.lastPriceSyncedHash !== m.supplier.hash ||
        before.lastStockSyncedHash !== m.supplier.hash
      );
    }).length;
    cursor = page.nextCursor;
    if (page.cycleComplete || !page.processedCount) break;
  }
  return metrics;
}
