import type { SupabaseClient } from '@supabase/supabase-js';
import type {
  BlokIdentitas,
  BlokJawaban,
  BlokNama,
  JenisPenanda,
  TemplateLJK,
  Ujian,
  UkuranStandar,
} from '../types/ljk.ts';
import { blobKeDataUrl, dataUrlKeBlob } from './backup.ts';
import { db, type KoreksiLJKDatabase } from './database.ts';

export const TABEL_TEMPLATES = 'ljk_templates' as const;
export const TABEL_UJIANS = 'ljk_ujians' as const;

const KUNCI_STORAGE_CONFIG = 'koreksi-ljk:supabase-config';
const KUNCI_STORAGE_LAST_SYNC = 'koreksi-ljk:supabase-last-sync';

export interface KonfigurasiSupabase {
  url: string;
  anonKey: string;
}

export interface BarisTemplateCloud {
  id: string;
  nama: string;
  jumlah_soal: number;
  jumlah_pilihan: 4 | 5;
  ukuran_standar: UkuranStandar;
  jenis_penanda: JenisPenanda;
  blok_jawaban: BlokJawaban[];
  blok_nama: BlokNama | null;
  blok_identitas: BlokIdentitas[] | null;
  gambar_contoh_base64: string | null;
  tanggal_dibuat: string;
  tanggal_diubah: string;
  dihapus_pada: string | null;
}

export type SalinanTemplateTanpaGambar = Omit<TemplateLJK, 'gambarContoh'>;

export interface BarisUjianCloud {
  id: string;
  nama: string;
  kelas: string;
  id_template: string;
  salinan_template: SalinanTemplateTanpaGambar;
  kunci_jawaban: string[];
  tanggal_dibuat: string;
  tanggal_diubah: string;
  dihapus_pada: string | null;
}

export interface AdapterCloud {
  ujiKoneksi(): Promise<void>;
  ambilSemuaTemplate(): Promise<BarisTemplateCloud[]>;
  upsertTemplate(baris: BarisTemplateCloud): Promise<void>;
  tandaiHapusTemplate(id: string, waktuIso: string): Promise<void>;
  ambilSemuaUjian(): Promise<BarisUjianCloud[]>;
  upsertUjian(baris: BarisUjianCloud): Promise<void>;
  tandaiHapusUjian(id: string, waktuIso: string): Promise<void>;
}

export interface HasilSinkronisasiCloud {
  templateDitarik: number;
  templateDikirim: number;
  templateDihapusLokal: number;
  ujianDitarik: number;
  ujianDikirim: number;
  ujianDihapusLokal: number;
  waktuSinkron: string;
}

let clientCache: { kunci: string; client: SupabaseClient } | null = null;

function bacaEnvSupabase(): KonfigurasiSupabase | null {
  const env = (
    import.meta as unknown as { env?: Record<string, string | undefined> }
  ).env;
  const url = (env?.VITE_SUPABASE_URL ?? '').trim().replace(/\/+$/, '');
  const anonKey = (env?.VITE_SUPABASE_ANON_KEY ?? '').trim();
  if (!url || !anonKey) return null;
  return { url, anonKey };
}

export function ambilKonfigurasiSupabase(): KonfigurasiSupabase | null {
  if (typeof window !== 'undefined') {
    try {
      const mentah = window.localStorage.getItem(KUNCI_STORAGE_CONFIG);
      if (mentah) {
        const parsed = JSON.parse(mentah) as Partial<KonfigurasiSupabase>;
        const url = (parsed.url ?? '').trim().replace(/\/+$/, '');
        const anonKey = (parsed.anonKey ?? '').trim();
        if (url && anonKey) {
          return { url, anonKey };
        }
      }
    } catch {
      // Abaikan jika localStorage rusak/terkunci
    }
  }
  return bacaEnvSupabase();
}

export function sumberKonfigurasiSupabase(): 'pengaturan' | 'env' | 'belum' {
  if (typeof window !== 'undefined') {
    try {
      const mentah = window.localStorage.getItem(KUNCI_STORAGE_CONFIG);
      if (mentah) {
        const parsed = JSON.parse(mentah) as Partial<KonfigurasiSupabase>;
        if (parsed.url?.trim() && parsed.anonKey?.trim()) {
          return 'pengaturan';
        }
      }
    } catch {
      // Abaikan
    }
  }
  return bacaEnvSupabase() ? 'env' : 'belum';
}

