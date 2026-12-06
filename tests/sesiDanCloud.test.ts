import 'fake-indexeddb/auto';
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import {
  sinkronkanDenganCloud,
  ujianKeBarisCloud,
  type AdapterCloud,
  type BarisTemplateCloud,
  type BarisUjianCloud,
} from '../src/db/cloudSync.ts';
import { KoreksiLJKDatabase, buatId } from '../src/db/database.ts';
import {
  cariDuplikatSiswa,
  simpanHasilScanBaru,
} from '../src/db/hasilScans.ts';
import {
  ambilSesiUjian,
  buatAtauAmbilSesiKelas,
  hapusSesiBesertaHasil,
} from '../src/db/sesiScans.ts';
import { simpanTemplateBaru } from '../src/db/templates.ts';
import { simpanUjianBaru } from '../src/db/ujians.ts';
import {
  KUNCI_CONTOH_40_SOAL,
  TEMPLATE_CONTOH_40_SOAL,
} from '../src/omr/sampleTemplate.ts';

function buatMockCloudAdapter() {
  const templates = new Map<string, BarisTemplateCloud>();
  const ujians = new Map<string, BarisUjianCloud>();

  const adapter: AdapterCloud = {
    async ujiKoneksi() {
      // Berhasil
    },
    async ambilSemuaTemplate() {
      return [...templates.values()];
    },
    async upsertTemplate(baris) {
      templates.set(baris.id, baris);
    },
    async tandaiHapusTemplate(id, waktuIso) {
      const lama = templates.get(id);
      if (lama) {
        templates.set(id, {
          ...lama,
          tanggal_diubah: waktuIso,
          dihapus_pada: waktuIso,
        });
      }
    },
    async ambilSemuaUjian() {
      return [...ujians.values()];
    },
    async upsertUjian(baris) {
      ujians.set(baris.id, baris);
    },
    async tandaiHapusUjian(id, waktuIso) {
      const lama = ujians.get(id);
      if (lama) {
        ujians.set(id, {
          ...lama,
          tanggal_diubah: waktuIso,
          dihapus_pada: waktuIso,
        });
      }
    },
  };

  return { adapter, templates, ujians };
}

