import assert from 'node:assert/strict';
import { before, describe, it } from 'node:test';
import type { CV } from '@techstark/opencv-js';
import { muatOpenCv } from '../src/omr/cvLoader.ts';
import {
  bacaLjkDenganOpenCv,
  deteksiDanLuruskanKertas,
} from '../src/omr/cvPipeline.ts';
import {
  KUNCI_CONTOH_40_SOAL,
  TEMPLATE_CONTOH_40_SOAL,
  buatFotoContohLjkDenganOpenCv,
} from '../src/omr/sampleTemplate.ts';
import type { GambarMentahRgba } from '../src/omr/types.ts';
import {
  bersihkanCacheTemplateXFeat,
  selaraskanFotoKeTemplateDenganXFeat,
  type MesinAiXFeat,
} from '../src/omr/xfeatAligner.ts';
import { muatAiXFeatDiNode } from './helpers/xfeatLoaderNode.ts';
import { PENGATURAN_AWAL, type TemplateLJK } from '../src/types/ljk.ts';

/**
 * Menempelkan gambar LJK lurus ke dalam kanvas meja yang lebih besar dengan
 * skala mengecil (foto agak jauh), rotasi bebas, geser tidak di tengah,
 * distorsi perspektif, dan latar meja terang bertekstur.
 */
function buatFotoKameraBebasDiMeja(
  cv: CV,
  lembarLurus: GambarMentahRgba,
  opsi: {
    lebarKanvas: number;
    tinggiKanvas: number;
    skala: number;
    rotasiDerajat: number;
    geserX: number;
    geserY: number;
    perspektif: number;
    bayangan?: number;
  },
): GambarMentahRgba {
  const { lebarKanvas, tinggiKanvas, skala, rotasiDerajat, geserX, geserY, perspektif } =
    opsi;

  // Buat latar meja terang bertekstur (kasus tersulit bagi deteksi tepi kertas biasa)
  const kanvasData = new Uint8ClampedArray(lebarKanvas * tinggiKanvas * 4);
  for (let y = 0; y < tinggiKanvas; y++) {
    for (let x = 0; x < lebarKanvas; x++) {
      const idx = (y * lebarKanvas + x) * 4;
      const serat = Math.round(
        Math.sin(x * 0.045) * 14 + Math.cos(y * 0.03 + x * 0.01) * 10,
      );
      kanvasData[idx] = Math.max(0, Math.min(255, 206 + serat));
      kanvasData[idx + 1] = Math.max(0, Math.min(255, 194 + serat));
      kanvasData[idx + 2] = Math.max(0, Math.min(255, 176 + serat));
      kanvasData[idx + 3] = 255;
    }
  }

  const w = lembarLurus.lebar;
  const h = lembarLurus.tinggi;
  const rad = (rotasiDerajat * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);

  const cx = lebarKanvas * 0.5 + geserX;
  const cy = tinggiKanvas * 0.5 + geserY;

  const transformTitik = (lx: number, ly: number, perspX: number, perspY: number) => {
    const dx = (lx - w * 0.5) * skala;
    const dy = (ly - h * 0.5) * skala;
    return {
      x: cx + dx * cos - dy * sin + perspX * w * skala,
      y: cy + dx * sin + dy * cos + perspY * h * skala,
    };
  };

  const p0 = transformTitik(0, 0, perspektif, perspektif * 0.6);
  const p1 = transformTitik(w - 1, 0, -perspektif * 0.7, -perspektif * 0.4);
  const p2 = transformTitik(w - 1, h - 1, perspektif * 0.5, -perspektif * 0.5);
  const p3 = transformTitik(0, h - 1, -perspektif * 0.6, perspektif * 0.5);

  const srcMat = cv.matFromImageData({
    width: w,
    height: h,
    data: new Uint8ClampedArray(lembarLurus.data),
  });
  const dstMat = cv.matFromImageData({
    width: lebarKanvas,
    height: tinggiKanvas,
    data: kanvasData,
  });
  const maskSrc = new cv.Mat(h, w, cv.CV_8UC1, new cv.Scalar(255));
  const maskWarp = new cv.Mat();
  const warped = new cv.Mat();

  const srcPts = cv.matFromArray(4, 1, cv.CV_32FC2, [
    0, 0,
    w - 1, 0,
    w - 1, h - 1,
    0, h - 1,
  ]);
  const dstPts = cv.matFromArray(4, 1, cv.CV_32FC2, [
    p0.x, p0.y,
    p1.x, p1.y,
    p2.x, p2.y,
    p3.x, p3.y,
  ]);
  const M = cv.getPerspectiveTransform(srcPts, dstPts);

  try {
    cv.warpPerspective(
      srcMat,
      warped,
      M,
      new cv.Size(lebarKanvas, tinggiKanvas),
      cv.INTER_LINEAR,
      cv.BORDER_CONSTANT,
      new cv.Scalar(0, 0, 0, 0),
    );
    cv.warpPerspective(
      maskSrc,
      maskWarp,
      M,
      new cv.Size(lebarKanvas, tinggiKanvas),
      cv.INTER_NEAREST,
      cv.BORDER_CONSTANT,
      new cv.Scalar(0),
    );
    warped.copyTo(dstMat, maskWarp);

    const out = new Uint8ClampedArray(dstMat.data);
    if (opsi.bayangan && opsi.bayangan > 0) {
      for (let y = 0; y < tinggiKanvas; y++) {
        for (let x = 0; x < lebarKanvas; x++) {
          const faktor = (x / lebarKanvas) * 0.65 + (y / tinggiKanvas) * 0.35;
          const gelap = Math.round(opsi.bayangan * faktor);
          const idx = (y * lebarKanvas + x) * 4;
          out[idx] = Math.max(0, out[idx] - gelap);
          out[idx + 1] = Math.max(0, out[idx + 1] - gelap);
          out[idx + 2] = Math.max(0, out[idx + 2] - gelap);
        }
      }
    }

    return { lebar: lebarKanvas, tinggi: tinggiKanvas, data: out };
  } finally {
    srcMat.delete();
    dstMat.delete();
    maskSrc.delete();
    maskWarp.delete();
    warped.delete();
    srcPts.delete();
    dstPts.delete();
    M.delete();
  }
}