export function simpanKonfigurasiSupabase(
  config: KonfigurasiSupabase,
): KonfigurasiSupabase {
  const url = config.url.trim().replace(/\/+$/, '');
  const anonKey = config.anonKey.trim();
  if (!/^https?:\/\/.+/.test(url)) {
    throw new Error(
      'URL Supabase harus diawali https:// (contoh: https://xxxx.supabase.co).',
    );
  }
  if (anonKey.length < 16) {
    throw new Error('Kunci API (Anon / Publishable Key) Supabase terlalu pendek.');
  }
  const bersih = { url, anonKey };
  if (typeof window !== 'undefined') {
    window.localStorage.setItem(KUNCI_STORAGE_CONFIG, JSON.stringify(bersih));
  }
  clientCache = null;
  return bersih;
}

export function hapusKonfigurasiSupabase(): void {
  if (typeof window !== 'undefined') {
    window.localStorage.removeItem(KUNCI_STORAGE_CONFIG);
    window.localStorage.removeItem(KUNCI_STORAGE_LAST_SYNC);
  }
  clientCache = null;
}

export function ambilWaktuSinkronTerakhir(): string | null {
  if (typeof window === 'undefined') return null;
  try {
    return window.localStorage.getItem(KUNCI_STORAGE_LAST_SYNC);
  } catch {
    return null;
  }
}

function catatWaktuSinkronTerakhir(waktuIso: string): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(KUNCI_STORAGE_LAST_SYNC, waktuIso);
  } catch {
    // Abaikan
  }
}

async function buatSupabaseClient(
  config: KonfigurasiSupabase,
): Promise<SupabaseClient> {
  const kunci = `${config.url}::${config.anonKey}`;
  if (clientCache && clientCache.kunci === kunci) {
    return clientCache.client;
  }
  const { createClient } = await import('@supabase/supabase-js');
  const client = createClient(config.url, config.anonKey, {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
      detectSessionInUrl: false,
    },
  });
  clientCache = { kunci, client };
  return client;
}

function rapikanPesanErrorSupabase(err: { message?: string; code?: string }): string {
  const msg = err.message || 'Gagal menghubungi database Supabase.';
  if (
    err.code === '42P01' ||
    msg.includes('does not exist') ||
    msg.includes('Could not find the table')
  ) {
    return 'Tabel database belum dibuat di Supabase. Jalankan dulu file supabase/schema.sql di SQL Editor Supabase.';
  }
  if (msg.includes('Invalid API key') || err.code === '401') {
    return 'Kunci API (Anon Key) Supabase tidak valid. Periksa kembali dari menu Project Settings -> API.';
  }
  return msg;
}

export function buatAdapterSupabase(config: KonfigurasiSupabase): AdapterCloud {
  return {
    async ujiKoneksi(): Promise<void> {
      const client = await buatSupabaseClient(config);
      const { error: errT } = await client
        .from(TABEL_TEMPLATES)
        .select('id')
        .limit(1);
      if (errT) throw new Error(rapikanPesanErrorSupabase(errT));

      const { error: errU } = await client
        .from(TABEL_UJIANS)
        .select('id')
        .limit(1);
      if (errU) throw new Error(rapikanPesanErrorSupabase(errU));
    },

    async ambilSemuaTemplate(): Promise<BarisTemplateCloud[]> {
      const client = await buatSupabaseClient(config);
      const { data, error } = await client
        .from(TABEL_TEMPLATES)
        .select('*');
      if (error) throw new Error(rapikanPesanErrorSupabase(error));
      return (data ?? []) as BarisTemplateCloud[];
    },

    async upsertTemplate(baris: BarisTemplateCloud): Promise<void> {
      const client = await buatSupabaseClient(config);
      const { error } = await client
        .from(TABEL_TEMPLATES)
        .upsert(baris, { onConflict: 'id' });
      if (error) throw new Error(rapikanPesanErrorSupabase(error));
    },

    async tandaiHapusTemplate(id: string, waktuIso: string): Promise<void> {
      const client = await buatSupabaseClient(config);
      const { error } = await client
        .from(TABEL_TEMPLATES)
        .update({ dihapus_pada: waktuIso, tanggal_diubah: waktuIso })
        .eq('id', id);
      if (error) throw new Error(rapikanPesanErrorSupabase(error));
    },

    async ambilSemuaUjian(): Promise<BarisUjianCloud[]> {
      const client = await buatSupabaseClient(config);
      const { data, error } = await client
        .from(TABEL_UJIANS)
        .select('*');
      if (error) throw new Error(rapikanPesanErrorSupabase(error));
      return (data ?? []) as BarisUjianCloud[];
    },

    async upsertUjian(baris: BarisUjianCloud): Promise<void> {
      const client = await buatSupabaseClient(config);
      const { error } = await client
        .from(TABEL_UJIANS)
        .upsert(baris, { onConflict: 'id' });
      if (error) throw new Error(rapikanPesanErrorSupabase(error));
    },

    async tandaiHapusUjian(id: string, waktuIso: string): Promise<void> {
      const client = await buatSupabaseClient(config);
      const { error } = await client
        .from(TABEL_UJIANS)
        .update({ dihapus_pada: waktuIso, tanggal_diubah: waktuIso })
        .eq('id', id);
      if (error) throw new Error(rapikanPesanErrorSupabase(error));
    },
  };
}

