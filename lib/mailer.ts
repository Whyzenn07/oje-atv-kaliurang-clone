/**
 * lib/mailer.ts
 * Kirim email notifikasi ke admin via Resend
 * Resend adalah layanan email transaksional gratis (100 email/hari)
 *
 * Keamanan:
 * - In-memory email rate limit: maks 8 email/menit (cegah Resend flood)
 * - Deduplication: booking nama+tanggal sama dalam 5 menit hanya 1 email
 */
import { Resend } from "resend";
import type { BookingInput } from "./validations";

// Lazy — Resend hanya diinisialisasi saat fungsi dipanggil, bukan saat build
let _resend: Resend | null = null;
function getResend(): Resend {
  if (_resend) return _resend;
  const key = process.env.RESEND_API_KEY;
  if (!key) throw new Error("[Mailer] RESEND_API_KEY belum diset di environment variables.");
  _resend = new Resend(key);
  return _resend;
}

const ADMIN_EMAIL = process.env.ADMIN_EMAIL || "admin@ojeatvkaliurang.com";
const FROM_EMAIL = process.env.RESEND_FROM_EMAIL || "booking@ojeatvkaliurang.com";

// ─── Email Rate Limiter ────────────────────────────────────────────────────
// Cegah flood inbox admin + Resend API limit (10 req/s, 100 email/hari)
let emailCount = 0;
let emailWindowResetAt = Date.now() + 60_000;
const MAX_EMAILS_PER_MINUTE = 8;

// ─── Deduplication Guard ───────────────────────────────────────────────────
// Booking dengan nama+tanggal sama dalam 5 menit hanya kirim 1 email
const recentBookings = new Map<string, number>(); // key => timestamp

