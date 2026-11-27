/**
 * app/api/booking/route.ts
 * POST /api/booking — Endpoint penerima booking dari form
 *
 * Alur:
 * 1. Cek Content-Type harus application/json
 * 2. Cek ukuran body (maks 8 KB — cegah payload bombing)
 * 3. Rate limiting berdasarkan IP (anti-spoof + global flood guard)
 * 4. Parse body JSON
 * 5. Validasi server-side via Zod (tanpa bocorkan detail internal)
 * 6. Simpan ke Supabase (dengan graceful fallback)
 * 7. Kirim notifikasi email ke admin
 * 8. Return response ke browser
 */

import { NextRequest, NextResponse } from "next/server";
import { randomBytes } from "node:crypto";
import { BookingSchema } from "@/lib/validations";
import { MAX_UNITS_PER_DAY, getPackageUnitPrice } from "@/lib/constants";
import { supabase } from "@/lib/supabase";
import { sendBookingNotification } from "@/lib/mailer";
import { appendBookingToGoogleSheets } from "@/lib/sheets";
import { verifyTurnstileToken } from "@/lib/turnstile";
import { isRateLimited, extractTrustedIp, MAX_BODY_BYTES } from "@/lib/ratelimit";

// Hanya izinkan method POST
export async function POST(request: NextRequest) {
  // ─── Layer 1: Enforce Content-Type ───────────────────────────────────────
  // Cegah content-type confusion attack
  const contentType = request.headers.get("content-type") ?? "";
  if (!contentType.includes("application/json")) {
    return NextResponse.json(
      { success: false, error: "Content-Type tidak valid." },
      { status: 415 }
    );
  }

  // ─── Layer 1b: Origin / CSRF Guard ───────────────────────────────────────
  const origin = request.headers.get("origin");
  if (origin) {
    try {
      const originHost = new URL(origin).hostname;
      const reqHost = (
        request.headers.get("x-forwarded-host") ||
        request.headers.get("host") ||
        ""
      )
        .split(":")[0]
        .trim();
      const isAllowedOrigin =
        originHost === reqHost ||
        originHost === "localhost" ||
        originHost === "127.0.0.1" ||
        originHost.endsWith(".vercel.app") ||
        originHost.endsWith("wisatamerapi.id") ||
        originHost.endsWith("wisatalavatourmerapi.id");
      if (!isAllowedOrigin) {
        return NextResponse.json(
          { success: false, error: "Origin request tidak diizinkan." },
          { status: 403 }
        );
      }
    } catch {
      return NextResponse.json(
        { success: false, error: "Origin header tidak valid." },
        { status: 403 }
      );
    }
  }

  // ─── Layer 2: Body Size Guard (maks 8 KB) ────────────────────────────────
  // Cegah payload bombing / memory exhaustion sebelum parsing
  const contentLength = request.headers.get("content-length");
  if (contentLength && parseInt(contentLength, 10) > MAX_BODY_BYTES) {
    return NextResponse.json(
      { success: false, error: "Request terlalu besar." },
      { status: 413 }
    );
  }

  // ─── Layer 3: Ekstrak IP dengan Anti-Spoofing ────────────────────────────
  // Di Vercel: IP asli ada di posisi TERAKHIR x-forwarded-for
  // (Vercel edge yang menambahkan — tidak bisa di-spoof oleh client)
  const isVercel = !!process.env.VERCEL;
  const forwardedFor = request.headers.get("x-forwarded-for");
  const ip = extractTrustedIp(forwardedFor, isVercel);

  // ─── Layer 5: Parse Body JSON ─────────────────────────────────────────────
  let body: unknown;
  try {
    // Baca sebagai teks agar ukuran aktual dicek (header Content-Length bisa dihilangkan)
    const raw = await request.text();
    if (Buffer.byteLength(raw, "utf8") > MAX_BODY_BYTES) {
      return NextResponse.json(
        { success: false, error: "Request terlalu besar." },
        { status: 413 }
      );
    }
    body = JSON.parse(raw);
  } catch {
    return NextResponse.json(
      { success: false, error: "Format request tidak valid." },
      { status: 400 }
    );
  }

  // Body harus berupa object (bukan array, null, string, dll)
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return NextResponse.json(
      { success: false, error: "Format request tidak valid." },
      { status: 400 }
    );
  }

  // ─── Layer 5b: Honeypot Anti-Bot Guard ───────────────────────────────────
  const rawRecord = body as Record<string, unknown>;
  if (typeof rawRecord.website === "string" && rawRecord.website.trim().length > 0) {
    return NextResponse.json(
      { success: false, error: "Permintaan ditolak." },
      { status: 400 }
    );
  }

  // ─── Layer 6: Validasi Server-Side (Zod) ─────────────────────────────────
  // TIDAK kirim details[] ke client — cegah info disclosure tentang struktur internal
  const parsed = BookingSchema.safeParse(body);
  if (!parsed.success) {
    const firstError = parsed.error.issues[0]?.message || "Data tidak valid";
    // Log detail error di server untuk debugging, tapi jangan kirim ke client
    console.warn("[API/booking] Validasi gagal:", parsed.error.issues);
    return NextResponse.json(
      { success: false, error: firstError },
      { status: 422 }
    );
  }

  const data = parsed.data;

  // ─── Layer 6a: Verifikasi Cloudflare Turnstile (jika dikonfigurasi) ─────
  const turnstileCheck = await verifyTurnstileToken(data.turnstileToken, ip);
  if (!turnstileCheck.success) {
    return NextResponse.json(
      { success: false, error: turnstileCheck.error || "Verifikasi keamanan gagal." },
      { status: 403 }
    );
  }

  // ─── Layer 6b: Rate Limiting (per-IP + global flood guard) ───────────────
  // Dijalankan SETELAH validasi lolos, sehingga salah ketik form (422) tidak
  // menghabiskan kuota pelanggan sah. Request tak valid sudah murah ditolak (maks 8 KB).
  if (isRateLimited(ip)) {
    return NextResponse.json(
      {
        success: false,
        error: "Terlalu banyak permintaan. Silakan coba lagi dalam 1 jam.",
      },
      { status: 429 }
    );
  }

  // ─── Layer 7: Cek Kuota Unit per Tanggal (Maks 15 unit/hari) ───────────────
  let supabaseReachable = true;
  try {
    const { data: existingBookings, error: quotaErr } = await supabase
      .from("bookings")
      .select("jumlah")
      .eq("tanggal", data.tanggal)
      .neq("status", "CANCELLED");

    if (quotaErr) {
      if (/fetch failed|abort|timeout|ENOTFOUND/i.test(quotaErr.message || "")) {
        supabaseReachable = false;
      }
    } else if (existingBookings) {
      const bookedUnits = existingBookings.reduce((sum, item) => sum + (item.jumlah || 0), 0);
      if (bookedUnits + data.jumlah > MAX_UNITS_PER_DAY) {
        const remaining = Math.max(0, MAX_UNITS_PER_DAY - bookedUnits);
        return NextResponse.json(
          {
            success: false,
            error: remaining > 0
              ? `Slot Jeep untuk tanggal tersebut tersisa ${remaining} unit. Silakan kurangi jumlah Jeep atau pilih tanggal lain.`
              : "Mohon maaf, kuota unit Jeep untuk tanggal tersebut sudah penuh. Silakan pilih tanggal lain.",
          },
          { status: 409 }
        );
      }
    }
  } catch (err) {
    supabaseReachable = false;
    console.warn("[API/booking] Quota check warning:", err);
  }

  // ─── Layer 8: Simpan ke Supabase (dengan graceful fallback jika paused/down) ─
  let bookingId: string;
  let createdAt: string;

  // Buat kode booking rapi, contoh: WM-1120-A7K9M
  const cleanDate = data.tanggal.replace(/-/g, "").slice(4); // MMDD
  const randChars = Array.from(randomBytes(5), (b) => "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"[b % 32]).join("");
  const humanBookingCode = `WM-${cleanDate}-${randChars}`;
  const estimasiTotal = getPackageUnitPrice(data.paket) * data.jumlah;

  // Fallback format catatan apabila skema Supabase belum di-migrate ke kolom terpisah
  const extraMeta = `[JAM: ${data.jam}] [PESERTA: ${data.jumlahPeserta} org] [KOTA: ${data.kotaAsal}]`;
  const combinedCatatan = [
    `[WA: ${data.whatsapp}] [KODE: ${humanBookingCode}]`,
    extraMeta,
    data.catatan ? data.catatan : null,
  ]
    .filter(Boolean)
    .join(" - ");

  if (!supabaseReachable) {
    bookingId = humanBookingCode;
    createdAt = new Date().toISOString();
  } else {
  try {
    let { data: inserted, error: dbError } = await supabase
      .from("bookings")
      .insert({
        booking_code: humanBookingCode,
        nama: data.nama,
        whatsapp: data.whatsapp,
        kota_asal: data.kotaAsal,
        paket: data.paket,
        tanggal: data.tanggal,
        jam: data.jam,
        jumlah: data.jumlah,
        jumlah_peserta: data.jumlahPeserta,
        estimasi_total: estimasiTotal,
        catatan: data.catatan || null,
        status: "PENDING",
        ip_address: ip,
      })
      .select()
      .single();

    // Graceful fallback bertingkat jika sebagian kolom baru belum dimigrasi di Supabase
    if (
      dbError &&
      (dbError.code === "42703" ||
        dbError.code === "PGRST204" ||
        /column|schema cache/i.test(dbError.message || ""))
    ) {
      console.warn("[API/booking] Schema fallback Tier-2 insert:", dbError.message);
      const tier2Catatan = [extraMeta, data.catatan ? data.catatan : null]
        .filter(Boolean)
        .join(" - ");
      const tier2Res = await supabase
        .from("bookings")
        .insert({
          booking_code: humanBookingCode,
          nama: data.nama,
          whatsapp: data.whatsapp,
          paket: data.paket,
          tanggal: data.tanggal,
          jumlah: data.jumlah,
          estimasi_total: estimasiTotal,
          catatan: tier2Catatan,
          status: "PENDING",
          ip_address: ip,
        })
        .select()
        .single();
      inserted = tier2Res.data;
      dbError = tier2Res.error;
    }

    if (
      dbError &&
      (dbError.code === "42703" ||
        dbError.code === "PGRST204" ||
        /column|schema cache/i.test(dbError.message || ""))
    ) {
      console.warn("[API/booking] Schema fallback Tier-3 legacy insert:", dbError.message);
      const legacyRes = await supabase
        .from("bookings")
        .insert({
          nama: data.nama,
          paket: data.paket,
          tanggal: data.tanggal,
          jumlah: data.jumlah,
          catatan: combinedCatatan,
          status: "PENDING",
          ip_address: ip,
        })
        .select()
        .single();
      inserted = legacyRes.data;
      dbError = legacyRes.error;
    }

    if (dbError || !inserted) {
      console.warn("[API/booking] Supabase unavailable/paused, using fallback ID:", dbError?.message || dbError);
      bookingId = humanBookingCode;
      createdAt = new Date().toISOString();
    } else {
      // Post-insert guard untuk mencegah race condition (TOCTOU) kuota 15 unit/hari
      const { data: postCheck } = await supabase
        .from("bookings")
        .select("id, jumlah, created_at")
        .eq("tanggal", data.tanggal)
        .neq("status", "CANCELLED")
        .order("created_at", { ascending: true });

      const totalAfterInsert = (postCheck || []).reduce(
        (sum, item) => sum + (item.jumlah || 0),
        0
      );

      if (totalAfterInsert > MAX_UNITS_PER_DAY) {
        await supabase.from("bookings").delete().eq("id", inserted.id);
        const remainingBefore = Math.max(0, MAX_UNITS_PER_DAY - (totalAfterInsert - data.jumlah));
        return NextResponse.json(
          {
            success: false,
            error:
              remainingBefore > 0
                ? `Slot Jeep untuk tanggal tersebut tersisa ${remainingBefore} unit. Silakan kurangi jumlah Jeep atau pilih tanggal lain.`
                : "Mohon maaf, kuota unit Jeep untuk tanggal tersebut baru saja penuh. Silakan pilih tanggal lain.",
          },
          { status: 409 }
        );
      }

      bookingId = inserted.id;
      createdAt = inserted.created_at;
    }
  } catch (err) {
    console.warn("[API/booking] Supabase connection error, using fallback ID:", err);
    bookingId = humanBookingCode;
    createdAt = new Date().toISOString();
  }
  }

  // ─── Layer 9: Kirim Email Notifikasi Admin & Sinkronisasi ke Google Sheets ──
  // Keduanya tidak blocking — dijalankan paralel agar booking tetap cepat & sukses
  const [emailSettled, sheetsSettled] = await Promise.allSettled([
    sendBookingNotification({
      ...data,
      id: bookingId,
      created_at: createdAt,
    }),
    appendBookingToGoogleSheets({
      ...data,
      bookingId,
      bookingCode: humanBookingCode,
      status: "PENDING",
      created_at: createdAt,
    }),
  ]);

  if (emailSettled.status === "fulfilled" && !emailSettled.value.success) {
    console.warn("[API/booking] Email gagal terkirim:", emailSettled.value.error);
  } else if (emailSettled.status === "rejected") {
    console.warn("[API/booking] Email error:", emailSettled.reason);
  }

  if (sheetsSettled.status === "fulfilled" && !sheetsSettled.value.success) {
    console.warn("[API/booking] Google Sheets sync gagal:", sheetsSettled.value.error);
  } else if (sheetsSettled.status === "rejected") {
    console.warn("[API/booking] Google Sheets error:", sheetsSettled.reason);
  }

  // ─── Layer 10: Return Sukses ──────────────────────────────────────────────
  return NextResponse.json(
    {
      success: true,
      bookingId: bookingId,
      bookingCode: humanBookingCode,
      message: `Booking berhasil dicatat dengan kode ${humanBookingCode}. Admin akan segera menghubungi Anda via WhatsApp.`,
    },
    { status: 201 }
  );
}

// Method lain ditolak
export async function GET() {
  return NextResponse.json({ error: "Method Not Allowed" }, { status: 405 });
}


