import type { UsageRange } from "../usage/contracts";
import type { UsageService } from "../usage/service";
import { fail } from "./security";

const VALID_RANGES = new Set<UsageRange>(["24h", "7d", "30d", "90d"]);

export function createUsageRoutes(usageService: UsageService) {
  return async (request: Request, url: URL): Promise<Response | undefined> => {
    if (url.pathname !== "/api/usage") return undefined;
    if (request.method !== "GET") return fail(405, "METHOD_NOT_ALLOWED");

    const rawRange = url.searchParams.get("range") ?? "30d";
    if (!VALID_RANGES.has(rawRange as UsageRange)) {
      return fail(400, "INVALID_USAGE_RANGE");
    }

    const projectId = url.searchParams.get("projectId")?.trim() || undefined;
    const providerId = url.searchParams.get("providerId")?.trim() || undefined;
    const rawTz = url.searchParams.get("tzOffsetMinutes");
    let tzOffsetMinutes: number | undefined;
    if (rawTz !== null && rawTz !== "") {
      const parsed = Number(rawTz);
      if (!Number.isFinite(parsed) || parsed < -840 || parsed > 840) {
        return fail(400, "INVALID_TIMEZONE_OFFSET");
      }
      tzOffsetMinutes = Math.trunc(parsed);
    }

    const refresh = url.searchParams.get("refresh") === "1" || url.searchParams.get("refresh") === "true";

    const summary = await usageService.getSummary({
      range: rawRange as UsageRange,
      projectId,
      providerId,
      tzOffsetMinutes,
      refresh,
    });
    return Response.json(summary);
  };
}
