export type HubJob = {
  id: string;
  integrationId: string;
  operation: "CHECK" | "PREVIEW" | "RUN" | "RESUME";
};
export function acceptHubAction(
  request: Request,
  adapters: Record<string, (job: HubJob) => Promise<Record<string, unknown>>>,
): Promise<Response>;
export function verifyHubCaller(request: Request): Promise<void>;