/**
 * Mengompres gambar contoh LJK kosong milik template menjadi JPEG ringan (~40–90 KB)
 * sebelum disimpan ke Supabase agar bisa ubah posisi bulatan dari perangkat lain
 * tanpa membuat database online bengkak.
 */
export async function kompresGambarTemplateUntukCloud(
  blob?: Blob,
  sisiMaks = 800,
  kualitas = 0.55,
): Promise<string | null> {
  if (!blob || blob.size === 0) return null;

  if (
    typeof createImageBitmap === 'function' &&
    typeof document !== 'undefined'
  ) {
    try {
      const bitmap = await createImageBitmap(blob);
      try {
        let lebar = bitmap.width;
        let tinggi = bitmap.height;
        const terpanjang = Math.max(lebar, tinggi);
        if (terpanjang > sisiMaks) {
          const skala = sisiMaks / terpanjang;
          lebar = Math.max(1, Math.round(lebar * skala));
          tinggi = Math.max(1, Math.round(tinggi * skala));
        }

        const kanvas = document.createElement('canvas');
        kanvas.width = lebar;
        kanvas.height = tinggi;
        const ctx = kanvas.getContext('2d');
        if (ctx) {
          ctx.drawImage(bitmap, 0, 0, lebar, tinggi);
          return kanvas.toDataURL('image/jpeg', kualitas);
        }
      } finally {
        bitmap.close();
      }
    } catch {
      // Fallback ke serialisasi langsung bila bukan gambar valid (mis. di unit test)
    }
  }

  // Fallback ringan (hanya kirim jika ukuran <= 250 KB)
  if (blob.size <= 250_000) {
    return blobKeDataUrl(blob);
  }
  return null;
}

export async function templateKeBarisCloud(
  template: TemplateLJK,
): Promise<BarisTemplateCloud> {
  const gambarContohBase64 = await kompresGambarTemplateUntukCloud(
    template.gambarContoh,
  );
  return {
    id: template.id,
    nama: template.nama,
    jumlah_soal: template.jumlahSoal,
    jumlah_pilihan: template.jumlahPilihan,
    ukuran_standar: template.ukuranStandar,
    jenis_penanda: template.jenisPenanda,
    blok_jawaban: template.blokJawaban,
    blok_nama: template.blokNama ?? null,
    blok_identitas: template.blokIdentitas ?? null,
    gambar_contoh_base64: gambarContohBase64,
    tanggal_dibuat: template.tanggalDibuat,
    tanggal_diubah: template.tanggalDiubah,
    dihapus_pada: null,
  };
}

export function barisCloudKeTemplate(baris: BarisTemplateCloud): TemplateLJK {
  let gambarContoh: Blob | undefined;
  if (
    typeof baris.gambar_contoh_base64 === 'string' &&
    baris.gambar_contoh_base64.trim().length > 0
  ) {
    try {
      const blob = dataUrlKeBlob(baris.gambar_contoh_base64);
      if (blob.size > 0) gambarContoh = blob;
    } catch {
      // Abaikan jika format gambar rusak, koordinat template tetap utuh
    }
  }

  return {
    id: baris.id,
    nama: baris.nama,
    jumlahSoal: baris.jumlah_soal,
    jumlahPilihan: baris.jumlah_pilihan === 4 ? 4 : 5,
    ukuranStandar: baris.ukuran_standar,
    jenisPenanda:
      baris.jenis_penanda === 'tepi-kertas' ? 'tepi-kertas' : 'penanda-sudut',
    blokJawaban: Array.isArray(baris.blok_jawaban) ? baris.blok_jawaban : [],
    ...(baris.blok_nama ? { blokNama: baris.blok_nama } : {}),
    ...(baris.blok_identitas && baris.blok_identitas.length > 0
      ? { blokIdentitas: baris.blok_identitas }
      : {}),
    ...(gambarContoh ? { gambarContoh } : {}),
    tanggalDibuat: baris.tanggal_dibuat,
    tanggalDiubah: baris.tanggal_diubah,
  };
}

