"use server";

import { cookies, headers } from "next/headers";
import {
  buyerRequestSchema,
  installerApplicationSchema,
  normalizePakistaniWhatsapp,
} from "@/lib/schemas";
import { getSupabaseServerClient } from "@/lib/supabase/server";
import { isRateLimited } from "@/lib/rate-limit";
import { isDemoMode } from "@/lib/demo-mode";

export type ActionResult =
  | { ok: true }
  | {
      ok: false;
      fieldErrors?: Record<string, string[]>;
      message: string;
    };

const MIN_SUBMIT_MS = 3000;
const GENERIC_ERROR_MESSAGE = "Something went wrong, please try again.";

/** Logs the real Supabase failure (code, message, hint) without leaking row data or secrets. */
function logSupabaseError(scope: string, error: { code?: string; message?: string; hint?: string | null; details?: string | null }) {
  const code = error.code || "DB_ERROR";
  const reasons: Record<string, string> = {
    "42501": "RLS blocked the insert -> SUPABASE_SERVICE_ROLE_KEY is not the service_role / secret key (probably the anon/publishable key).",
    "PGRST205": "Table not found -> run supabase/schema.sql in the Supabase SQL Editor.",
    "42P01": "Table not found -> run supabase/schema.sql in the Supabase SQL Editor.",
    "PGRST204": "Column mismatch -> the table in Supabase differs from supabase/schema.sql; re-run the schema.",
    "PGRST301": "Invalid API key / JWT -> check SUPABASE_SERVICE_ROLE_KEY on Vercel.",
  };
  console.error(`[${scope}] Supabase insert failed: code=${code} message=${error.message ?? ""} hint=${error.hint ?? ""}`);
  if (reasons[code]) console.error(`[${scope}] Likely cause: ${reasons[code]}`);
}

/**
 * Guarded by BOTH a build-time constant compiled in next.config.ts and runtime
 * checks so production builds (`npm run build` / Vercel) can never enable mock mode.
 */
function isE2eMockActive(): boolean {
  if (process.env.SOLARBOLI_E2E_ALLOWED !== "1") return false;
  if (process.env.SOLARBOLI_BUILD_NODE_ENV === "production") return false;
  // Read runtime NODE_ENV dynamically so Next's build-time DefinePlugin doesn't inline it
  const envObj = globalThis.process?.env as Record<string, string | undefined> | undefined;
  const runtimeNodeEnv = envObj ? envObj["NODE_ENV"] : undefined;
  if (runtimeNodeEnv === "production") return false;
  if (envObj?.["VERCEL"] || envObj?.["VERCEL_ENV"]) return false;
  const flag = envObj?.["E2E_MOCK_DB"];
  return flag === "1" || flag === "fail";
}

async function handleMockDbIfEnabled(
  table: "buyer_requests" | "installer_applications",
): Promise<ActionResult | null> {
  if (!isE2eMockActive()) return null;

  const cookieStore = await cookies();
  const modeOverride = cookieStore.get("e2e_mock_mode")?.value;
  const mode = modeOverride || process.env["E2E_MOCK_DB"];

  if (mode === "fail") {
    console.warn(`[e2e-mock-db] Simulated failure on ${table}`);
    return { ok: false, message: GENERIC_ERROR_MESSAGE };
  }

  const currentCount = Number(cookieStore.get("e2e_mock_inserts")?.value || "0");
  const nextCount = Number.isFinite(currentCount) ? currentCount + 1 : 1;
  cookieStore.set("e2e_mock_inserts", String(nextCount), {
    path: "/",
    httpOnly: false,
    sameSite: "lax",
  });
  console.info(`[e2e-mock-db] Mock insert #${nextCount} into ${table}`);
  return { ok: true };
}

async function getClientIp(): Promise<string> {
  if (isE2eMockActive()) {
    const cookieStore = await cookies();
    const testIp = cookieStore.get("e2e_test_ip")?.value;
    if (testIp) return testIp;
  }
  const hdrs = await headers();
  const forwardedFor = hdrs.get("x-forwarded-for");
  if (forwardedFor) {
    return forwardedFor.split(",")[0]?.trim() || "unknown";
  }
  return hdrs.get("x-real-ip")?.trim() || "unknown";
}

function isSpamSubmission(
  honeypot: string | undefined,
  formLoadedAt: number,
  ip: string,
  bucketPrefix: string,
): boolean {
  if (honeypot && honeypot.trim().length > 0) {
    console.warn(`[anti-spam:${bucketPrefix}] Honeypot filled from ${ip}`);
    return true;
  }

  const elapsed = Date.now() - formLoadedAt;
  if (!Number.isFinite(elapsed) || elapsed < MIN_SUBMIT_MS) {
    console.warn(
      `[anti-spam:${bucketPrefix}] Submitted too fast (${elapsed}ms) from ${ip}`,
    );
    return true;
  }

  if (isRateLimited(`${bucketPrefix}:${ip}`)) {
    console.warn(`[anti-spam:${bucketPrefix}] Rate limit exceeded for ${ip}`);
    return true;
  }

  return false;
}

