/**
 * lib/booking-store.ts
 * Lapisan penyimpanan booking ke Supabase (server-only).
 *
 * Urutan jalur:
 * 1. RPC atomik `create_booking_atomic` (cek kuota + insert dalam 1 transaksi dengan advisory lock
 *    per tanggal, plus dedupe Idempotency-Key). Butuh SQL di supabase-schema.sql sudah dijalankan.
 * 2. Jalur legacy (jika RPC belum ada): cek kuota -> insert bertingkat (kolom baru -> kolom lama)
 *    -> verifikasi urutan kuota secara deterministik (hanya baris yang melewati batas yang dihapus).
 * 3. Fallback: bila Supabase tidak terjangkau (paused/down), booking tetap diterima dengan kode lokal
 *    agar pelanggan tidak kehilangan alur ke WhatsApp.
 */
import { supabase } from "@/lib/supabase";
import { MAX_UNITS_PER_DAY } from "@/lib/constants";

export type PersistInput = {
  bookingCode: string;
  nama: string;
  whatsapp: string;
  kotaAsal: string;
  paket: string;
  tanggal: string;
  jam: string;
  jumlah: number;
  jumlahPeserta: number;
  estimasiTotal: number;
  catatan: string | null;
  ip: string;
  idempotencyKey: string | null;
};

export type PersistResult =
  | {
      status: "ok";
      id: string;
      createdAt: string;
      bookingCode: string;
      mode: "rpc" | "legacy" | "fallback";
      duplicate: boolean;
    }
  | { status: "full"; remaining: number };

type DbError = { code?: string; message?: string } | null;

type RpcResult = {
  ok?: boolean;
  reason?: string;
  remaining?: number;
  duplicate?: boolean;
  id?: string;
  created_at?: string;
  booking_code?: string;
};

const UNREACHABLE_RE = /fetch failed|abort|timeout|timed out|ENOTFOUND|ECONNREFUSED|ETIMEDOUT|network/i;

function isUnreachable(err: DbError): boolean {
  return Boolean(err && UNREACHABLE_RE.test(err.message || ""));
}

function isSchemaError(err: DbError): boolean {
  return Boolean(
    err &&
      (err.code === "42703" ||
        err.code === "PGRST204" ||
        /column|schema cache/i.test(err.message || ""))
  );
}

function fallbackResult(p: PersistInput): PersistResult {
  return {
    status: "ok",
    id: p.bookingCode,
    createdAt: new Date().toISOString(),
    bookingCode: p.bookingCode,
    mode: "fallback",
    duplicate: false,
  };
}

export async function persistBooking(p: PersistInput): Promise<PersistResult> {
  // ─── Jalur 1: RPC atomik ─────────────────────────────────────────────────
  try {
    const { data, error } = await supabase.rpc("create_booking_atomic", {
      p_booking_code: p.bookingCode,
      p_nama: p.nama,
      p_whatsapp: p.whatsapp,
      p_kota_asal: p.kotaAsal,
      p_paket: p.paket,
      p_tanggal: p.tanggal,
      p_jam: p.jam,
      p_jumlah: p.jumlah,
      p_jumlah_peserta: p.jumlahPeserta,
      p_estimasi_total: p.estimasiTotal,
      p_catatan: p.catatan,
      p_ip_address: p.ip,
      p_idempotency_key: p.idempotencyKey,
      p_max_units: MAX_UNITS_PER_DAY,
    });

    if (error) {
      if (isUnreachable(error)) return fallbackResult(p);
      console.warn("[booking-store] RPC tidak tersedia/gagal, pakai jalur legacy:", error.code, error.message);
    } else if (data && typeof data === "object") {
      const r = data as RpcResult;
      if (r.ok && r.id) {
        return {
          status: "ok",
          id: r.id,
          createdAt: r.created_at || new Date().toISOString(),
          bookingCode: r.booking_code || p.bookingCode,
          mode: "rpc",
          duplicate: Boolean(r.duplicate),
        };
      }
      if (r.ok === false && r.reason === "QUOTA_FULL") {
        return { status: "full", remaining: Math.max(0, r.remaining ?? 0) };
      }
    }
  } catch (err) {
    console.warn("[booking-store] RPC exception, memakai fallback:", err);
    return fallbackResult(p);
  }

  return persistLegacy(p);
}

