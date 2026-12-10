import assert from 'node:assert/strict';
import { before, describe, it } from 'node:test';
import type { CV } from '@techstark/opencv-js';
import { muatOpenCv } from '../src/omr/cvLoader.ts';
import {
  bacaLjkDenganOpenCv,
  deteksiDanLuruskanKertas,
  tingkatkanKontrasDokumenRgba,
} from '../src/omr/cvPipeline.ts';
import {
  hitungNilaiAkhir,
  hitungPenilaianDariBacaan,
  putuskanJawabanSatuNomor,
  putuskanNamaSiswa,
} from '../src/omr/decision.ts';
import {
  hitungPosisiBlokNama,
  hitungPosisiSemuaSoal,
  hitungUkuranStandarDariSudut,
  HURUF_NAMA,
} from '../src/omr/geometry.ts';
import {
  KUNCI_CONTOH_40_SOAL,
  TEMPLATE_CONTOH_40_SOAL,
  buatFotoContohLjkDenganOpenCv,
} from '../src/omr/sampleTemplate.ts';
import { PENGATURAN_AWAL, type TemplateLJK } from '../src/types/ljk.ts';

describe('Logika Murni Geometri & Keputusan Jawaban OMR', () => {
  it('menghitung posisi tepat 40 soal x 5 pilihan dari template 4 blok', () => {
    const semuaSoal = hitungPosisiSemuaSoal(TEMPLATE_CONTOH_40_SOAL);
    assert.equal(semuaSoal.length, 40);
    assert.equal(semuaSoal[0].nomor, 1);
    assert.equal(semuaSoal[39].nomor, 40);
    assert.equal(semuaSoal[0].pilihan.length, 5);
    assert.deepEqual(
      semuaSoal[0].pilihan.map((p) => p.label),
      ['A', 'B', 'C', 'D', 'E'],
    );
  });

  it('memutuskan terjawab, kosong, ganda, ragu, dan bekas hapus sesuai aturan PRD', () => {
    const buatBaris = (rasio: number[]) =>
      ['A', 'B', 'C', 'D', 'E'].map((label, i) => ({
        label,
        pusat: { x: i * 40, y: 100 },
        radius: 15,
        rasioGelap: rasio[i],
      }));

    // Terjawab bersih
    const terjawab = putuskanJawabanSatuNomor(
      1,
      buatBaris([0.08, 0.78, 0.06, 0.09, 0.07]),
      PENGATURAN_AWAL,
    );
    assert.equal(terjawab.statusMentah, 'terjawab');
    assert.equal(terjawab.jawabanTerbaca, 'B');

    // Kosong
    const kosong = putuskanJawabanSatuNomor(
      2,
      buatBaris([0.09, 0.11, 0.07, 0.12, 0.08]),
      PENGATURAN_AWAL,
    );
    assert.equal(kosong.statusMentah, 'kosong');
    assert.equal(kosong.jawabanTerbaca, '');

    // Ganda
    const ganda = putuskanJawabanSatuNomor(
      3,
      buatBaris([0.72, 0.08, 0.69, 0.09, 0.06]),
      PENGATURAN_AWAL,
    );
    assert.equal(ganda.statusMentah, 'ganda');
    assert.equal(ganda.jawabanTerbaca, '');

    // Pensil terlalu tipis -> ragu
    const tipis = putuskanJawabanSatuNomor(
      4,
      buatBaris([0.07, 0.09, 0.34, 0.08, 0.07]),
      PENGATURAN_AWAL,
    );
    assert.equal(tipis.statusMentah, 'ragu');
    assert.equal(tipis.jawabanTerbaca, '');

    // Ada jawaban penuh + bekas hapus samar (0.28) -> ragu, tidak menebak
    const bekasHapus = putuskanJawabanSatuNomor(
      5,
      buatBaris([0.28, 0.08, 0.79, 0.07, 0.06]),
      PENGATURAN_AWAL,
    );
    assert.equal(bekasHapus.statusMentah, 'ragu');
    assert.equal(bekasHapus.jawabanTerbaca, '');
  });

  it('menghitung nilai benar/salah/kosong untuk skala 100 dan skala 10', () => {
    assert.equal(hitungNilaiAkhir(35, 3, 2, 40, PENGATURAN_AWAL), 88);
    assert.equal(
      hitungNilaiAkhir(35, 3, 2, 40, { ...PENGATURAN_AWAL, skalaNilai: 10 }),
      8.8,
    );

    const penilaian = hitungPenilaianDariBacaan(
      [
        { nomor: 1, bulatan: [], jawabanTerbaca: 'A', statusMentah: 'terjawab' },
        { nomor: 2, bulatan: [], jawabanTerbaca: 'D', statusMentah: 'terjawab' },
        { nomor: 3, bulatan: [], jawabanTerbaca: '', statusMentah: 'kosong' },
        { nomor: 4, bulatan: [], jawabanTerbaca: '', statusMentah: 'ganda' },
        { nomor: 5, bulatan: [], jawabanTerbaca: '', statusMentah: 'ragu' },
      ],
      ['A', 'B', 'C', 'D', 'E'],
      PENGATURAN_AWAL,
    );
    assert.deepEqual(penilaian.ringkasan, {
      benar: 1,
      salah: 3, // salah biasa (1) + ganda (1) + ragu (1)
      kosong: 1,
      perluDicek: 3, // kosong + ganda + ragu
      nilai: 20,
    });
  });
});