/**
 * Mengubah Ujian menjadi baris cloud RINGAN:
 * gambarContoh di dalam salinanTemplate sengaja dibuang agar tidak menduplikasi gambar di server.
 */
export function ujianKeBarisCloud(ujian: Ujian): BarisUjianCloud {
  const { gambarContoh: _dibuang, ...salinanRingan } = ujian.salinanTemplate;
  return {
    id: ujian.id,
    nama: ujian.nama,
    kelas: ujian.kelas,
    id_template: ujian.idTemplate,
    salinan_template: salinanRingan,
    kunci_jawaban: ujian.kunciJawaban,
    tanggal_dibuat: ujian.tanggalDibuat,
    tanggal_diubah: ujian.tanggalDiubah ?? ujian.tanggalDibuat,
    dihapus_pada: null,
  };
}

export function barisCloudKeUjian(baris: BarisUjianCloud): Ujian {
  return {
    id: baris.id,
    nama: baris.nama,
    kelas: baris.kelas,
    idTemplate: baris.id_template,
    salinanTemplate: baris.salinan_template,
    kunciJawaban: Array.isArray(baris.kunci_jawaban) ? baris.kunci_jawaban : [],
    tanggalDibuat: baris.tanggal_dibuat,
    tanggalDiubah: baris.tanggal_diubah,
  };
}

function waktuMs(iso?: string | null): number {
  if (!iso) return 0;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : 0;
}

export async function ujiKoneksiSupabase(
  config: KonfigurasiSupabase,
): Promise<void> {
  const adapter = buatAdapterSupabase(config);
  await adapter.ujiKoneksi();
}

/**
 * Sinkronisasi dua arah antara IndexedDB lokal dan Supabase HANYA untuk
 * tabel `templates` dan `ujians`.
 *
 * Tabel `sesiScans` dan `hasilScans` (beserta seluruh foto LJK siswa)
 * TIDAK PERNAH dikirim atau dihapus oleh proses ini — 100% lokal di perangkat.
 */
