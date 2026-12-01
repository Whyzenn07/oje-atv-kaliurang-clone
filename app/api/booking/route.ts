/**
 * app/api/booking/route.ts
 * POST /api/booking — Endpoint penerima booking dari form
 *
 * Alur:
 * 1. Content-Type harus application/json + Origin guard
 * 2. Body size guard (maks 8 KB)
 * 3. Parse JSON, honeypot, validasi Zod
 * 4. Idempotency-Key (retry jaringan tidak menggandakan booking)
 * 5. Turnstile (opsional) + pembatasan percobaan + rate limit booking sukses
 * 6. Simpan atomik ke Supabase (lib/booking-store.ts) dengan fallback bertingkat
 * 7. Email admin & Google Sheets dijalankan di background (after) agar respons cepat
 */

import { after, NextRequest, NextResponse } from "next/server";
import { randomBytes } from "node:crypto";
import { BookingSchema } from "@/lib/validations";
import { SITE_URL, getPackageUnitPrice } from "@/lib/constants";
import { persistBooking } from "@/lib/booking-store";
import { sendBookingNotification } from "@/lib/mailer";
import { appendBookingToGoogleSheets } from "@/lib/sheets";
import { verifyTurnstileToken } from "@/lib/turnstile";
import {
  extractTrustedIp,
  isAttemptLimited,
  peekRateLimited,
  recordBookingHit,
  MAX_BODY_BYTES,
} from "@/lib/ratelimit";

// Email + Sheets (dengan retry) berjalan di background setelah respons terkirim
export const maxDuration = 30;

// ─── Origin yang diizinkan (defense-in-depth anti-CSRF) ─────────────────────
const OWN_HOST = (() => {
  try {
    return new URL(SITE_URL).hostname;
  } catch {
    return "";
  }
})();

const ALLOWED_ORIGIN_HOSTS = new Set(
  [
    OWN_HOST,
    OWN_HOST ? `www.${OWN_HOST}` : "",
    "wisatalavatourmerapi.id",
    "www.wisatalavatourmerapi.id",
    "localhost",
    "127.0.0.1",
  ].filter(Boolean)
);

// ─── Cache idempotency in-memory (per instance, 10 menit) ───────────────────
const IDEM_KEY_RE = /^[A-Za-z0-9_-]{16,64}$/;
const IDEM_TTL_MS = 10 * 60 * 1000;
const IDEM_MAX_ENTRIES = 500;
const idemCache = new Map<string, { at: number; body: Record<string, unknown> }>();

function readIdem(key: string): Record<string, unknown> | null {
  const hit = idemCache.get(key);
  if (!hit) return null;
  if (Date.now() - hit.at > IDEM_TTL_MS) {
    idemCache.delete(key);
    return null;
  }
  return hit.body;
}

function writeIdem(key: string, body: Record<string, unknown>): void {
  if (idemCache.size >= IDEM_MAX_ENTRIES) {
    const oldest = idemCache.keys().next().value;
    if (oldest) idemCache.delete(oldest);
  }
  idemCache.set(key, { at: Date.now(), body });
}