/** Escape karakter HTML agar input pengguna tampil sebagai teks biasa */
function esc(value: string): string {
  const map: Record<string, string> = {
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  };
  return value.replace(/[&<>"']/g, (ch) => map[ch]);
}

/** Hilangkan line break agar aman dipakai di subject email */
function oneLine(value: string): string {
  return value.replace(/[\r\n]+/g, " ");
}
const DEDUP_WINDOW_MS = 5 * 60_000; // 5 menit

function isEmailAllowed(dedupeKey: string): { allowed: boolean; reason?: string } {
  const now = Date.now();

  // Reset window jika sudah expired
  if (now > emailWindowResetAt) {
    emailCount = 0;
    emailWindowResetAt = now + 60_000;
  }

  // Cek rate limit per menit
  if (emailCount >= MAX_EMAILS_PER_MINUTE) {
    return { allowed: false, reason: `Rate limit: maks ${MAX_EMAILS_PER_MINUTE} email/menit` };
  }

  // Cek deduplication
  const lastSent = recentBookings.get(dedupeKey);
  if (lastSent && now - lastSent < DEDUP_WINDOW_MS) {
    return { allowed: false, reason: `Duplikat booking terdeteksi dalam ${DEDUP_WINDOW_MS / 60_000} menit` };
  }

  // Lulus semua cek
  emailCount++;
  recentBookings.set(dedupeKey, now);

  // Cleanup expired dedup entries
  for (const [k, ts] of recentBookings.entries()) {
    if (now - ts > DEDUP_WINDOW_MS) recentBookings.delete(k);
  }

  return { allowed: true };
}


/**
 * Kirim notifikasi email ke admin setelah booking baru masuk
 */
export async function sendBookingNotification(
  booking: BookingInput & { id: string; created_at: string; bookingCode?: string }
): Promise<{ success: boolean; error?: string }> {
  // ─── Guard: Email rate limit + deduplication ─────────────────────────────
  const dedupeKey = `${booking.nama.toLowerCase().trim()}|${booking.tanggal}|${booking.paket}|${booking.jumlah}`;
  const guard = isEmailAllowed(dedupeKey);
  if (!guard.allowed) {
    console.warn("[Mailer] Email diblokir:", guard.reason);
    // Return true agar booking tetap sukses di sisi user — hanya email yang diskip
    return { success: true };
  }

  const tanggalFormatted = new Date(`${booking.tanggal}T00:00:00+07:00`).toLocaleDateString("id-ID", {
    timeZone: "Asia/Jakarta",
    weekday: "long",
    year: "numeric",
    month: "long",
    day: "numeric",
  });

  const createdFormatted = new Date(booking.created_at).toLocaleString("id-ID", {
    timeZone: "Asia/Jakarta",
  });

  // Kode yang sama persis dengan yang dilihat customer (resi/WhatsApp/Google Sheets)
  const displayCode = booking.bookingCode || booking.id.substring(0, 8).toUpperCase();

  const normalizedWa = booking.whatsapp.startsWith("0")
    ? `62${booking.whatsapp.slice(1)}`
    : booking.whatsapp;

  const html = `
<!DOCTYPE html>
<html lang="id">
<head>
  <meta charset="UTF-8">
  <style>
    body { font-family: Arial, sans-serif; background: #f5f5f5; margin: 0; padding: 20px; }
    .container { max-width: 580px; margin: 0 auto; background: #fff; border-radius: 12px; overflow: hidden; box-shadow: 0 4px 20px rgba(0,0,0,0.08); }
    .header { background: linear-gradient(135deg, #1c1c1c 0%, #b51b41 100%); color: white; padding: 28px 32px; }
    .header h1 { margin: 0; font-size: 20px; font-weight: 800; }
    .header p { margin: 6px 0 0; opacity: 0.8; font-size: 13px; }
    .badge { display: inline-block; background: rgba(255,255,255,0.2); border-radius: 20px; padding: 4px 12px; font-size: 12px; margin-top: 8px; }
    .body { padding: 28px 32px; }
    .field { margin-bottom: 16px; border-bottom: 1px solid #f0f0f0; padding-bottom: 16px; }
    .field:last-of-type { border-bottom: none; }
    .label { font-size: 11px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.5px; color: #888; margin-bottom: 4px; }
    .value { font-size: 16px; font-weight: 600; color: #1c1c1c; }
    .status { display: inline-block; background: #fef3cd; color: #856404; border-radius: 20px; padding: 4px 14px; font-size: 12px; font-weight: 700; }
    .footer { background: #f9f9f9; padding: 20px 32px; border-top: 1px solid #eee; }
    .footer p { margin: 0; font-size: 12px; color: #999; }
    .wa-button { display: block; margin: 20px auto 0; background: #25D366; color: white; text-decoration: none; padding: 14px 28px; border-radius: 30px; font-weight: 700; font-size: 14px; text-align: center; }
  </style>
</head>
<body>
  <div class="container">
    <div class="header">
      <h1>&#x1F699; Booking Jeep Merapi Baru!</h1>
      <p>Wisata Lava Tour Merapi — Sistem Booking Otomatis</p>
      <span class="badge">&#x1F4CB; Kode: ${esc(displayCode)}</span>
    </div>
    <div class="body">
      <div class="field">
        <div class="label">&#x1F464; Nama Customer</div>
        <div class="value">${esc(booking.nama)}</div>
      </div>
      <div class="field">
        <div class="label">&#x1F4F1; WhatsApp Customer</div>
        <div class="value">
          <a href="https://wa.me/${esc(normalizedWa)}?text=${encodeURIComponent('Halo Kak ' + booking.nama + ', kami dari Wisata Lava Tour Merapi terkait booking #' + displayCode)}" style="color: #25D366; text-decoration: none; font-weight: bold;">
            +${esc(normalizedWa)} (Klik untuk Chat WA) &rarr;
          </a>
        </div>
      </div>
      <div class="field">
        <div class="label">&#x1F3D9;&#xFE0F; Kota Asal</div>
        <div class="value">${esc(booking.kotaAsal)}</div>
      </div>
      <div class="field">
        <div class="label">&#x1F3AF; Paket Jeep Dipilih</div>
        <div class="value">${esc(booking.paket)}</div>
      </div>
      <div class="field">
        <div class="label">&#x1F4C5; Tanggal &amp; Jam</div>
        <div class="value">${tanggalFormatted} — ${esc(booking.jam)}</div>
      </div>
      <div class="field">
        <div class="label">&#x1F699; Jumlah Jeep &amp; Peserta</div>
        <div class="value">${booking.jumlah} Unit Jeep (${booking.jumlahPeserta} Peserta)</div>
      </div>
      ${booking.catatan ? `
      <div class="field">
        <div class="label">&#x1F4DD; Tambahan / Catatan</div>
        <div class="value" style="white-space:pre-wrap">${esc(booking.catatan)}</div>
      </div>
      ` : ""}
      <div class="field">
        <div class="label">Status</div>
        <span class="status">&#x23F3; PENDING — Menunggu Konfirmasi</span>
      </div>
      <div class="field">
        <div class="label">Waktu Booking Masuk</div>
        <div class="value" style="font-size:14px">${createdFormatted} WIB</div>
      </div>
      <a href="https://supabase.com/dashboard" class="wa-button">
        Lihat Semua Booking di Supabase &#x2192;
      </a>
    </div>
    <div class="footer">
      <p>Email ini dikirim otomatis oleh sistem booking Wisata Lava Tour Merapi.</p>
      <p>Jangan balas email ini langsung — hubungi customer via WhatsApp.</p>
    </div>
  </div>
</body>
</html>
  `;

  try {
    const { error } = await getResend().emails.send({
      from: `Wisata Merapi Booking <${FROM_EMAIL}>`,
      to: [ADMIN_EMAIL],
      subject: `[BOOKING JEEP ${oneLine(displayCode)}] ${oneLine(booking.nama)} — ${tanggalFormatted} (${oneLine(booking.jam)}) — ${oneLine(booking.paket)}`,
      html,
    });

    if (error) {
      console.error("[Mailer] Gagal kirim email:", error);
      return { success: false, error: error.message };
    }

    return { success: true };
  } catch (err) {
    console.error("[Mailer] Exception:", err);
    return { success: false, error: "Unexpected error saat kirim email" };
  }
}
