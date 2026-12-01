/**
 * app/api/keep-alive/route.ts
 * GET /api/keep-alive — dipanggil Vercel Cron 1x/hari (lihat vercel.json).
 * Melakukan query ringan ke Supabase agar project Free Plan tidak di-pause otomatis
 * setelah 7 hari tanpa aktivitas.
 *
 * Jika env CRON_SECRET diisi di Vercel, Vercel Cron otomatis mengirim
 * `Authorization: Bearer <CRON_SECRET>` dan request lain ditolak.
 */
import { NextRequest, NextResponse } from "next/server";
import { supabase } from "@/lib/supabase";

export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "no-store" };

export async function GET(request: NextRequest) {
  const secret = process.env.CRON_SECRET;
  if (secret && request.headers.get("authorization") !== `Bearer ${secret}`) {
    return NextResponse.json({ ok: false, error: "Unauthorized" }, { status: 401, headers: NO_STORE });
  }

  try {
    const { error } = await supabase.from("bookings").select("id").limit(1);
    if (error) {
      console.warn("[keep-alive] Supabase query error:", error.message);
      return NextResponse.json({ ok: false, reachable: false }, { status: 200, headers: NO_STORE });
    }
    return NextResponse.json({ ok: true, reachable: true }, { status: 200, headers: NO_STORE });
  } catch (err) {
    console.warn("[keep-alive] Supabase exception:", err);
    return NextResponse.json({ ok: false, reachable: false }, { status: 200, headers: NO_STORE });
  }
}