describe('Mesin Pembaca OpenCV.js (Alur Penuh)', () => {
  let cv: CV;

  before(async () => {
    cv = await muatOpenCv();
  });

  it('mencapai akurasi >= 98% pada 10 foto LJK dengan variasi sudut, perspektif, dan bayangan', () => {
    const skenario = [
      { kemiringan: 0, perspektif: 0, bayangan: 0, id: '1234' },
      { kemiringan: 3, perspektif: 0.03, bayangan: 25, id: '0042' },
      { kemiringan: -4, perspektif: 0.04, bayangan: 40, id: '9876' },
      { kemiringan: 6, perspektif: 0.05, bayangan: 55, id: '5019' },
      { kemiringan: -7, perspektif: 0.06, bayangan: 65, id: '3310' },
      { kemiringan: 2, perspektif: 0.07, bayangan: 45, id: '7428' },
      { kemiringan: -5, perspektif: 0.02, bayangan: 70, id: '8163' },
      { kemiringan: 8, perspektif: 0.04, bayangan: 30, id: '4592' },
      { kemiringan: -3, perspektif: 0.05, bayangan: 50, id: '6001' },
      { kemiringan: 5, perspektif: 0.03, bayangan: 60, id: '2785' },
    ];

    let totalSoal = 0;
    let totalCocok = 0;

    for (let s = 0; s < skenario.length; s++) {
      const sk = skenario[s];
      // Buat pola jawaban berbeda per lembar (ada yang benar, salah, dan 1 kosong)
      const jawabanTarget = KUNCI_CONTOH_40_SOAL.map((kunci, idx) => {
        if ((idx + s) % 19 === 0) return ''; // 2 nomor kosong per lembar
        if ((idx + s) % 7 === 0) {
          return kunci === 'A' ? 'B' : 'A'; // jawaban salah
        }
        return kunci;
      });

      const foto = buatFotoContohLjkDenganOpenCv(cv, TEMPLATE_CONTOH_40_SOAL, {
        jawabanDiisi: jawabanTarget,
        identitasDigit: sk.id,
        kemiringanDerajat: sk.kemiringan,
        perspektif: sk.perspektif,
        bayangan: sk.bayangan,
      });

      const hasil = bacaLjkDenganOpenCv(cv, foto, {
        template: TEMPLATE_CONTOH_40_SOAL,
        pengaturan: PENGATURAN_AWAL,
        kunciJawaban: KUNCI_CONTOH_40_SOAL,
        sertakanGambarLurus: false,
      });

      assert.equal(hasil.berhasil, true, `Skenario ${s + 1} gagal mendeteksi kertas`);
      assert.equal(hasil.metodeDeteksi, 'penanda-sudut');
      assert.equal(
        hasil.perluFotoUlang,
        false,
        `Skenario ${s + 1} tidak seharusnya perlu foto ulang: ${JSON.stringify(hasil.peringatan)}`,
      );
      assert.ok(
        hasil.waktuProsesMs < 3000,
        `Skenario ${s + 1} terlalu lambat (${hasil.waktuProsesMs} ms)`,
      );
      assert.equal(hasil.identitas?.nilaiTerbaca, sk.id);

      for (let i = 0; i < jawabanTarget.length; i++) {
        totalSoal++;
        if (hasil.jawabanTerbaca[i] === jawabanTarget[i]) {
          totalCocok++;
        }
      }
    }

    const akurasi = (totalCocok / totalSoal) * 100;
    assert.ok(
      akurasi >= 98,
      `Akurasi keseluruhan harus >= 98%, terukur ${akurasi.toFixed(2)}% (${totalCocok}/${totalSoal})`,
    );
  });

  it('menangani kasus khusus: ganda, kosong, pensil tipis, dan bekas hapus samar', () => {
    const jawaban = [...KUNCI_CONTOH_40_SOAL];
    jawaban[2] = ''; // Nomor 3 kosong
    jawaban[4] = 'AE'; // Nomor 5 ganda (A dan E)
    jawaban[6] = ''; // Nomor 7 hanya pensil tipis
    // Nomor 9 punya jawaban penuh 'D' + bekas hapus samar di 'A'

    const foto = buatFotoContohLjkDenganOpenCv(cv, TEMPLATE_CONTOH_40_SOAL, {
      jawabanDiisi: jawaban,
      arsiranTipis: { 7: 'C' },
      bekasHapus: { 9: 'A' },
      kemiringanDerajat: 3,
      bayangan: 30,
    });

    const hasil = bacaLjkDenganOpenCv(cv, foto, {
      template: TEMPLATE_CONTOH_40_SOAL,
      pengaturan: PENGATURAN_AWAL,
      kunciJawaban: KUNCI_CONTOH_40_SOAL,
      sertakanGambarLurus: false,
    });

    assert.equal(hasil.berhasil, true);
    assert.equal(hasil.statusPerNomor[2], 'kosong');
    assert.equal(hasil.statusPerNomor[4], 'ganda');
    assert.equal(hasil.statusPerNomor[6], 'ragu');
    assert.equal(hasil.statusPerNomor[8], 'ragu');
    assert.equal(hasil.ringkasanNilai?.benar, 36);
    assert.equal(hasil.ringkasanNilai?.kosong, 1);
    assert.equal(hasil.ringkasanNilai?.salah, 3); // ganda + 2 ragu
    assert.equal(hasil.ringkasanNilai?.perluDicek, 4); // kosong + ganda + 2 ragu
    assert.equal(hasil.ringkasanNilai?.nilai, 90);
  });

  it('mendeteksi tepi kertas jika template memakai mode tepi-kertas tanpa penanda sudut', () => {
    const templateTepi: TemplateLJK = {
      ...TEMPLATE_CONTOH_40_SOAL,
      jenisPenanda: 'tepi-kertas',
    };
    const foto = buatFotoContohLjkDenganOpenCv(cv, templateTepi, {
      jawabanDiisi: KUNCI_CONTOH_40_SOAL,
      tanpaPenandaSudut: true,
      kemiringanDerajat: -4,
      perspektif: 0.04,
    });

    const deteksi = deteksiDanLuruskanKertas(cv, foto, {
      jenisPenanda: 'tepi-kertas',
      ukuranStandar: templateTepi.ukuranStandar,
      sertakanGambarLurus: true,
    });

    assert.equal(deteksi.berhasil, true);
    assert.equal(deteksi.metode, 'tepi-kertas');
    assert.equal(deteksi.gambarLurus?.lebar, 1000);
    assert.equal(deteksi.gambarLurus?.tinggi, 1414);
  });

  it('menolak foto kosong tanpa kertas dan tidak pernah menghasilkan nilai palsu', () => {
    const mejaKosong = {
      lebar: 800,
      tinggi: 1000,
      data: new Uint8ClampedArray(800 * 1000 * 4).fill(90),
    };
    for (let i = 3; i < mejaKosong.data.length; i += 4) {
      mejaKosong.data[i] = 255;
    }

    const hasil = bacaLjkDenganOpenCv(cv, mejaKosong, {
      template: TEMPLATE_CONTOH_40_SOAL,
      pengaturan: PENGATURAN_AWAL,
      kunciJawaban: KUNCI_CONTOH_40_SOAL,
    });

    assert.equal(hasil.berhasil, false);
    assert.equal(hasil.perluFotoUlang, true);
    assert.equal(hasil.ringkasanNilai, undefined);
    assert.ok(
      hasil.peringatan.some((p) => p.kode === 'kertas-tidak-ditemukan'),
    );
  });

  it('memberi peringatan pada foto terlalu gelap, terlalu miring, atau posisi bergeser', () => {
    // 1. Foto terlalu gelap
    const fotoGelap = buatFotoContohLjkDenganOpenCv(cv, TEMPLATE_CONTOH_40_SOAL, {
      jawabanDiisi: KUNCI_CONTOH_40_SOAL,
      faktorCahaya: 0.16,
    });
    const hasilGelap = bacaLjkDenganOpenCv(cv, fotoGelap, {
      template: TEMPLATE_CONTOH_40_SOAL,
      pengaturan: PENGATURAN_AWAL,
      sertakanGambarLurus: false,
    });
    assert.equal(hasilGelap.perluFotoUlang, true);
    assert.ok(hasilGelap.peringatan.some((p) => p.kode === 'terlalu-gelap'));

    // 2. Kertas miring berlebihan (24 derajat)
    const fotoMiring = buatFotoContohLjkDenganOpenCv(
      cv,
      TEMPLATE_CONTOH_40_SOAL,
      {
        jawabanDiisi: KUNCI_CONTOH_40_SOAL,
        kemiringanDerajat: 24,
      },
    );
    const hasilMiring = bacaLjkDenganOpenCv(cv, fotoMiring, {
      template: TEMPLATE_CONTOH_40_SOAL,
      pengaturan: PENGATURAN_AWAL,
      sertakanGambarLurus: false,
    });
    assert.equal(hasilMiring.perluFotoUlang, true);
    assert.ok(
      hasilMiring.peringatan.some((p) => p.kode === 'kemiringan-berlebihan'),
    );

    // 3. Posisi bulatan bergeser secara sistematis
    const fotoGeser = buatFotoContohLjkDenganOpenCv(cv, TEMPLATE_CONTOH_40_SOAL, {
      jawabanDiisi: KUNCI_CONTOH_40_SOAL,
      geserIsiX: 12,
      geserIsiY: 10,
    });
    const hasilGeser = bacaLjkDenganOpenCv(cv, fotoGeser, {
      template: TEMPLATE_CONTOH_40_SOAL,
      pengaturan: PENGATURAN_AWAL,
      sertakanGambarLurus: false,
    });
    assert.equal(hasilGeser.perluFotoUlang, true);
    assert.ok(
      hasilGeser.peringatan.some((p) => p.kode === 'posisi-bergeser'),
    );

    // 4. Bayangan gelap tidak merata di sebagian kertas
    const fotoBayangan = buatFotoContohLjkDenganOpenCv(
      cv,
      TEMPLATE_CONTOH_40_SOAL,
      {
        jawabanDiisi: KUNCI_CONTOH_40_SOAL,
        bayangan: 165,
      },
    );
    const hasilBayangan = bacaLjkDenganOpenCv(cv, fotoBayangan, {
      template: TEMPLATE_CONTOH_40_SOAL,
      pengaturan: PENGATURAN_AWAL,
      sertakanGambarLurus: false,
    });
    assert.equal(hasilBayangan.perluFotoUlang, true);
    assert.ok(
      hasilBayangan.peringatan.some((p) => p.kode === 'berbayang-kuat'),
    );
  });

  it('mempertahankan proporsi asli kertas mendatar (landscape) tanpa gepeng', () => {
    // 1. Uji rumus hitungUkuranStandarDariSudut untuk mendatar, tegak, dan persegi
    const ukuranMendatar = hitungUkuranStandarDariSudut({
      kiriAtas: { x: 7, y: 2 },
      kananAtas: { x: 1015, y: 12 },
      kananBawah: { x: 1023, y: 710 },
      kiriBawah: { x: 0, y: 713 },
    });
    assert.equal(ukuranMendatar.lebar, 1414);
    assert.ok(
      ukuranMendatar.tinggi >= 950 && ukuranMendatar.tinggi <= 1020,
      `Tinggi kertas mendatar harus proporsional (~981), terukur ${ukuranMendatar.tinggi}`,
    );

    const ukuranTegak = hitungUkuranStandarDariSudut({
      kiriAtas: { x: 0, y: 0 },
      kananAtas: { x: 1000, y: 0 },
      kananBawah: { x: 1000, y: 1414 },
      kiriBawah: { x: 0, y: 1414 },
    });
    assert.deepEqual(ukuranTegak, { lebar: 1000, tinggi: 1414 });

    // 2. Uji pelurusan & pembacaan penuh pada LJK mendatar (50 soal, 5 blok, 4 pilihan A-D)
    const templateMendatar: TemplateLJK = {
      id: 'uji-mendatar-50-soal',
      nama: 'Uji LJK Mendatar 50 Soal (A-D)',
      jumlahSoal: 50,
      jumlahPilihan: 4,
      ukuranStandar: { lebar: 1414, tinggi: 1000 },
      jenisPenanda: 'tepi-kertas',
      blokJawaban: Array.from({ length: 5 }, (_, idx) => ({
        nomorAwal: idx * 10 + 1,
        jumlahNomor: 10,
        titikBulatanPertama: { x: 85 + idx * 150, y: 720 },
        titikBulatanTerakhir: { x: 165 + idx * 150, y: 950 },
        jumlahPilihan: 4,
        radiusBulatan: 9,
      })),
      tanggalDibuat: '2026-11-21T00:00:00.000Z',
      tanggalDiubah: '2026-11-21T00:00:00.000Z',
    };

    const kunci50 = Array.from(
      { length: 50 },
      (_, i) => ['A', 'B', 'C', 'D'][i % 4],
    );
    const fotoMendatar = buatFotoContohLjkDenganOpenCv(cv, templateMendatar, {
      jawabanDiisi: kunci50,
      tanpaPenandaSudut: true,
      kemiringanDerajat: 2,
      perspektif: 0.03,
      bayangan: 25,
    });

    // Tanpa ukuranStandar paksa, deteksiDanLuruskanKertas harus otomatis menghasilkan gambar mendatar (lebar > tinggi)
    const deteksi = deteksiDanLuruskanKertas(cv, fotoMendatar, {
      jenisPenanda: 'tepi-kertas',
      sertakanGambarLurus: true,
    });
    assert.equal(deteksi.berhasil, true);
    assert.ok(
      deteksi.gambarLurus &&
        deteksi.gambarLurus.lebar > deteksi.gambarLurus.tinggi,
      `Gambar lurus harus tetap mendatar, terukur ${deteksi.gambarLurus?.lebar}x${deteksi.gambarLurus?.tinggi}`,
    );

    // Pembacaan penuh pada template mendatar harus 100% akurat
    const hasilBaca = bacaLjkDenganOpenCv(cv, fotoMendatar, {
      template: templateMendatar,
      pengaturan: PENGATURAN_AWAL,
      kunciJawaban: kunci50,
      sertakanGambarLurus: true,
    });
    assert.equal(hasilBaca.berhasil, true);
    assert.equal(hasilBaca.perluFotoUlang, false);
    assert.equal(hasilBaca.gambarLurus?.lebar, 1414);
    assert.equal(hasilBaca.gambarLurus?.tinggi, 1000);
    assert.equal(hasilBaca.ringkasanNilai?.benar, 50);
    assert.equal(hasilBaca.ringkasanNilai?.nilai, 100);
  });

  it('membaca nama siswa 20 kolom (A-Z, kosong = spasi) termasuk bulatan kecil', () => {
    // 1. Uji logika murni: kolom kosong jadi spasi, huruf cetakan tebal (0.15-0.38) tetap bersih sebagai spasi
    const buatKolomNama = (
      kolomKe: number,
      hurufDiisi: string | string[],
      latarCetakan = 0.25,
    ) => {
      const daftarDiisi = Array.isArray(hurufDiisi)
        ? hurufDiisi
        : hurufDiisi
          ? [hurufDiisi]
          : [];
      return {
        kolomKe,
        bulatan: HURUF_NAMA.map((h, i) => ({
          label: h,
          pusat: { x: 20 + kolomKe * 20, y: 200 + i * 18 },
          radius: 5,
          rasioGelap: daftarDiisi.includes(h)
            ? 0.84
            : Number((latarCetakan + ((i % 5) - 2) * 0.03).toFixed(3)),
        })),
      };
    };

    const namaTarget = 'ANI SARI';
    const kolom20 = Array.from({ length: 20 }, (_, i) => {
      const ch = namaTarget[i] ?? ' ';
      return buatKolomNama(i + 1, ch === ' ' ? '' : ch, 0.26);
    });
    const hasilMurni = putuskanNamaSiswa(kolom20, PENGATURAN_AWAL);
    assert.equal(hasilMurni.nilaiTerbaca, 'ANI SARI');

    // Kolom ganda ditandai '?'
    const kolomDenganGanda = [
      buatKolomNama(1, 'A'),
      buatKolomNama(2, ['N', 'M']),
      buatKolomNama(3, 'I'),
      buatKolomNama(4, ''),
    ];
    assert.equal(putuskanNamaSiswa(kolomDenganGanda, PENGATURAN_AWAL).nilaiTerbaca, 'A?I');

    // Semua kolom kosong (seperti lembar kosong) -> string kosong tanpa '?'
    const semuaKosong = Array.from({ length: 20 }, (_, i) =>
      buatKolomNama(i + 1, '', 0.26),
    );
    assert.equal(putuskanNamaSiswa(semuaKosong, PENGATURAN_AWAL).nilaiTerbaca, '');

    // 2. Uji penuh OpenCV.js: LJK mendatar dengan 20 kolom nama (A-Z, radius 6) + 50 soal
    const templateKarawang: TemplateLJK = {
      id: 'uji-nama-20-kolom',
      nama: 'Uji LJK Mendatar + Nama 20 Kolom',
      jumlahSoal: 50,
      jumlahPilihan: 4,
      ukuranStandar: { lebar: 1414, tinggi: 980 },
      jenisPenanda: 'tepi-kertas',
      blokJawaban: Array.from({ length: 5 }, (_, idx) => ({
        nomorAwal: idx * 10 + 1,
        jumlahNomor: 10,
        titikBulatanPertama: { x: 85 + idx * 150, y: 740 },
        titikBulatanTerakhir: { x: 165 + idx * 150, y: 950 },
        jumlahPilihan: 4,
        radiusBulatan: 8,
      })),
      blokNama: {
        jumlahKolom: 20,
        titikHurufAPertama: { x: 32, y: 240 },
        titikHurufZTerakhir: { x: 450, y: 690 },
        radiusBulatan: 6,
      },
      tanggalDibuat: '2026-11-21T00:00:00.000Z',
      tanggalDiubah: '2026-11-21T00:00:00.000Z',
    };

    const posisiNama = hitungPosisiBlokNama(templateKarawang.blokNama!);
    assert.equal(posisiNama.length, 20);
    assert.equal(posisiNama[0].digit.length, 26);
    assert.equal(posisiNama[0].digit[0].label, 'A');
    assert.equal(posisiNama[19].digit[25].label, 'Z');

    const kunci50 = Array.from(
      { length: 50 },
      (_, i) => ['A', 'B', 'C', 'D'][i % 4],
    );
    const foto = buatFotoContohLjkDenganOpenCv(cv, templateKarawang, {
      jawabanDiisi: kunci50,
      namaSiswa: 'BUDI SANTOSO',
      tanpaPenandaSudut: true,
      kemiringanDerajat: 1.5,
      perspektif: 0.02,
      bayangan: 20,
    });

    const hasil = bacaLjkDenganOpenCv(cv, foto, {
      template: templateKarawang,
      pengaturan: PENGATURAN_AWAL,
      kunciJawaban: kunci50,
      sertakanGambarLurus: false,
    });

    assert.equal(hasil.berhasil, true);
    assert.equal(hasil.identitas?.nilaiTerbaca, 'BUDI SANTOSO');
    assert.equal(hasil.ringkasanNilai?.benar, 50);
  });

  it('membaca foto LJK yang sudah lurus & memenuhi bingkai tanpa merusak posisi (mode langsung & otomatis)', () => {
    const templateLurus: TemplateLJK = {
      ...TEMPLATE_CONTOH_40_SOAL,
      jenisPenanda: 'tepi-kertas',
    };

    // Buat foto lurus lalu potong tepat seukuran kertas (penuh bingkai, tanpa pinggiran meja gelap)
    const fotoDenganMeja = buatFotoContohLjkDenganOpenCv(cv, templateLurus, {
      jawabanDiisi: KUNCI_CONTOH_40_SOAL,
      tanpaPenandaSudut: true,
      kemiringanDerajat: 0,
      perspektif: 0,
      bayangan: 0,
    });
    const deteksiAwal = deteksiDanLuruskanKertas(cv, fotoDenganMeja, {
      jenisPenanda: 'tepi-kertas',
      ukuranStandar: templateLurus.ukuranStandar,
      sertakanGambarLurus: true,
    });
    assert.equal(deteksiAwal.berhasil, true);
    const fotoSudahLurusPenuh = deteksiAwal.gambarLurus!;

    // 1. Mode eksplisit tanpaKoreksiSudut: true -> langsung 100% akurat
    const hasilLangsung = bacaLjkDenganOpenCv(cv, fotoSudahLurusPenuh, {
      template: templateLurus,
      pengaturan: PENGATURAN_AWAL,
      kunciJawaban: KUNCI_CONTOH_40_SOAL,
      tanpaKoreksiSudut: true,
      sertakanGambarLurus: false,
    });
    assert.equal(hasilLangsung.berhasil, true);
    assert.equal(hasilLangsung.metodeDeteksi, 'langsung');
    assert.equal(hasilLangsung.perluFotoUlang, false);
    assert.equal(hasilLangsung.ringkasanNilai?.benar, 40);
    assert.equal(hasilLangsung.ringkasanNilai?.nilai, 100);

    // 2. Mode otomatis pada foto penuh kertas (tanpa meja gelap) -> tidak salah memotong kotak dalam
    const hasilOtomatis = bacaLjkDenganOpenCv(cv, fotoSudahLurusPenuh, {
      template: templateLurus,
      pengaturan: PENGATURAN_AWAL,
      kunciJawaban: KUNCI_CONTOH_40_SOAL,
      sertakanGambarLurus: false,
    });
    assert.equal(hasilOtomatis.berhasil, true);
    assert.equal(hasilOtomatis.metodeDeteksi, 'langsung');
    assert.equal(hasilOtomatis.ringkasanNilai?.benar, 40);
    assert.equal(hasilOtomatis.ringkasanNilai?.nilai, 100);
  });

  it('membaca jawaban yang dilingkari, disilang (X), dan formulir cetak biru/cyan (seperti LJK Karawang)', () => {
    const templateCyan: TemplateLJK = {
      id: 'uji-cyan-lingkar',
      nama: 'Uji LJK Cetak Biru 20 Soal',
      jumlahSoal: 20,
      jumlahPilihan: 4,
      ukuranStandar: { lebar: 1414, tinggi: 982 },
      jenisPenanda: 'tepi-kertas',
      blokJawaban: [
        {
          nomorAwal: 1,
          jumlahNomor: 10,
          titikBulatanPertama: { x: 80, y: 740 },
          titikBulatanTerakhir: { x: 176, y: 947 },
          jumlahPilihan: 4,
          radiusBulatan: 4,
        },
        {
          nomorAwal: 11,
          jumlahNomor: 10,
          titikBulatanPertama: { x: 260, y: 740 },
          titikBulatanTerakhir: { x: 356, y: 947 },
          jumlahPilihan: 4,
          radiusBulatan: 4,
        },
      ],
      tanggalDibuat: '2026-12-06T00:00:00.000Z',
      tanggalDiubah: '2026-12-06T00:00:00.000Z',
    };

    const posisi = hitungPosisiSemuaSoal(templateCyan);
    const kunci = Array.from({ length: 20 }, (_, i) => ['A', 'B', 'C', 'D'][i % 4]);

    // Bangun lembar LJK cetak biru/cyan realistis (R=120, G=170, B=190)
    const lembar = new cv.Mat(982, 1414, cv.CV_8UC4, new cv.Scalar(246, 248, 250, 255));
    try {
      for (const soal of posisi) {
        for (const pil of soal.pilihan) {
          const pt = new cv.Point(Math.round(pil.pusat.x), Math.round(pil.pusat.y));
          cv.circle(lembar, pt, 8, new cv.Scalar(115, 170, 195, 255), 2, cv.LINE_AA);
          cv.putText(
            lembar,
            pil.label,
            new cv.Point(pt.x - 4, pt.y + 4),
            cv.FONT_HERSHEY_SIMPLEX,
            0.38,
            new cv.Scalar(115, 170, 195, 255),
            1,
            cv.LINE_AA,
          );
        }
      }

      // 1. Lembar kosong cetak biru -> seluruh 20 nomor harus 'kosong' (bukan 'ragu')
      const hasilKosong = bacaLjkDenganOpenCv(
        cv,
        { lebar: 1414, tinggi: 982, data: new Uint8ClampedArray(lembar.data) },
        {
          template: templateCyan,
          pengaturan: PENGATURAN_AWAL,
          tanpaKoreksiSudut: true,
          sertakanGambarLurus: false,
        },
      );
      assert.equal(hasilKosong.berhasil, true);
      assert.equal(
        hasilKosong.hasilPerNomor.filter((h) => h.statusMentah === 'kosong').length,
        20,
      );

      // 2. Tandai campuran: no 1-8 dilingkari pulpen hitam, no 9-14 dilingkari pulpen biru tua,
      //    no 15-18 disilang (X), no 19-20 dihitamkan pensil 2B
      for (let i = 0; i < 20; i++) {
        const p = posisi[i].pilihan[i % 4].pusat;
        const cx = Math.round(p.x);
        const cy = Math.round(p.y);
        if (i < 8) {
          cv.circle(lembar, new cv.Point(cx, cy), 10, new cv.Scalar(35, 35, 42, 255), 2, cv.LINE_AA);
        } else if (i < 14) {
          cv.circle(lembar, new cv.Point(cx, cy), 10, new cv.Scalar(25, 45, 130, 255), 2, cv.LINE_AA);
        } else if (i < 18) {
          cv.line(lembar, new cv.Point(cx - 8, cy - 8), new cv.Point(cx + 8, cy + 8), new cv.Scalar(40, 40, 45, 255), 2, cv.LINE_AA);
          cv.line(lembar, new cv.Point(cx + 8, cy - 8), new cv.Point(cx - 8, cy + 8), new cv.Scalar(40, 40, 45, 255), 2, cv.LINE_AA);
        } else {
          cv.circle(lembar, new cv.Point(cx, cy), 8, new cv.Scalar(75, 75, 80, 255), -1, cv.LINE_AA);
        }
      }

      const hasilCampuran = bacaLjkDenganOpenCv(
        cv,
        { lebar: 1414, tinggi: 982, data: new Uint8ClampedArray(lembar.data) },
        {
          template: templateCyan,
          pengaturan: PENGATURAN_AWAL,
          kunciJawaban: kunci,
          tanpaKoreksiSudut: true,
          sertakanGambarLurus: false,
        },
      );
      assert.equal(hasilCampuran.berhasil, true);
      assert.equal(hasilCampuran.ringkasanNilai?.benar, 20);
      assert.equal(hasilCampuran.ringkasanNilai?.nilai, 100);

      // 3. Uji auto-kontras + penyelarasan jangkar ORB/RANSAC terhadap gambar contoh kosong
      //    pada foto tanpa kotak hitam yang miring (4 deg), zoom (0.92x), geser (+42,-28 px), & redup berbayang
      const acuanKosong = new cv.Mat(982, 1414, cv.CV_8UC4, new cv.Scalar(246, 248, 250, 255));
      const fotoIsi = new cv.Mat(982, 1414, cv.CV_8UC4, new cv.Scalar(246, 248, 250, 255));
      const fotoMiring = new cv.Mat();
      try {
        // Tambah kop, bingkai tabel, dan nomor agar menyerupai LJK nyata tanpa 4 kotak hitam
        const gambarKerangka = (target: typeof acuanKosong) => {
          cv.rectangle(target, new cv.Point(24, 24), new cv.Point(1390, 960), new cv.Scalar(115, 170, 195, 255), 3);
          cv.rectangle(target, new cv.Point(40, 40), new cv.Point(650, 150), new cv.Scalar(115, 170, 195, 255), 2);
          cv.putText(target, 'LEMBAR JAWABAN KOMPUTER', new cv.Point(60, 95), cv.FONT_HERSHEY_SIMPLEX, 1.1, new cv.Scalar(115, 170, 195, 255), 2, cv.LINE_AA);
          cv.putText(target, 'PETUNJUK PENGISIAN LJK', new cv.Point(700, 95), cv.FONT_HERSHEY_SIMPLEX, 1.0, new cv.Scalar(115, 170, 195, 255), 2, cv.LINE_AA);
          cv.putText(target, 'NAMA PESERTA & KELAS', new cv.Point(60, 220), cv.FONT_HERSHEY_SIMPLEX, 0.9, new cv.Scalar(115, 170, 195, 255), 2, cv.LINE_AA);
          cv.putText(target, 'JAWABAN PILIHAN GANDA', new cv.Point(60, 690), cv.FONT_HERSHEY_SIMPLEX, 0.9, new cv.Scalar(115, 170, 195, 255), 2, cv.LINE_AA);
          cv.putText(target, 'LEMBAR ESSAI SEKOLAH', new cv.Point(820, 690), cv.FONT_HERSHEY_SIMPLEX, 0.9, new cv.Scalar(115, 170, 195, 255), 2, cv.LINE_AA);
          for (const soal of posisi) {
            for (const pil of soal.pilihan) {
              const pt = new cv.Point(Math.round(pil.pusat.x), Math.round(pil.pusat.y));
              cv.circle(target, pt, 8, new cv.Scalar(115, 170, 195, 255), 2, cv.LINE_AA);
            }
          }
        };

        gambarKerangka(acuanKosong);
        gambarKerangka(fotoIsi);

        for (let i = 0; i < 20; i++) {
          const p = posisi[i].pilihan[i % 4].pusat;
          cv.circle(fotoIsi, new cv.Point(Math.round(p.x), Math.round(p.y)), 10, new cv.Scalar(35, 35, 42, 255), 2, cv.LINE_AA);
        }

        const rotMat = cv.getRotationMatrix2D(new cv.Point(707, 491), 4.0, 0.92);
        rotMat.doublePtr(0, 2)[0] += 42;
        rotMat.doublePtr(1, 2)[0] -= 28;
        cv.warpAffine(fotoIsi, fotoMiring, rotMat, new cv.Size(1414, 982), cv.INTER_LINEAR, cv.BORDER_CONSTANT, new cv.Scalar(50, 50, 50, 255));
        rotMat.delete();

        const dataRedup = new Uint8ClampedArray(fotoMiring.data);
        for (let y = 0; y < 982; y++) {
          for (let x = 0; x < 1414; x++) {
            const faktor = 0.52 + 0.34 * (x / 1414);
            const idx = (y * 1414 + x) * 4;
            dataRedup[idx] = Math.round(dataRedup[idx] * faktor);
            dataRedup[idx + 1] = Math.round(dataRedup[idx + 1] * faktor);
            dataRedup[idx + 2] = Math.round(dataRedup[idx + 2] * faktor);
          }
        }

        // Pastikan fungsi auto-kontras mengangkat kecerahan sisi redup secara signifikan
        const hasilKontras = tingkatkanKontrasDokumenRgba({
          lebar: 1414,
          tinggi: 982,
          data: dataRedup,
        });
        assert.ok(
          hasilKontras.data[(500 * 1414 + 100) * 4] > dataRedup[(500 * 1414 + 100) * 4] + 50,
          'Auto-kontras harus mencerahkan sisi kertas yang redup/berbayang',
        );

        const hasilSelaras = bacaLjkDenganOpenCv(
          cv,
          { lebar: 1414, tinggi: 982, data: dataRedup },
          {
            template: templateCyan,
            pengaturan: PENGATURAN_AWAL,
            kunciJawaban: kunci,
            tanpaKoreksiSudut: true,
            tingkatkanKontras: true,
            gambarAcuan: {
              lebar: 1414,
              tinggi: 982,
              data: new Uint8ClampedArray(acuanKosong.data),
            },
            sertakanGambarLurus: false,
          },
        );

        assert.equal(hasilSelaras.berhasil, true);
        assert.equal(hasilSelaras.metodeDeteksi, 'jangkar-template');
        assert.equal(hasilSelaras.ringkasanNilai?.benar, 20);
        assert.equal(hasilSelaras.ringkasanNilai?.nilai, 100);
      } finally {
        acuanKosong.delete();
        fotoIsi.delete();
        fotoMiring.delete();
      }
    } finally {
      lembar.delete();
    }
  });

  it('membaca pensil 2B yang mengkilap kena lampu tanpa false positive pada bulatan kosong', () => {
    const templateCyan: TemplateLJK = {
      id: 'uji-anti-silau-2b',
      nama: 'Uji Anti-Silau Pensil 2B (20 Soal)',
      jumlahSoal: 20,
      jumlahPilihan: 4,
      ukuranStandar: { lebar: 1414, tinggi: 982 },
      jenisPenanda: 'tepi-kertas',
      blokJawaban: [
        {
          nomorAwal: 1,
          jumlahNomor: 10,
          titikBulatanPertama: { x: 80, y: 740 },
          titikBulatanTerakhir: { x: 176, y: 947 },
          jumlahPilihan: 4,
          radiusBulatan: 4,
        },
        {
          nomorAwal: 11,
          jumlahNomor: 10,
          titikBulatanPertama: { x: 260, y: 740 },
          titikBulatanTerakhir: { x: 356, y: 947 },
          jumlahPilihan: 4,
          radiusBulatan: 4,
        },
      ],
      tanggalDibuat: '2026-12-07T00:00:00.000Z',
      tanggalDiubah: '2026-12-07T00:00:00.000Z',
    };

    const posisi = hitungPosisiSemuaSoal(templateCyan);
    const kunci = Array.from({ length: 20 }, (_, i) => ['A', 'B', 'C', 'D'][i % 4]);
    const presetPeka2B = {
      ...PENGATURAN_AWAL,
      ambangTerisi: 0.32,
      ambangKosong: 0.18,
    };

    const lembar = new cv.Mat(982, 1414, cv.CV_8UC4, new cv.Scalar(246, 248, 250, 255));
    try {
      for (const soal of posisi) {
        for (const pil of soal.pilihan) {
          const pt = new cv.Point(Math.round(pil.pusat.x), Math.round(pil.pusat.y));
          cv.circle(lembar, pt, 8, new cv.Scalar(115, 170, 195, 255), 2, cv.LINE_AA);
          cv.putText(
            lembar,
            pil.label,
            new cv.Point(pt.x - 4, pt.y + 4),
            cv.FONT_HERSHEY_SIMPLEX,
            0.38,
            new cv.Scalar(115, 170, 195, 255),
            1,
            cv.LINE_AA,
          );
        }
      }

      // 1. Lembar kosong dengan auto-kontras + preset Peka Pensil 2B -> 0 false positive
      const hasilKosongPeka = bacaLjkDenganOpenCv(
        cv,
        { lebar: 1414, tinggi: 982, data: new Uint8ClampedArray(lembar.data) },
        {
          template: templateCyan,
          pengaturan: presetPeka2B,
          tanpaKoreksiSudut: true,
          tingkatkanKontras: true,
          sertakanGambarLurus: false,
        },
      );
      assert.equal(hasilKosongPeka.berhasil, true);
      assert.equal(
        hasilKosongPeka.hasilPerNomor.filter((h) => h.statusMentah === 'kosong').length,
        20,
      );

      // 2. Isi pensil 2B memantul cahaya lampu (abu-abu perak netral 184-190 + hotspot silau,
      //    serta sebagian dilingkari pensil 2B silau 172), sisakan nomor 19-20 kosong
      for (let i = 0; i < 18; i++) {
        const p = posisi[i].pilihan[i % 4].pusat;
        const cx = Math.round(p.x);
        const cy = Math.round(p.y);
        if (i < 10) {
          cv.circle(lembar, new cv.Point(cx, cy), 8, new cv.Scalar(186, 186, 190, 255), -1, cv.LINE_AA);
        } else if (i < 14) {
          cv.circle(lembar, new cv.Point(cx, cy), 8, new cv.Scalar(150, 150, 154, 255), -1, cv.LINE_AA);
          cv.circle(lembar, new cv.Point(cx + 1, cy - 1), 4, new cv.Scalar(202, 202, 206, 255), -1, cv.LINE_AA);
        } else {
          cv.circle(lembar, new cv.Point(cx, cy), 10, new cv.Scalar(172, 172, 176, 255), 2, cv.LINE_AA);
        }
      }

      const hasilSilau = bacaLjkDenganOpenCv(
        cv,
        { lebar: 1414, tinggi: 982, data: new Uint8ClampedArray(lembar.data) },
        {
          template: templateCyan,
          pengaturan: presetPeka2B,
          kunciJawaban: kunci,
          tanpaKoreksiSudut: true,
          tingkatkanKontras: true,
          sertakanGambarLurus: false,
        },
      );
      assert.equal(hasilSilau.berhasil, true);
      assert.equal(hasilSilau.ringkasanNilai?.benar, 18);
      assert.equal(hasilSilau.ringkasanNilai?.kosong, 2);
      assert.equal(hasilSilau.ringkasanNilai?.salah, 0);
      assert.equal(hasilSilau.statusPerNomor[18], 'kosong');
      assert.equal(hasilSilau.statusPerNomor[19], 'kosong');
    } finally {
      lembar.delete();
    }
  });

  it('membaca 40 soal LJK biru yang dilingkari tipis (pulpen hitam, pulpen biru, pensil 2B, lonjong, dan menyerempet sebelah) dengan nol ragu palsu', () => {
    const templateBiru40: TemplateLJK = {
      id: 'uji-biru-lingkar-40',
      nama: 'Uji LJK Biru 40 Soal Dilingkari',
      jumlahSoal: 40,
      jumlahPilihan: 4,
      ukuranStandar: { lebar: 1414, tinggi: 982 },
      jenisPenanda: 'tepi-kertas',
      blokJawaban: Array.from({ length: 4 }, (_, blk) => ({
        nomorAwal: blk * 10 + 1,
        jumlahNomor: 10,
        titikBulatanPertama: { x: 80 + blk * 220, y: 520 },
        titikBulatanTerakhir: { x: 185 + blk * 220, y: 880 },
        jumlahPilihan: 4,
        radiusBulatan: 8,
      })),
      tanggalDibuat: '2026-12-10T00:00:00.000Z',
      tanggalDiubah: '2026-12-10T00:00:00.000Z',
    };

    const posisi = hitungPosisiSemuaSoal(templateBiru40);
    const kunci = Array.from({ length: 40 }, (_, i) => ['A', 'B', 'C', 'D'][i % 4]);

    const lembar = new cv.Mat(982, 1414, cv.CV_8UC4, new cv.Scalar(246, 248, 250, 255));
    try {
      // Cetak formulir LJK biru/cyan
      for (const soal of posisi) {
        for (const pil of soal.pilihan) {
          const pt = new cv.Point(Math.round(pil.pusat.x), Math.round(pil.pusat.y));
          cv.circle(lembar, pt, 8, new cv.Scalar(118, 172, 198, 255), 2, cv.LINE_AA);
          cv.putText(
            lembar,
            pil.label,
            new cv.Point(pt.x - 4, pt.y + 4),
            cv.FONT_HERSHEY_SIMPLEX,
            0.38,
            new cv.Scalar(118, 172, 198, 255),
            1,
            cv.LINE_AA,
          );
        }
      }

      // Isi 38 soal dengan variasi nyata siswa (sisakan no 39-40 kosong):
      // - 1..8: dilingkari tipis pulpen hitam (tebal 1 px, radius 11)
      // - 9..16: dilingkari pulpen biru terkena lampu (RGB 72, 98, 192 — sebelumnya hilang oleh dropout biru!)
      // - 17..24: dilingkari tipis pensil 2B (abu-abu 145..160)
      // - 25..31: lingkaran tangan lonjong & agak geser 2-3 px
      // - 32..38: lingkaran lebar yang sedikit menyerempet tepi luar pilihan sebelah
      for (let i = 0; i < 38; i++) {
        const idxPil = i % 4;
        const p = posisi[i].pilihan[idxPil].pusat;
        const cx = Math.round(p.x);
        const cy = Math.round(p.y);

        if (i < 8) {
          cv.circle(lembar, new cv.Point(cx, cy), 11, new cv.Scalar(38, 38, 42, 255), 1, cv.LINE_AA);
        } else if (i < 16) {
          cv.circle(lembar, new cv.Point(cx, cy), 11, new cv.Scalar(72, 98, 192, 255), 2, cv.LINE_AA);
        } else if (i < 24) {
          cv.circle(lembar, new cv.Point(cx, cy), 11, new cv.Scalar(148, 150, 154, 255), 2, cv.LINE_AA);
        } else if (i < 31) {
          cv.ellipse(
            lembar,
            new cv.Point(cx + 2, cy - 2),
            new cv.Size(12, 10),
            12,
            0,
            360,
            new cv.Scalar(42, 42, 46, 255),
            2,
            cv.LINE_AA,
          );
        } else {
          // Lingkaran lebar (radius 13) + sedikit geser ke kanan/kiri menuju tetangga
          const arah = idxPil < 3 ? 3 : -3;
          cv.circle(lembar, new cv.Point(cx + arah, cy), 13, new cv.Scalar(35, 35, 40, 255), 2, cv.LINE_AA);
        }
      }

      // Gunakan PENGATURAN_AWAL (ambang standar 0.45 — bahkan tanpa harus menyalakan Peka Pensil 2B)
      const hasil = bacaLjkDenganOpenCv(
        cv,
        { lebar: 1414, tinggi: 982, data: new Uint8ClampedArray(lembar.data) },
        {
          template: templateBiru40,
          pengaturan: PENGATURAN_AWAL,
          kunciJawaban: kunci,
          tanpaKoreksiSudut: true,
          sertakanGambarLurus: false,
        },
      );

      assert.equal(hasil.berhasil, true);
      const jumlahRagu = hasil.hasilPerNomor.filter((h) => h.statusMentah === 'ragu').length;
      assert.equal(
        jumlahRagu,
        0,
        `Tidak boleh ada soal ragu palsu dari 38 jawaban dilingkari, ditemukan ${jumlahRagu} ragu`,
      );
      assert.equal(hasil.ringkasanNilai?.benar, 38);
      assert.equal(hasil.ringkasanNilai?.kosong, 2);
      assert.equal(hasil.statusPerNomor[38], 'kosong');
      assert.equal(hasil.statusPerNomor[39], 'kosong');
    } finally {
      lembar.delete();
    }
  });
});