/**
 * Menghasilkan lembar LJK lurus tepat seukuran `ukuranStandar` (1000x1414) tanpa margin meja,
 * persis seperti `template.gambarContoh` yang disimpan saat pembuatan template.
 */
function buatLembarLjkLurusMurni(
  cv: CV,
  template: TemplateLJK,
  jawabanDiisi: string[],
): GambarMentahRgba {
  const fotoDenganMargin = buatFotoContohLjkDenganOpenCv(cv, template, {
    jawabanDiisi,
    tanpaPenandaSudut: true,
    kemiringanDerajat: 0,
    perspektif: 0,
    bayangan: 0,
  });
  const det = deteksiDanLuruskanKertas(cv, fotoDenganMargin, {
    jenisPenanda: 'tepi-kertas',
    ukuranStandar: template.ukuranStandar,
    sertakanGambarLurus: true,
  });
  assert.equal(det.berhasil, true);
  assert.ok(det.gambarLurus);
  return det.gambarLurus;
}

describe('AI On-Device XFeat Template Alignment (Foto Bebas Tanpa Pas Bingkai)', () => {
  let cv: CV;
  let ai: MesinAiXFeat;
  let templateTanpaKotak: TemplateLJK;
  let gambarAcuanKosong: GambarMentahRgba;

  before(async () => {
    cv = await muatOpenCv();
    ai = await muatAiXFeatDiNode();
    bersihkanCacheTemplateXFeat();

    templateTanpaKotak = {
      ...TEMPLATE_CONTOH_40_SOAL,
      id: 'tpl-ai-test-tanpa-kotak',
      jenisPenanda: 'tepi-kertas',
    };

    // Gambar contoh kosong murni tepat 1000x1414 (seperti template.gambarContoh)
    gambarAcuanKosong = buatLembarLjkLurusMurni(
      cv,
      templateTanpaKotak,
      Array(40).fill(''),
    );
  });

  it('meluruskan foto LJK yang agak jauh, miring 16°, geser off-center, dan di atas meja terang bertekstur', async () => {
    const jawabanSiswa = KUNCI_CONTOH_40_SOAL.map((k, idx) => {
      if (idx === 4) return ''; // 1 kosong
      if (idx === 19) return k === 'A' ? 'B' : 'A'; // 1 salah
      return k;
    });

    const lembarSiswaLurus = buatLembarLjkLurusMurni(
      cv,
      templateTanpaKotak,
      jawabanSiswa,
    );

    const fotoBebas = buatFotoKameraBebasDiMeja(cv, lembarSiswaLurus, {
      lebarKanvas: 1400,
      tinggiKanvas: 1600,
      skala: 0.72,
      rotasiDerajat: 16,
      geserX: 85,
      geserY: -65,
      perspektif: 0.045,
      bayangan: 32,
    });

    const hasilAi = await selaraskanFotoKeTemplateDenganXFeat(
      ai,
      cv,
      fotoBebas,
      gambarAcuanKosong,
      templateTanpaKotak,
    );

    assert.equal(
      hasilAi.berhasil,
      true,
      `AI XFeat seharusnya mengunci ke template (kandidat=${hasilAi.jumlahKandidat}, inlier=${hasilAi.jumlahInlier})`,
    );
    assert.ok(
      hasilAi.jumlahInlier >= 15,
      `Inlier AI terlalu sedikit: ${hasilAi.jumlahInlier}`,
    );
    assert.ok(hasilAi.homografi && hasilAi.sudutDiFoto);

    const hasilBaca = bacaLjkDenganOpenCv(cv, fotoBebas, {
      template: templateTanpaKotak,
      pengaturan: PENGATURAN_AWAL,
      kunciJawaban: KUNCI_CONTOH_40_SOAL,
      gambarAcuan: gambarAcuanKosong,
      hasilSelarasAi: {
        homografi: hasilAi.homografi,
        sudutDiFoto: hasilAi.sudutDiFoto,
        jumlahInlier: hasilAi.jumlahInlier,
        kemiringanDerajat: hasilAi.kemiringanDerajat,
      },
      sertakanGambarLurus: false,
    });

    assert.equal(hasilBaca.berhasil, true);
    assert.equal(hasilBaca.metodeDeteksi, 'ai-template');

    let tepat = 0;
    for (let i = 0; i < 40; i++) {
      if (hasilBaca.jawabanTerbaca[i] === jawabanSiswa[i]) tepat++;
    }
    assert.ok(
      tepat >= 39,
      `Akurasi baca setelah pelurusan AI harus >= 39/40, terukur ${tepat}/40`,
    );
  });

  it('otomatis memulihkan orientasi saat foto LJK terputar 90° dibanding template', async () => {
    const jawabanSiswa = [...KUNCI_CONTOH_40_SOAL];
    const lembarSiswaLurus = buatLembarLjkLurusMurni(
      cv,
      templateTanpaKotak,
      jawabanSiswa,
    );

    // Kanvas mendatar (1600x1200) padahal template tegak (1000x1414), kertas diputar 90° + miring 5°
    const fotoTerputar90 = buatFotoKameraBebasDiMeja(cv, lembarSiswaLurus, {
      lebarKanvas: 1600,
      tinggiKanvas: 1200,
      skala: 0.78,
      rotasiDerajat: 95,
      geserX: -40,
      geserY: 30,
      perspektif: 0.03,
      bayangan: 20,
    });

    const hasilAi = await selaraskanFotoKeTemplateDenganXFeat(
      ai,
      cv,
      fotoTerputar90,
      gambarAcuanKosong,
      templateTanpaKotak,
    );

    assert.equal(
      hasilAi.berhasil,
      true,
      `AI XFeat seharusnya mendeteksi foto terputar 90° (inlier=${hasilAi.jumlahInlier})`,
    );
    assert.ok(hasilAi.homografi && hasilAi.sudutDiFoto);

    const hasilBaca = bacaLjkDenganOpenCv(cv, fotoTerputar90, {
      template: templateTanpaKotak,
      pengaturan: PENGATURAN_AWAL,
      kunciJawaban: KUNCI_CONTOH_40_SOAL,
      gambarAcuan: gambarAcuanKosong,
      hasilSelarasAi: {
        homografi: hasilAi.homografi,
        sudutDiFoto: hasilAi.sudutDiFoto,
        jumlahInlier: hasilAi.jumlahInlier,
        kemiringanDerajat: hasilAi.kemiringanDerajat,
      },
      sertakanGambarLurus: false,
    });

    assert.equal(hasilBaca.berhasil, true);
    assert.equal(hasilBaca.metodeDeteksi, 'ai-template');

    let tepat = 0;
    for (let i = 0; i < 40; i++) {
      if (hasilBaca.jawabanTerbaca[i] === jawabanSiswa[i]) tepat++;
    }
    assert.ok(
      tepat >= 39,
      `Akurasi baca foto terputar 90° harus >= 39/40, terukur ${tepat}/40`,
    );
  });
});
