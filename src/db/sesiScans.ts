import type { SesiScan } from '../types/ljk.ts';
import { buatId, db, type KoreksiLJKDatabase } from './database.ts';

export interface RingkasanSesiScan {
  sesi: SesiScan;
  jumlahScan: number;
}

/**
 * Mengambil semua sesi scan lokal untuk satu ujian beserta jumlah LJK di tiap sesi,
 * diurutkan dari sesi yang paling terakhir dipakai.
 */
export async function ambilSesiUjian(
  idUjian: string,
  database: KoreksiLJKDatabase = db,
): Promise<RingkasanSesiScan[]> {
  const daftarSesi = await database.sesiScans
    .where('idUjian')
    .equals(idUjian)
    .toArray();

  const hasilSemua = await database.hasilScans
    .where('idUjian')
    .equals(idUjian)
    .toArray();

  const denganJumlah = daftarSesi.map((sesi) => {
    const namaNormal = sesi.namaKelas.trim().toLowerCase();
    const jumlahScan = hasilSemua.filter(
      (h) =>
        h.idSesi === sesi.id ||
        (!h.idSesi && h.kelas.trim().toLowerCase() === namaNormal),
    ).length;
    return { sesi, jumlahScan };
  });

  return denganJumlah.sort((a, b) =>
    b.sesi.tanggalTerakhirScan.localeCompare(a.sesi.tanggalTerakhirScan),
  );
}

/**
 * Membuat sesi scan lokal baru untuk suatu kelas di bawah ujian tertentu,
 * atau mengembalikan sesi yang sudah ada jika nama kelasnya sama (tidak peka huruf besar/kecil).
 */
export async function buatAtauAmbilSesiKelas(
  idUjian: string,
  namaKelas: string,
  database: KoreksiLJKDatabase = db,
): Promise<SesiScan> {
  const bersih = namaKelas.trim();
  if (!bersih) {
    throw new Error('Nama kelas untuk sesi scan belum diisi.');
  }

  const normal = bersih.toLowerCase();
  const semuaSesi = await database.sesiScans
    .where('idUjian')
    .equals(idUjian)
    .toArray();

  const sudahAda = semuaSesi.find(
    (s) => s.namaKelas.trim().toLowerCase() === normal,
  );
  const sekarang = new Date().toISOString();

  if (sudahAda) {
    const diperbarui: SesiScan = {
      ...sudahAda,
      tanggalTerakhirScan: sekarang,
    };
    await database.sesiScans.put(diperbarui);
    return diperbarui;
  }

  const baru: SesiScan = {
    id: buatId(),
    idUjian,
    namaKelas: bersih,
    tanggalDibuat: sekarang,
    tanggalTerakhirScan: sekarang,
  };
  await database.sesiScans.put(baru);
  return baru;
}

export async function sentuhSesiScan(
  idSesi: string,
  database: KoreksiLJKDatabase = db,
): Promise<void> {
  const sesi = await database.sesiScans.get(idSesi);
  if (!sesi) return;
  await database.sesiScans.put({
    ...sesi,
    tanggalTerakhirScan: new Date().toISOString(),
  });
}

/**
 * Menghapus satu sesi scan lokal beserta seluruh hasil scan & foto LJK di kelas tersebut.
 * Berguna untuk mengosongkan memori HP setelah nilai kelas diekspor ke Excel.
 */
export async function hapusSesiBesertaHasil(
  idSesi: string,
  database: KoreksiLJKDatabase = db,
): Promise<number> {
  const sesi = await database.sesiScans.get(idSesi);
  if (!sesi) return 0;

  const namaNormal = sesi.namaKelas.trim().toLowerCase();
  let jumlahTerhapus = 0;

  await database.transaction(
    'rw',
    [database.sesiScans, database.hasilScans],
    async () => {
      const hasilUjian = await database.hasilScans
        .where('idUjian')
        .equals(sesi.idUjian)
        .toArray();

      const idUntukHapus = hasilUjian
        .filter(
          (h) =>
            h.idSesi === sesi.id ||
            (!h.idSesi && h.kelas.trim().toLowerCase() === namaNormal),
        )
        .map((h) => h.id);

      if (idUntukHapus.length > 0) {
        await database.hasilScans.bulkDelete(idUntukHapus);
      }
      jumlahTerhapus = idUntukHapus.length;
      await database.sesiScans.delete(sesi.id);
    },
  );

  return jumlahTerhapus;
}

/**
 * Menghapus semua hasil scan & sesi lokal untuk suatu nama kelas di ujian tertentu
 * (termasuk hasil scan lama yang belum punya idSesi).
 */
export async function hapusHasilPerKelas(
  idUjian: string,
  namaKelas: string,
  database: KoreksiLJKDatabase = db,
): Promise<number> {
  const namaNormal = namaKelas.trim().toLowerCase();
  let jumlahTerhapus = 0;

  await database.transaction(
    'rw',
    [database.sesiScans, database.hasilScans],
    async () => {
      const semuaHasil = await database.hasilScans
        .where('idUjian')
        .equals(idUjian)
        .toArray();
      const idHasil = semuaHasil
        .filter((h) => h.kelas.trim().toLowerCase() === namaNormal)
        .map((h) => h.id);
      if (idHasil.length > 0) {
        await database.hasilScans.bulkDelete(idHasil);
      }
      jumlahTerhapus = idHasil.length;

      const semuaSesi = await database.sesiScans
        .where('idUjian')
        .equals(idUjian)
        .toArray();
      const idSesi = semuaSesi
        .filter((s) => s.namaKelas.trim().toLowerCase() === namaNormal)
        .map((s) => s.id);
      if (idSesi.length > 0) {
        await database.sesiScans.bulkDelete(idSesi);
      }
    },
  );

  return jumlahTerhapus;
}