async function persistLegacy(p: PersistInput): Promise<PersistResult> {
  // Cek kuota awal
  try {
    const { data: existing, error: quotaErr } = await supabase
      .from("bookings")
      .select("jumlah")
      .eq("tanggal", p.tanggal)
      .neq("status", "CANCELLED");

    if (quotaErr) {
      if (isUnreachable(quotaErr)) return fallbackResult(p);
    } else if (existing) {
      const booked = existing.reduce((sum, row) => sum + (row.jumlah || 0), 0);
      if (booked + p.jumlah > MAX_UNITS_PER_DAY) {
        return { status: "full", remaining: Math.max(0, MAX_UNITS_PER_DAY - booked) };
      }
    }
  } catch (err) {
    console.warn("[booking-store] Cek kuota legacy gagal:", err);
    return fallbackResult(p);
  }

  const extraMeta = `[JAM: ${p.jam}] [PESERTA: ${p.jumlahPeserta} org] [KOTA: ${p.kotaAsal}]`;
  const tiers: Record<string, unknown>[] = [
    // Tier 1: semua kolom terstruktur
    {
      booking_code: p.bookingCode,
      nama: p.nama,
      whatsapp: p.whatsapp,
      kota_asal: p.kotaAsal,
      paket: p.paket,
      tanggal: p.tanggal,
      jam: p.jam,
      jumlah: p.jumlah,
      jumlah_peserta: p.jumlahPeserta,
      estimasi_total: p.estimasiTotal,
      catatan: p.catatan,
      status: "PENDING",
      ip_address: p.ip,
    },
    // Tier 2: kolom lama + booking_code/whatsapp/estimasi, metadata di catatan
    {
      booking_code: p.bookingCode,
      nama: p.nama,
      whatsapp: p.whatsapp,
      paket: p.paket,
      tanggal: p.tanggal,
      jumlah: p.jumlah,
      estimasi_total: p.estimasiTotal,
      catatan: [extraMeta, p.catatan].filter(Boolean).join(" - "),
      status: "PENDING",
      ip_address: p.ip,
    },
    // Tier 3: skema paling lama, semua metadata di catatan
    {
      nama: p.nama,
      paket: p.paket,
      tanggal: p.tanggal,
      jumlah: p.jumlah,
      catatan: [`[WA: ${p.whatsapp}] [KODE: ${p.bookingCode}]`, extraMeta, p.catatan]
        .filter(Boolean)
        .join(" - "),
      status: "PENDING",
      ip_address: p.ip,
    },
  ];

  let inserted: { id: string; created_at: string } | null = null;
  let lastErr: DbError = null;

  try {
    for (const payload of tiers) {
      const { data, error } = await supabase
        .from("bookings")
        .insert(payload)
        .select("id, created_at")
        .single();
      if (!error && data) {
        inserted = data as { id: string; created_at: string };
        lastErr = null;
        break;
      }
      lastErr = error;
      if (!error || !isSchemaError(error)) break;
    }
  } catch (err) {
    console.warn("[booking-store] Insert legacy exception:", err);
    return fallbackResult(p);
  }

  if (!inserted) {
    console.warn("[booking-store] Supabase tidak tersedia, pakai kode lokal:", lastErr?.message);
    return fallbackResult(p);
  }

  // Verifikasi kuota deterministik: urutkan (created_at, id), hitung kumulatif sampai baris kita.
  // Hanya baris yang melewati batas yang dihapus, sehingga dua booking bersamaan tidak saling menghapus.
  try {
    const { data: rows } = await supabase
      .from("bookings")
      .select("id, jumlah, created_at")
      .eq("tanggal", p.tanggal)
      .neq("status", "CANCELLED")
      .order("created_at", { ascending: true })
      .order("id", { ascending: true });

    if (rows) {
      let cumulative = 0;
      for (const row of rows) {
        cumulative += row.jumlah || 0;
        if (row.id === inserted.id) break;
      }
      if (cumulative > MAX_UNITS_PER_DAY) {
        await supabase.from("bookings").delete().eq("id", inserted.id);
        return {
          status: "full",
          remaining: Math.max(0, MAX_UNITS_PER_DAY - (cumulative - p.jumlah)),
        };
      }
    }
  } catch (err) {
    console.warn("[booking-store] Verifikasi kuota pasca-insert gagal (booking tetap diterima):", err);
  }

  return {
    status: "ok",
    id: inserted.id,
    createdAt: inserted.created_at,
    bookingCode: p.bookingCode,
    mode: "legacy",
    duplicate: false,
  };
}