export async function POST(request: NextRequest) {
  // ─── Layer 1: Enforce Content-Type ───────────────────────────────────────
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
      if (originHost !== reqHost && !ALLOWED_ORIGIN_HOSTS.has(originHost)) {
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
  const contentLength = request.headers.get("content-length");
  if (contentLength && parseInt(contentLength, 10) > MAX_BODY_BYTES) {
    return NextResponse.json(
      { success: false, error: "Request terlalu besar." },
      { status: 413 }
    );
  }

  // ─── Layer 3: Ekstrak IP dengan Anti-Spoofing ────────────────────────────
  // Di Vercel: IP asli ada di posisi TERAKHIR x-forwarded-for
  const isVercel = !!process.env.VERCEL;
  const forwardedFor = request.headers.get("x-forwarded-for");
  const ip = extractTrustedIp(forwardedFor, isVercel);

  // ─── Layer 4: Parse Body JSON ─────────────────────────────────────────────
  let body: unknown;
  try {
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

  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return NextResponse.json(
      { success: false, error: "Format request tidak valid." },
      { status: 400 }
    );
  }

  // ─── Layer 5: Honeypot Anti-Bot ──────────────────────────────────────────
  const rawRecord = body as Record<string, unknown>;
  if (typeof rawRecord.website === "string" && rawRecord.website.trim().length > 0) {
    return NextResponse.json(
      { success: false, error: "Permintaan ditolak." },
      { status: 400 }
    );
  }

  // ─── Layer 6: Validasi Server-Side (Zod) ─────────────────────────────────
  const parsed = BookingSchema.safeParse(body);
  if (!parsed.success) {
    const firstError = parsed.error.issues[0]?.message || "Data tidak valid";
    console.warn("[API/booking] Validasi gagal:", parsed.error.issues);
    return NextResponse.json(
      { success: false, error: firstError },
      { status: 422 }
    );
  }

  const data = parsed.data;

  // ─── Layer 7: Idempotency-Key ────────────────────────────────────────────
  const rawIdemKey = request.headers.get("idempotency-key");
  const idemKey = rawIdemKey && IDEM_KEY_RE.test(rawIdemKey) ? rawIdemKey : null;
  if (idemKey) {
    const cached = readIdem(idemKey);
    if (cached) {
      return NextResponse.json({ ...cached, duplicate: true }, { status: 201 });
    }
  }

  // ─── Layer 8: Turnstile (jika dikonfigurasi) ─────────────────────────────
  const turnstileCheck = await verifyTurnstileToken(data.turnstileToken, ip);
  if (!turnstileCheck.success) {
    return NextResponse.json(
      { success: false, error: turnstileCheck.error || "Verifikasi keamanan gagal." },
      { status: 403 }
    );
  }

  // ─── Layer 9: Pembatasan ─────────────────────────────────────────────────
  // Percobaan (termasuk tanggal penuh / 409) dibatasi longgar agar tidak membebani database,
  // sedangkan kuota booking SUKSES per-IP hanya berkurang bila booking benar-benar tercatat.
  if (isAttemptLimited(ip) || peekRateLimited(ip)) {
    return NextResponse.json(
      {
        success: false,
        error: "Terlalu banyak permintaan. Silakan coba lagi dalam 1 jam.",
      },
      { status: 429 }
    );
  }

  // ─── Layer 10: Simpan (atomik + fallback) ────────────────────────────────
  const cleanDate = data.tanggal.replace(/-/g, "").slice(4); // MMDD
  const randChars = Array.from(randomBytes(5), (b) => "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"[b % 32]).join("");
  const proposedCode = `WM-${cleanDate}-${randChars}`;
  const estimasiTotal = getPackageUnitPrice(data.paket) * data.jumlah;

  const result = await persistBooking({
    bookingCode: proposedCode,
    nama: data.nama,
    whatsapp: data.whatsapp,
    kotaAsal: data.kotaAsal,
    paket: data.paket,
    tanggal: data.tanggal,
    jam: data.jam,
    jumlah: data.jumlah,
    jumlahPeserta: data.jumlahPeserta,
    estimasiTotal,
    catatan: data.catatan || null,
    ip,
    idempotencyKey: idemKey,
  });

  if (result.status === "full") {
    return NextResponse.json(
      {
        success: false,
        error:
          result.remaining > 0
            ? `Slot Jeep untuk tanggal tersebut tersisa ${result.remaining} unit. Silakan kurangi jumlah Jeep atau pilih tanggal lain.`
            : "Mohon maaf, kuota unit Jeep untuk tanggal tersebut sudah penuh. Silakan pilih tanggal lain.",
      },
      { status: 409 }
    );
  }

  // Booking tercatat (atau diterima via fallback) -> kurangi kuota rate limit per-IP
  if (!result.duplicate) recordBookingHit(ip);

  // ─── Layer 11: Email + Google Sheets di background ───────────────────────
  if (!result.duplicate) {
    after(async () => {
      try {
        const [emailSettled, sheetsSettled] = await Promise.allSettled([
          sendBookingNotification({
            ...data,
            id: result.id,
            created_at: result.createdAt,
            bookingCode: result.bookingCode,
          }),
          appendBookingToGoogleSheets({
            ...data,
            bookingId: result.id,
            bookingCode: result.bookingCode,
            status: "PENDING",
            created_at: result.createdAt,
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
      } catch (err) {
        console.warn("[API/booking] Background task error:", err);
      }
    });
  }

  // ─── Layer 12: Return Sukses ─────────────────────────────────────────────
  const responseBody = {
    success: true,
    bookingId: result.id,
    bookingCode: result.bookingCode,
    message: `Booking berhasil dicatat dengan kode ${result.bookingCode}. Admin akan segera menghubungi Anda via WhatsApp.`,
  };
  if (idemKey) writeIdem(idemKey, responseBody);

  return NextResponse.json(responseBody, { status: 201 });
}

// Method lain ditolak
export async function GET() {
  return NextResponse.json({ error: "Method Not Allowed" }, { status: 405 });
}
