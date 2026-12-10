import assert from 'node:assert/strict';
import { before, describe, it } from 'node:test';
import type { CV } from '@techstark/opencv-js';
import {
  klasifikasiBulatanDenganAi,
  perhalusHasilDenganAiBulatan,
  type MesinAiBulatan,
} from '../src/omr/bubbleClassifier.ts';
import { muatOpenCv } from '../src/omr/cvLoader.ts';
import {
  bacaLjkDenganOpenCv,
  siapkanKanalAiDariGambarLurus,
} from '../src/omr/cvPipeline.ts';
import { hitungPosisiSemuaSoal } from '../src/omr/geometry.ts';
import { PENGATURAN_AWAL, type TemplateLJK } from '../src/types/ljk.ts';
import { muatAiBulatanDiNode } from './helpers/bubbleClassifierLoaderNode.ts';

describe('AI Offline Tiny-CNN Pembaca Bulatan & Lingkaran (LjkBubbleNet ONNX)', () => {
  let cv: CV;
  let aiBulatan: MesinAiBulatan;

  before(async () => {
    cv = await muatOpenCv();
    aiBulatan = await muatAiBulatanDiNode();
  });

  it('memperjelas jawaban dilingkari sulit (busur terbuka, lonjong geser 4px, pulpen biru, pensil 2B silau) & menjaga keamanan kosong/bekas hapus', async () => {
    const templateBiru40: TemplateLJK = {
      id: 'uji-cnn-biru-40',
      nama: 'Uji AI Tiny-CNN LJK Biru 40 Soal',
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

    const lembar = new cv.Mat(982, 1414, cv.CV_8UC4, new cv.Scalar(244, 246, 248, 255));
    try {
      // Cetak formulir LJK biru/cyan
      for (const soal of posisi) {
        for (const pil of soal.pilihan) {
          const pt = new cv.Point(Math.round(pil.pusat.x), Math.round(pil.pusat.y));
          cv.circle(lembar, pt, 8, new cv.Scalar(116, 170, 198, 255), 2, cv.LINE_AA);
          cv.putText(
            lembar,
            pil.label,
            new cv.Point(pt.x - 4, pt.y + 4),
            cv.FONT_HERSHEY_SIMPLEX,
            0.38,
            new cv.Scalar(116, 170, 198, 255),
            1,
            cv.LINE_AA,
          );
        }
      }

      // Isi 36 soal dengan kasus lingkaran sulit:
      // - No 1..10: lingkaran tipis pensil 2B agak silau (1 px, abu-abu 164)
      // - No 11..20: busur lingkaran terbuka (270°) pulpen biru kena lampu (76, 102, 196)
      // - No 21..28: lingkaran tangan lonjong geser 4 px
      // - No 29..36: pulpen hitam tipis + sedikit menyerempet tetangga
      // - No 37..38: kosong murni
      // - No 39..40: jawaban dilingkari + bekas hapus samar di pilihan lain -> tetap ragu atau aman
      for (let i = 0; i < 36; i++) {
        const idxPil = i % 4;
        const p = posisi[i].pilihan[idxPil].pusat;
        const cx = Math.round(p.x);
        const cy = Math.round(p.y);

        if (i < 10) {
          cv.circle(lembar, new cv.Point(cx, cy), 11, new cv.Scalar(162, 164, 168, 255), 1, cv.LINE_AA);
        } else if (i < 20) {
          cv.ellipse(
            lembar,
            new cv.Point(cx, cy),
            new cv.Size(11, 11),
            15,
            0,
            275,
            new cv.Scalar(76, 102, 196, 255),
            2,
            cv.LINE_AA,
          );
        } else if (i < 28) {
          cv.ellipse(
            lembar,
            new cv.Point(cx + 4, cy - 3),
            new cv.Size(13, 10),
            -18,
            0,
            360,
            new cv.Scalar(45, 45, 52, 255),
            2,
            cv.LINE_AA,
          );
        } else {
          const arah = idxPil < 3 ? 4 : -4;
          cv.circle(lembar, new cv.Point(cx + arah, cy), 13, new cv.Scalar(38, 38, 44, 255), 1, cv.LINE_AA);
        }
      }

      // No 39: 2 pilihan sama-sama dilingkari (ganda)
      {
        const pA = posisi[38].pilihan[0].pusat;
        const pC = posisi[38].pilihan[2].pusat;
        cv.circle(lembar, new cv.Point(Math.round(pA.x), Math.round(pA.y)), 11, new cv.Scalar(35, 35, 40, 255), 2, cv.LINE_AA);
        cv.circle(lembar, new cv.Point(Math.round(pC.x), Math.round(pC.y)), 11, new cv.Scalar(35, 35, 40, 255), 2, cv.LINE_AA);
      }

      // No 40: dilingkari pada D + bekas hapus abu-abu samar di inti A
      {
        const pA = posisi[39].pilihan[0].pusat;
        const pD = posisi[39].pilihan[3].pusat;
        cv.circle(lembar, new cv.Point(Math.round(pA.x), Math.round(pA.y)), 7, new cv.Scalar(196, 198, 200, 255), -1, cv.LINE_AA);
        cv.circle(lembar, new cv.Point(Math.round(pD.x), Math.round(pD.y)), 11, new cv.Scalar(35, 35, 40, 255), 2, cv.LINE_AA);
      }

      const gambar = {
        lebar: 1414,
        tinggi: 982,
        data: new Uint8ClampedArray(lembar.data),
      };

      const hasilKlasik = bacaLjkDenganOpenCv(cv, gambar, {
        template: templateBiru40,
        pengaturan: PENGATURAN_AWAL,
        kunciJawaban: kunci,
        tanpaKoreksiSudut: true,
        sertakanGambarLurus: true,
      });

      assert.equal(hasilKlasik.berhasil, true);
      assert.ok(hasilKlasik.gambarLurus);

      const semuaTitik = posisi.flatMap((s) =>
        s.pilihan.map((p) => ({ pusat: p.pusat, radius: p.radius })),
      );
      const { channelTinta, grayData } = siapkanKanalAiDariGambarLurus(
        hasilKlasik.gambarLurus,
        semuaTitik,
      );

      const mulaiAi = performance.now();
      const probs = await klasifikasiBulatanDenganAi(
        aiBulatan,
        channelTinta,
        grayData,
        hasilKlasik.gambarLurus.lebar,
        hasilKlasik.gambarLurus.tinggi,
        posisi,
      );
      const waktuAiMs = performance.now() - mulaiAi;

      const hasilAkhir = perhalusHasilDenganAiBulatan(
        hasilKlasik,
        probs,
        PENGATURAN_AWAL,
        kunci,
      );

      // Verifikasi kecepatan: inferensi 160 bulatan (40 soal) harus sangat cepat (< 1500 ms)
      assert.ok(waktuAiMs < 1500, `Inferensi AI bulatan terlalu lambat: ${waktuAiMs.toFixed(1)} ms`);

      // Verifikasi akurasi pada 36 soal dilingkari sulit
      let benar36 = 0;
      let ragu36 = 0;
      for (let i = 0; i < 36; i++) {
        if (hasilAkhir.jawabanTerbaca[i] === kunci[i]) benar36++;
        if (hasilAkhir.hasilPerNomor[i].statusMentah === 'ragu') ragu36++;
      }
      assert.ok(
        benar36 >= 35,
        `AI offline harus membaca >= 35/36 soal dilingkari sulit, terukur ${benar36}/36 (ragu=${ragu36})`,
      );
      assert.ok(ragu36 <= 1, `Ragu pada 36 soal dilingkari sulit harus <= 1, terukur ${ragu36}`);

      // Verifikasi 2 nomor kosong murni tetap 'kosong' (0 false positive)
      assert.equal(hasilAkhir.hasilPerNomor[36].statusMentah, 'kosong');
      assert.equal(hasilAkhir.hasilPerNomor[37].statusMentah, 'kosong');

      // Verifikasi nomor ganda tetap 'ganda'
      assert.equal(hasilAkhir.hasilPerNomor[38].statusMentah, 'ganda');
    } finally {
      lembar.delete();
    }
  });
});