describe('Sesi Scan Lokal per Kelas & Sinkronisasi Cloud Supabase', () => {
  let dbPerangkat1: KoreksiLJKDatabase;
  let dbPerangkat2: KoreksiLJKDatabase;

  beforeEach(async () => {
    dbPerangkat1 = new KoreksiLJKDatabase(`TestPerangkat1_${buatId()}`);
    dbPerangkat2 = new KoreksiLJKDatabase(`TestPerangkat2_${buatId()}`);
    await dbPerangkat1.open();
    await dbPerangkat2.open();
  });

  afterEach(async () => {
    dbPerangkat1.close();
    dbPerangkat2.close();
    await dbPerangkat1.delete();
    await dbPerangkat2.delete();
  });

  it('memisahkan sesi scan per kelas secara lokal, mencegah bentrok nama lintas kelas, dan bisa membersihkan per sesi', async () => {
    const ujian = await simpanUjianBaru(
      {
        nama: 'PAS IPA Kelas IX',
        kelas: 'Kelas IX',
        template: TEMPLATE_CONTOH_40_SOAL,
        kunciJawaban: KUNCI_CONTOH_40_SOAL,
      },
      dbPerangkat1,
    );

    // Buat 2 sesi kelas; buat ulang IX-a (huruf kecil) harus memakai sesi IX-A yang sama
    const sesiA = await buatAtauAmbilSesiKelas(ujian.id, 'IX-A', dbPerangkat1);
    const sesiASama = await buatAtauAmbilSesiKelas(
      ujian.id,
      ' ix-a ',
      dbPerangkat1,
    );
    assert.equal(sesiASama.id, sesiA.id);

    const sesiB = await buatAtauAmbilSesiKelas(ujian.id, 'IX-B', dbPerangkat1);
    assert.notEqual(sesiA.id, sesiB.id);

    // Simpan siswa bernama sama "Budi" di kelas IX-A dan IX-B
    await simpanHasilScanBaru(
      {
        idUjian: ujian.id,
        idSesi: sesiA.id,
        kelas: sesiA.namaKelas,
        identitasSiswa: 'Budi',
        jawabanTerbaca: KUNCI_CONTOH_40_SOAL,
        jawabanSetelahKoreksi: KUNCI_CONTOH_40_SOAL,
        statusPerNomor: Array(40).fill('benar'),
        benar: 40,
        salah: 0,
        kosong: 0,
        perluDicek: 0,
        nilai: 100,
        simpanFotoScan: true,
        fotoLurus: new Blob([new Uint8Array([1, 2, 3, 4])], {
          type: 'image/jpeg',
        }),
      },
      dbPerangkat1,
    );

    // Cek duplikat di IX-B harus null (tidak bentrok dengan Budi di IX-A)
    const cekDiKelasB = await cariDuplikatSiswa(
      ujian.id,
      'Budi',
      undefined,
      dbPerangkat1,
      'IX-B',
    );
    assert.equal(cekDiKelasB, null);

    // Cek duplikat di IX-A harus ketemu
    const cekDiKelasA = await cariDuplikatSiswa(
      ujian.id,
      'budi',
      undefined,
      dbPerangkat1,
      'IX-A',
    );
    assert.ok(cekDiKelasA !== null);

    await simpanHasilScanBaru(
      {
        idUjian: ujian.id,
        idSesi: sesiB.id,
        kelas: sesiB.namaKelas,
        identitasSiswa: 'Budi',
        jawabanTerbaca: KUNCI_CONTOH_40_SOAL,
        jawabanSetelahKoreksi: KUNCI_CONTOH_40_SOAL,
        statusPerNomor: Array(40).fill('benar'),
        benar: 36,
        salah: 4,
        kosong: 0,
        perluDicek: 0,
        nilai: 90,
        simpanFotoScan: true,
        fotoLurus: new Blob([new Uint8Array([9, 8, 7])], { type: 'image/jpeg' }),
      },
      dbPerangkat1,
    );

    const ringkasan = await ambilSesiUjian(ujian.id, dbPerangkat1);
    assert.equal(ringkasan.length, 2);
    assert.equal(
      ringkasan.find((r) => r.sesi.namaKelas === 'IX-A')?.jumlahScan,
      1,
    );
    assert.equal(
      ringkasan.find((r) => r.sesi.namaKelas === 'IX-B')?.jumlahScan,
      1,
    );

    // Hapus sesi IX-A -> hanya data IX-A yang terhapus, IX-B dan Ujian tetap utuh
    const terhapus = await hapusSesiBesertaHasil(sesiA.id, dbPerangkat1);
    assert.equal(terhapus, 1);
    assert.equal(await dbPerangkat1.hasilScans.count(), 1);
    assert.equal(await dbPerangkat1.sesiScans.count(), 1);
    assert.equal(await dbPerangkat1.ujians.count(), 1);
  });

  it('menyinkronkan hanya Template & Data Ujian ke Supabase tanpa pernah mengirim hasil scan/foto siswa', async () => {
    const cloud = buatMockCloudAdapter();

    // Perangkat 1 membuat template (dengan gambar contoh kecil), ujian, dan 1 hasil scan berfoto besar
    const template = await simpanTemplateBaru(
      {
        nama: 'LJK Sekolah 40 Soal',
        jumlahSoal: 40,
        jumlahPilihan: 5,
        ukuranStandar: { lebar: 1000, tinggi: 1414 },
        jenisPenanda: 'penanda-sudut',
        blokJawaban: TEMPLATE_CONTOH_40_SOAL.blokJawaban,
        gambarContoh: new Blob([new Uint8Array([255, 216, 255, 224, 5, 6])], {
          type: 'image/jpeg',
        }),
      },
      dbPerangkat1,
    );

    const ujian = await simpanUjianBaru(
      {
        nama: 'PTS Matematika',
        kelas: 'Kelas IX',
        template,
        kunciJawaban: KUNCI_CONTOH_40_SOAL,
      },
      dbPerangkat1,
    );

    const sesi = await buatAtauAmbilSesiKelas(ujian.id, 'IX-A', dbPerangkat1);
    await simpanHasilScanBaru(
      {
        idUjian: ujian.id,
        idSesi: sesi.id,
        kelas: 'IX-A',
        identitasSiswa: '01 - Ani',
        jawabanTerbaca: KUNCI_CONTOH_40_SOAL,
        jawabanSetelahKoreksi: KUNCI_CONTOH_40_SOAL,
        statusPerNomor: Array(40).fill('benar'),
        benar: 40,
        salah: 0,
        kosong: 0,
        perluDicek: 0,
        nilai: 100,
        simpanFotoScan: true,
        fotoLurus: new Blob([new Uint8Array(2048).fill(77)], {
          type: 'image/jpeg',
        }),
      },
      dbPerangkat1,
    );

    // Pastikan ujianKeBarisCloud membuang gambarContoh dari salinan_template agar ringan
    const barisUjian = ujianKeBarisCloud(ujian);
    assert.equal(
      'gambarContoh' in barisUjian.salinan_template,
      false,
      'salinan_template di cloud tidak boleh membawa Blob gambar duplikat',
    );

    // Sinkronkan Perangkat 1 -> Cloud
    const hasilPush = await sinkronkanDenganCloud(dbPerangkat1, cloud.adapter);
    assert.equal(hasilPush.templateDikirim, 1);
    assert.equal(hasilPush.ujianDikirim, 1);
    assert.equal(cloud.templates.size, 1);
    assert.equal(cloud.ujians.size, 1);
    assert.ok(
      cloud.templates.get(template.id)?.gambar_contoh_base64?.startsWith(
        'data:image/jpeg;base64,',
      ),
    );

    // Sinkronkan Perangkat 2 (kosong) <- Cloud
    const hasilPull = await sinkronkanDenganCloud(dbPerangkat2, cloud.adapter);
    assert.equal(hasilPull.templateDitarik, 1);
    assert.equal(hasilPull.ujianDitarik, 1);

    // Perangkat 2 mendapat template (beserta gambarContoh) & ujian, TAPI 0 sesiScans & 0 hasilScans!
    const tplDiP2 = await dbPerangkat2.templates.get(template.id);
    assert.equal(tplDiP2?.nama, 'LJK Sekolah 40 Soal');
    assert.ok(tplDiP2?.gambarContoh instanceof Blob);

    const ujianDiP2 = await dbPerangkat2.ujians.get(ujian.id);
    assert.equal(ujianDiP2?.nama, 'PTS Matematika');
    assert.deepEqual(ujianDiP2?.kunciJawaban, KUNCI_CONTOH_40_SOAL);

    assert.equal(await dbPerangkat2.sesiScans.count(), 0);
    assert.equal(await dbPerangkat2.hasilScans.count(), 0);

    // Hasil scan lokal di Perangkat 1 tetap 100% utuh tidak tersentuh
    assert.equal(await dbPerangkat1.hasilScans.count(), 1);
    assert.equal(await dbPerangkat1.sesiScans.count(), 1);

    // Soft-delete di cloud tersinkron ke Perangkat 2
    await cloud.adapter.tandaiHapusUjian(
      ujian.id,
      new Date(Date.now() + 5000).toISOString(),
    );
    const hasilHapus = await sinkronkanDenganCloud(dbPerangkat2, cloud.adapter);
    assert.equal(hasilHapus.ujianDihapusLokal, 1);
    assert.equal(await dbPerangkat2.ujians.count(), 0);
  });
});