export async function submitBuyerRequest(
  rawInput: unknown,
): Promise<ActionResult> {
  const parsed = buyerRequestSchema.safeParse(rawInput);
  if (!parsed.success) {
    return {
      ok: false,
      fieldErrors: parsed.error.flatten().fieldErrors as Record<
        string,
        string[]
      >,
      message: "Please check the highlighted fields and try again.",
    };
  }

  const data = parsed.data;
  const ip = await getClientIp();

  if (isSpamSubmission(data.website, data.formLoadedAt, ip, "buyer")) {
    return { ok: true };
  }

  const normalizedWhatsapp = normalizePakistaniWhatsapp(data.whatsapp);
  if (!normalizedWhatsapp) {
    return {
      ok: false,
      fieldErrors: {
        whatsapp: [
          "Enter a valid Pakistani mobile number (e.g. 0300 1234567 or +923001234567).",
        ],
      },
      message: "Please enter a valid Pakistani WhatsApp number.",
    };
  }

  if (isDemoMode()) {
    return { ok: true };
  }

  const mockResult = await handleMockDbIfEnabled("buyer_requests");
  if (mockResult) return mockResult;

  const supabase = getSupabaseServerClient();
  if (!supabase) {
    return { ok: false, message: GENERIC_ERROR_MESSAGE };
  }

  const usableRoofSqFt =
    data.usableRoofNotSure || !data.usableRoofAreaSqFt
      ? null
      : Number(data.usableRoofAreaSqFt.replace(/,/g, ""));
  const sanctionedLoadKw =
    data.sanctionedLoadNotSure || !data.sanctionedLoadKw
      ? null
      : Number(data.sanctionedLoadKw);
  const monthlyBillPkr = Number(data.monthlyBillPkr.replace(/,/g, ""));

  try {
    const { error } = await supabase.from("buyer_requests").insert({
      area: data.area,
      house_type: data.houseType,
      roof_type: data.roofType,
      usable_roof_area_sqft: usableRoofSqFt,
      usable_roof_not_sure: data.usableRoofNotSure,
      roof_ownership_confirmed: data.roofOwnershipConfirmed,
      monthly_bill_pkr: monthlyBillPkr,
      sanctioned_load_kw: sanctionedLoadKw,
      sanctioned_load_not_sure: data.sanctionedLoadNotSure,
      system_type: data.systemType,
      budget_band: data.budgetBand,
      financing_interest: data.financingInterest === "yes",
      timing: data.timing,
      whatsapp: normalizedWhatsapp,
      consent_given: data.consent,
      estimator_suggested_kw: data.suggestedKwNote || null,
    });

    if (error) {
      logSupabaseError("submitBuyerRequest", error);
      return { ok: false, message: GENERIC_ERROR_MESSAGE };
    }
  } catch (err) {
    console.error("[submitBuyerRequest] Unexpected error (network / wrong NEXT_PUBLIC_SUPABASE_URL / paused project?):", err instanceof Error ? err.message : err);
    return { ok: false, message: GENERIC_ERROR_MESSAGE };
  }

  return { ok: true };
}

export async function submitInstallerApplication(
  rawInput: unknown,
): Promise<ActionResult> {
  const parsed = installerApplicationSchema.safeParse(rawInput);
  if (!parsed.success) {
    return {
      ok: false,
      fieldErrors: parsed.error.flatten().fieldErrors as Record<
        string,
        string[]
      >,
      message: "Please check the highlighted fields and try again.",
    };
  }

  const data = parsed.data;
  const ip = await getClientIp();

  if (isSpamSubmission(data.website, data.formLoadedAt, ip, "installer")) {
    return { ok: true };
  }

  const normalizedWhatsapp = normalizePakistaniWhatsapp(data.whatsapp);
  if (!normalizedWhatsapp) {
    return {
      ok: false,
      fieldErrors: {
        whatsapp: [
          "Enter a valid Pakistani mobile number (e.g. 0300 1234567 or +923001234567).",
        ],
      },
      message: "Please enter a valid Pakistani WhatsApp number.",
    };
  }

  if (isDemoMode()) {
    return { ok: true };
  }

  const mockResult = await handleMockDbIfEnabled("installer_applications");
  if (mockResult) return mockResult;

  const supabase = getSupabaseServerClient();
  if (!supabase) {
    return { ok: false, message: GENERIC_ERROR_MESSAGE };
  }

  try {
    const { error } = await supabase.from("installer_applications").insert({
      company_name: data.companyName,
      contact_name: data.contactName,
      whatsapp: normalizedWhatsapp,
      aedb_class: data.aedbClass,
      pec_engineer: data.pecEngineer === "yes",
      areas_served: data.areasServed,
      monthly_installs: Number(data.monthlyInstalls),
      notes: data.notes || null,
      consent_given: data.consent,
    });

    if (error) {
      logSupabaseError("submitInstallerApplication", error);
      return { ok: false, message: GENERIC_ERROR_MESSAGE };
    }
  } catch (err) {
    console.error("[submitInstallerApplication] Unexpected error (network / wrong NEXT_PUBLIC_SUPABASE_URL / paused project?):", err instanceof Error ? err.message : err);
    return { ok: false, message: GENERIC_ERROR_MESSAGE };
  }

  return { ok: true };
}