export async function sinkronkanDenganCloud(
  database: KoreksiLJKDatabase = db,
  adapterOverride?: AdapterCloud,
): Promise<HasilSinkronisasiCloud> {
  const adapter =
    adapterOverride ??
    (() => {
      const config = ambilKonfigurasiSupabase();
      if (!config) {
        throw new Error('Database online Supabase belum dikonfigurasi.');
      }
      return buatAdapterSupabase(config);
    })();

  const [cloudTemplates, cloudUjians, lokalTemplates, lokalUjians] =
    await Promise.all([
      adapter.ambilSemuaTemplate(),
      adapter.ambilSemuaUjian(),
      database.templates.toArray(),
      database.ujians.toArray(),
    ]);

  let templateDitarik = 0;
  let templateDikirim = 0;
  let templateDihapusLokal = 0;
  let ujianDitarik = 0;
  let ujianDikirim = 0;
  let ujianDihapusLokal = 0;

  // --- 1. Sinkronisasi Template ---
  const petaCloudTemplate = new Map(cloudTemplates.map((t) => [t.id, t]));
  const petaLokalTemplate = new Map(lokalTemplates.map((t) => [t.id, t]));

  for (const row of cloudTemplates) {
    const lokal = petaLokalTemplate.get(row.id);
    if (row.dihapus_pada) {
      if (lokal && waktuMs(row.dihapus_pada) >= waktuMs(lokal.tanggalDiubah)) {
        await database.templates.delete(row.id);
        templateDihapusLokal++;
      }
      continue;
    }

    if (!lokal || waktuMs(row.tanggal_diubah) > waktuMs(lokal.tanggalDiubah)) {
      const konversi = barisCloudKeTemplate(row);
      // Pertahankan gambarContoh lokal jika cloud tidak membawa gambar
      if (!konversi.gambarContoh && lokal?.gambarContoh) {
        konversi.gambarContoh = lokal.gambarContoh;
      }
      await database.templates.put(konversi);
      templateDitarik++;
    }
  }

  for (const lokal of lokalTemplates) {
    const cloud = petaCloudTemplate.get(lokal.id);
    if (cloud?.dihapus_pada) {
      if (waktuMs(cloud.dihapus_pada) >= waktuMs(lokal.tanggalDiubah)) {
        continue;
      }
    }
    if (!cloud || waktuMs(lokal.tanggalDiubah) > waktuMs(cloud.tanggal_diubah)) {
      const baris = await templateKeBarisCloud(lokal);
      await adapter.upsertTemplate(baris);
      templateDikirim++;
    }
  }

  // --- 2. Sinkronisasi Data Ujian (tanpa foto scan) ---
  const petaCloudUjian = new Map(cloudUjians.map((u) => [u.id, u]));
  const petaLokalUjian = new Map(lokalUjians.map((u) => [u.id, u]));

  for (const row of cloudUjians) {
    const lokal = petaLokalUjian.get(row.id);
    const waktuLokal = waktuMs(lokal?.tanggalDiubah ?? lokal?.tanggalDibuat);

    if (row.dihapus_pada) {
      if (lokal && waktuMs(row.dihapus_pada) >= waktuLokal) {
        await database.ujians.delete(row.id);
        ujianDihapusLokal++;
      }
      continue;
    }

    if (!lokal || waktuMs(row.tanggal_diubah) > waktuLokal) {
      const konversi = barisCloudKeUjian(row);
      if (!konversi.salinanTemplate.gambarContoh && lokal?.salinanTemplate.gambarContoh) {
        konversi.salinanTemplate = {
          ...konversi.salinanTemplate,
          gambarContoh: lokal.salinanTemplate.gambarContoh,
        };
      }
      await database.ujians.put(konversi);
      ujianDitarik++;
    }
  }

  for (const lokal of lokalUjians) {
    const cloud = petaCloudUjian.get(lokal.id);
    const waktuLokal = waktuMs(lokal.tanggalDiubah ?? lokal.tanggalDibuat);
    if (cloud?.dihapus_pada && waktuMs(cloud.dihapus_pada) >= waktuLokal) {
      continue;
    }
    if (!cloud || waktuLokal > waktuMs(cloud.tanggal_diubah)) {
      await adapter.upsertUjian(ujianKeBarisCloud(lokal));
      ujianDikirim++;
    }
  }

  const waktuSinkron = new Date().toISOString();
  if (!adapterOverride) {
    catatWaktuSinkronTerakhir(waktuSinkron);
  }

  return {
    templateDitarik,
    templateDikirim,
    templateDihapusLokal,
    ujianDitarik,
    ujianDikirim,
    ujianDihapusLokal,
    waktuSinkron,
  };
}

/**
 * Helper fire-and-forget untuk mendorong perubahan satu template ke cloud
 * tanpa menghambat penyimpanan lokal (aman dipakai saat offline).
 */
export function dorongTemplateKeCloudLatar(template: TemplateLJK): void {
  const config = ambilKonfigurasiSupabase();
  if (!config) return;
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return;

  const adapter = buatAdapterSupabase(config);
  void (async () => {
    try {
      const baris = await templateKeBarisCloud(template);
      await adapter.upsertTemplate(baris);
      catatWaktuSinkronTerakhir(new Date().toISOString());
    } catch {
      // Perubahan tetap aman di lokal & akan tersinkron ulang saat sinkron berikutnya
    }
  })();
}

export function dorongHapusTemplateKeCloudLatar(id: string): void {
  const config = ambilKonfigurasiSupabase();
  if (!config) return;
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return;

  const adapter = buatAdapterSupabase(config);
  void (async () => {
    try {
      await adapter.tandaiHapusTemplate(id, new Date().toISOString());
      catatWaktuSinkronTerakhir(new Date().toISOString());
    } catch {
      // Abaikan saat offline
    }
  })();
}

export function dorongUjianKeCloudLatar(ujian: Ujian): void {
  const config = ambilKonfigurasiSupabase();
  if (!config) return;
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return;

  const adapter = buatAdapterSupabase(config);
  void (async () => {
    try {
      await adapter.upsertUjian(ujianKeBarisCloud(ujian));
      catatWaktuSinkronTerakhir(new Date().toISOString());
    } catch {
      // Perubahan tetap aman di lokal
    }
  })();
}

export function dorongHapusUjianKeCloudLatar(id: string): void {
  const config = ambilKonfigurasiSupabase();
  if (!config) return;
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return;

  const adapter = buatAdapterSupabase(config);
  void (async () => {
    try {
      await adapter.tandaiHapusUjian(id, new Date().toISOString());
      catatWaktuSinkronTerakhir(new Date().toISOString());
    } catch {
      // Abaikan saat offline
    }
  })();
}
