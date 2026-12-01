/**
 * lib/sheets.ts
 * Sinkronisasi non-blocking booking baru ke Google Sheets via Google Apps Script Webhook.
 *
 * Keamanan:
 * - Server-only (jangan import di komponen client)
 * - Validasi ketat URL HTTPS script.google.com (cegah SSRF)
 * - Secret diverifikasi di Apps Script via body JSON
 * - Sanitasi Spreadsheet Formula Injection (=, +, -, @, tab, CR)
 * - Dipanggil dari background task (after) sehingga tidak menghambat response booking customer
 * - Timeout 8 detik per percobaan + 1x retry (Apps Script men-dedupe berdasarkan Kode Booking)
 */
import type { BookingInput } from "./validations";
import { getPackageUnitPrice } from "./constants";

export type SheetBookingPayload = BookingInput & {
  bookingId: string;
  bookingCode: string;
  status: "PENDING" | "CONFIRMED" | "CANCELLED";
  created_at: string;
};

const SHEET_TIMEOUT_MS = 8_000;
const SHEET_MAX_ATTEMPTS = 2;

/**
 * Cegah Spreadsheet/Excel Formula Injection pada sel teks bebas.
 * Jika diawali karakter formula (=, +, -, @, tab, CR), awali dengan apostrof (').
 */
export function sanitizeSheetCell(value: string): string {
  const normalized = value.replace(/[\r\n]+/g, " ").trim();
  if (/^[=+\-@\t\r]/.test(normalized)) {
    return `'${normalized}`;
  }
  return normalized;
}

function validateWebhookUrl(rawUrl: string): URL | null {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "https:") return null;
    if (parsed.hostname !== "script.google.com") return null;
    if (!parsed.pathname.startsWith("/macros/")) return null;
    return parsed;
  } catch {
    return null;
  }
}

/**
 * Kirim data booking ke Google Sheets (non-blocking — jika gagal atau belum dikonfigurasi,
 * booking di Supabase tetap berhasil).
 */
export async function appendBookingToGoogleSheets(
  booking: SheetBookingPayload
): Promise<{ success: boolean; skipped?: boolean; error?: string }> {
  const rawWebhookUrl = process.env.GOOGLE_SHEETS_WEBHOOK_URL?.trim();
  const webhookSecret = process.env.GOOGLE_SHEETS_SECRET?.trim();

  if (!rawWebhookUrl || !webhookSecret) {
    return { success: true, skipped: true };
  }

  const webhookUrl = validateWebhookUrl(rawWebhookUrl);
  if (!webhookUrl) {
    console.warn("[Sheets] GOOGLE_SHEETS_WEBHOOK_URL tidak valid (harus https://script.google.com/macros/...).");
    return { success: false, error: "Invalid webhook URL" };
  }

  const createdFormatted = new Date(booking.created_at).toLocaleString("id-ID", {
    timeZone: "Asia/Jakarta",
  });

  const estimasiTotal = getPackageUnitPrice(booking.paket) * booking.jumlah;

  const payload = {
    secret: webhookSecret,
    bookingCode: sanitizeSheetCell(booking.bookingCode),
    nama: sanitizeSheetCell(booking.nama),
    whatsapp: sanitizeSheetCell(booking.whatsapp),
    kotaAsal: sanitizeSheetCell(booking.kotaAsal),
    paket: sanitizeSheetCell(booking.paket),
    tanggal: sanitizeSheetCell(booking.tanggal),
    jam: sanitizeSheetCell(booking.jam),
    jumlah: booking.jumlah,
    jumlahPeserta: booking.jumlahPeserta,
    estimasiTotal,
    catatan: sanitizeSheetCell(booking.catatan || "-"),
    status: booking.status,
    waktuMasuk: sanitizeSheetCell(createdFormatted),
    bookingId: sanitizeSheetCell(booking.bookingId),
  };

  // Apps Script mengunci penulisan (LockService) sehingga saat ramai bisa timeout.
  // Retry aman karena Apps Script men-dedupe berdasarkan Kode Booking.
  const NON_RETRYABLE = /unauthorized|secret not configured|empty request/i;
  let lastError = "Unknown error";

  for (let attempt = 1; attempt <= SHEET_MAX_ATTEMPTS; attempt++) {
    try {
      const response = await fetch(webhookUrl.toString(), {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify(payload),
        redirect: "follow",
        signal: AbortSignal.timeout(SHEET_TIMEOUT_MS),
      });

      const text = await response.text();
      let parsedBody: { ok?: boolean; error?: string } | null = null;
      try {
        parsedBody = JSON.parse(text) as { ok?: boolean; error?: string };
      } catch {
        parsedBody = null;
      }

      if (response.ok && !(parsedBody && parsedBody.ok === false)) {
        return { success: true };
      }

      lastError = parsedBody?.error || `HTTP ${response.status}`;
      if (NON_RETRYABLE.test(lastError)) break;
    } catch (err) {
      lastError = err instanceof Error ? err.message : "Unknown error";
    }

    console.warn(`[Sheets] Percobaan ${attempt}/${SHEET_MAX_ATTEMPTS} gagal:`, lastError);
    if (attempt < SHEET_MAX_ATTEMPTS) {
      await new Promise((resolve) => setTimeout(resolve, 400 + Math.floor(Math.random() * 800)));
    }
  }

  return { success: false, error: lastError };
}

