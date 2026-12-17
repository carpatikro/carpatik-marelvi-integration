import { acceptHubAction } from "@/lib/hub-control-agent.mjs";
import { runMarelviSync, previewMarelviSync } from "@/lib/sync.server";
export const runtime = "nodejs";
export const maxDuration = 300;
export async function POST(request: Request) {
  return acceptHubAction(request, {
    marelvi: async (job) => {
      if (job.operation === "CHECK" || job.operation === "PREVIEW")
        return {
          outcome: "completed",
          metrics: await previewMarelviSync(job.operation === "CHECK"),
        };
      if (job.operation !== "RUN")
        throw new Error("CONTROL_OPERATION_UNSUPPORTED");
      const r = await runMarelviSync(),
        metrics = {
          scanned: r.processedCount ?? 0,
          matched: r.matchedCount ?? 0,
          priceChanged: r.priceUpdated ?? 0,
          stockChanges: r.stockUpdated ?? 0,
          errors: r.validationRejectedCount ?? 0,
        };
      if (r.status === "busy") return { outcome: "busy" };
      if (r.dryRun) return { outcome: "idle", metrics };
      if (r.status === "partial")
        return {
          outcome: "failed",
          confirmedFailure: true,
          errorCode: "MARELVI_FEED_PARTIAL_INVALID",
          metrics,
        };
      return {
        outcome: "completed",
        scope: "batch",
        confirmedCompletion: true,
        metrics,
        results: [
          { integrationId: "marelvi", confirmedCompletion: true, metrics },
        ],
      };
    },
  });
}
