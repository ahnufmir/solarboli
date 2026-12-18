import "server-only";

import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { isDemoMode } from "@/lib/demo-mode";

/**
 * True when real (non-placeholder) Supabase server environment variables are configured.
 */
export function hasSupabaseEnv(): boolean {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL?.trim();
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();
  if (!url || !serviceKey) return false;
  if (
    url.includes("your-project-ref") ||
    serviceKey.includes("your-service-role-key")
  ) {
    return false;
  }
  return url.startsWith("https://") || url.startsWith("http://");
}

/**
 * Server-only Supabase admin client using SUPABASE_SERVICE_ROLE_KEY.
 * Returns null when env vars are not configured so callers can fail gracefully.
 */
export function getSupabaseServerClient(): SupabaseClient | null {
  if (!hasSupabaseEnv()) {
    if (!isDemoMode()) {
      console.error(
        "[supabase/server] Supabase env missing and demo mode off: set SOLARBOLI_DEMO_MODE=1 or add Supabase keys",
      );
    }
    return null;
  }

  const url = process.env.NEXT_PUBLIC_SUPABASE_URL!.trim();
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY!.trim();

  warnIfNotServiceKey(serviceKey);

  return createClient(url, serviceKey, {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
    },
  });
}

/** Most common misconfiguration: pasting the anon/publishable key instead of the service_role/secret key. */
function warnIfNotServiceKey(key: string) {
  if (key.startsWith("sb_publishable_")) {
    console.error("[supabase/server] SUPABASE_SERVICE_ROLE_KEY is a publishable key. Use the secret key (sb_secret_...) or legacy service_role key.");
    return;
  }
  const parts = key.split(".");
  if (parts.length === 3) {
    try {
      const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
      if (payload?.role && payload.role !== "service_role") {
        console.error(`[supabase/server] SUPABASE_SERVICE_ROLE_KEY has role "${payload.role}", expected "service_role". Inserts will be blocked by RLS.`);
      }
    } catch {
      /* not a JWT, ignore */
    }
  }
}
