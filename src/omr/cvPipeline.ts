import type { CV, Mat } from '@techstark/opencv-js';
import type { StatusJawaban, TemplateLJK, Titik } from '../types/ljk.ts';
import {
  hitungPenilaianDariBacaan,
  putuskanIdentitas,
  putuskanJawabanSatuNomor,
  putuskanNamaSiswa,
} from './decision.ts';
import {
  evaluasiGeometriSegiEmpat,
  hitungPosisiBulatanBlok,
  hitungPosisiSemuaIdentitas,
  hitungPosisiSemuaSoal,
  hitungUkuranStandarDariSudut,
  jarakTitik,
  urutkanEmpatSudut,
} from './geometry.ts';
import type {
  EmpatSudut,
  GambarMentahRgba,
  HasilBacaLJK,
  HasilBacaNomor,
  HasilDeteksiKertas,
  MetodeDeteksiKertas,
  OpsiBacaLJK,
  OpsiDeteksiKertas,
  PengukuranBulatan,
  PeringatanKualitas,
} from './types.ts';

const LEBAR_KERJA_MAKSIMAL = 1600;

interface DapatDihapus {
  delete(): void;
}

class PoolMat {
  private daftar: DapatDihapus[] = [];

  catat<T extends DapatDihapus>(obj: T): T {
    this.daftar.push(obj);
    return obj;
  }

  bersihkan(): void {
    for (let i = this.daftar.length - 1; i >= 0; i--) {
      try {
        this.daftar[i].delete();
      } catch {
        // Abaikan jika sudah dihapus sebelumnya
      }
    }
    this.daftar = [];
  }
}

interface KandidatPenanda {
  pusat: Titik;
  area: number;
  rasioIsi: number;
  kegelapan: number;
}

function buatMatDariRgba(cv: CV, gambar: GambarMentahRgba, pool: PoolMat): Mat {
  const mat = pool.catat(new cv.Mat(gambar.tinggi, gambar.lebar, cv.CV_8UC4));
  mat.data.set(gambar.data);
  return mat;
}

function ekstrakRgbaDariMat(mat: Mat): GambarMentahRgba {
  return {
    lebar: mat.cols,
    tinggi: mat.rows,
    data: new Uint8ClampedArray(mat.data),
  };
}

function buatSudutPenuh(lebar: number, tinggi: number): EmpatSudut {
  const maksX = Math.max(1, lebar - 1);
  const maksY = Math.max(1, tinggi - 1);
  return {
    kiriAtas: { x: 0, y: 0 },
    kananAtas: { x: maksX, y: 0 },
    kananBawah: { x: maksX, y: maksY },
    kiriBawah: { x: 0, y: maksY },
  };
}

/**
 * Mengecek apakah foto sudah terpotong pas ke kertas putih (tanpa latar meja gelap di pinggir).
 * Mengembalikan true jika keempat sisi pinggir gambar terang (kertas putih) dan kontras isi cukup.
 */
function apakahFotoSudahPenuhKertas(
  grayData: Uint8Array,
  lebar: number,
  tinggi: number,
  kontrasStdDev: number,
): boolean {
  if (kontrasStdDev < 18 || lebar < 100 || tinggi < 100) return false;
  const tebal = Math.max(4, Math.round(Math.min(lebar, tinggi) * 0.015));

  const rataTepi = (x0: number, y0: number, x1: number, y1: number): number => {
    let total = 0;
    let jumlah = 0;
    for (let y = y0; y < y1; y += 2) {
      const baris = y * lebar;
      for (let x = x0; x < x1; x += 2) {
        total += grayData[baris + x];
        jumlah++;
      }
    }
    return jumlah > 0 ? total / jumlah : 0;
  };

  const atas = rataTepi(0, 0, lebar, tebal);
  const bawah = rataTepi(0, tinggi - tebal, lebar, tinggi);
  const kiri = rataTepi(0, 0, tebal, tinggi);
  const kanan = rataTepi(lebar - tebal, 0, lebar, tinggi);

  // Semua 4 sisi pinggir terang seperti kertas putih (bukan meja gelap)
  return atas >= 165 && bawah >= 165 && kiri >= 165 && kanan >= 165;
}

function skalaSudut(sudut: EmpatSudut, faktor: number): EmpatSudut {
  return {
    kiriAtas: { x: sudut.kiriAtas.x * faktor, y: sudut.kiriAtas.y * faktor },
    kananAtas: { x: sudut.kananAtas.x * faktor, y: sudut.kananAtas.y * faktor },
    kananBawah: {
      x: sudut.kananBawah.x * faktor,
      y: sudut.kananBawah.y * faktor,
    },
    kiriBawah: { x: sudut.kiriBawah.x * faktor, y: sudut.kiriBawah.y * faktor },
  };
}

function cekKualitasPencahayaan(
  cv: CV,
  gray: Mat,
  pool: PoolMat,
): {
  kecerahanRataRata: number;
  kontrasStdDev: number;
  peringatan: PeringatanKualitas[];
} {
  const meanMat = pool.catat(new cv.Mat());
  const stdMat = pool.catat(new cv.Mat());
  cv.meanStdDev(gray, meanMat, stdMat);

  const kecerahanRataRata = Number(meanMat.doubleAt(0, 0).toFixed(1));
  const kontrasStdDev = Number(stdMat.doubleAt(0, 0).toFixed(1));
  const peringatan: PeringatanKualitas[] = [];

  if (kecerahanRataRata < 45) {
    peringatan.push({
      kode: 'terlalu-gelap',
      pesan:
        'Foto terlalu gelap. Pindah ke tempat yang lebih terang lalu foto ulang.',
      perluFotoUlang: true,
    });
  } else if (kecerahanRataRata > 245 && kontrasStdDev < 15) {
    peringatan.push({
      kode: 'terlalu-terang',
      pesan:
        'Foto terlalu terang atau silau. Hindari cahaya lampu langsung lalu foto ulang.',
      perluFotoUlang: true,
    });
  }

  if (kontrasStdDev < 12) {
    peringatan.push({
      kode: 'kontras-rendah',
      pesan:
        'Gambar terlalu buram atau kontras terlalu rendah. Pastikan foto fokus lalu foto ulang.',
      perluFotoUlang: true,
    });
  }

  return { kecerahanRataRata, kontrasStdDev, peringatan };
}

/**
 * Memeriksa apakah sebagian kertas tertutup bayangan gelap yang sangat tidak merata
 * dengan membandingkan kecerahan latar kertas (persentil ke-80) di 16 area (kisi 4x4).
 */
function cekBayanganTidakMerata(
  grayData: Uint8Array,
  lebar: number,
  tinggi: number,
): { berbayangKuat: boolean; selisihLatar: number } {
  const jumlahGrid = 4;
  const marginX = Math.floor(lebar * 0.05);
  const marginY = Math.floor(tinggi * 0.05);
  const lebarArea = Math.max(jumlahGrid, lebar - marginX * 2);
  const tinggiArea = Math.max(jumlahGrid, tinggi - marginY * 2);
  const lebarPetak = Math.floor(lebarArea / jumlahGrid);
  const tinggiPetak = Math.floor(tinggiArea / jumlahGrid);

  let latarMin = 255;
  let latarMaks = 0;

  for (let br = 0; br < jumlahGrid; br++) {
    const y0 = marginY + br * tinggiPetak;
    const y1 = Math.min(tinggi, y0 + tinggiPetak);
    for (let kl = 0; kl < jumlahGrid; kl++) {
      const x0 = marginX + kl * lebarPetak;
      const x1 = Math.min(lebar, x0 + lebarPetak);

      const hist = new Uint32Array(256);
      let total = 0;
      for (let y = y0; y < y1; y += 4) {
        const baris = y * lebar;
        for (let x = x0; x < x1; x += 4) {
          hist[grayData[baris + x]]++;
          total++;
        }
      }

      if (total === 0) continue;
      const target = Math.floor(total * 0.8);
      let kumulatif = 0;
      let latarPetak = 235;
      for (let v = 0; v < 256; v++) {
        kumulatif += hist[v];
        if (kumulatif >= target) {
          latarPetak = v;
          break;
        }
      }

      if (latarPetak < latarMin) latarMin = latarPetak;
      if (latarPetak > latarMaks) latarMaks = latarPetak;
    }
  }

  const selisihLatar = Math.max(0, latarMaks - latarMin);
  return {
    berbayangKuat: selisihLatar >= 70,
    selisihLatar,
  };
}

function rataRataIntensitasKotak(
  grayData: Uint8Array,
  lebar: number,
  x0: number,
  y0: number,
  w: number,
  h: number,
): number {
  let total = 0;
  let jumlah = 0;
  const xAkhir = x0 + w;
  const yAkhir = y0 + h;
  for (let y = y0; y < yAkhir; y++) {
    const baris = y * lebar;
    for (let x = x0; x < xAkhir; x++) {
      total += grayData[baris + x];
      jumlah++;
    }
  }
  return jumlah > 0 ? total / jumlah : 255;
}

function deteksiPenandaSudut(
  cv: CV,
  claheGray: Mat,
  pool: PoolMat,
): EmpatSudut | null {
  const lebar = claheGray.cols;
  const tinggi = claheGray.rows;
  const luasGambar = lebar * tinggi;

  const ukuranBlok = Math.max(
    31,
    Math.min(91, (Math.round(Math.min(lebar, tinggi) * 0.06) | 1)),
  );
  const biner = pool.catat(new cv.Mat());
  cv.adaptiveThreshold(
    claheGray,
    biner,
    255,
    cv.ADAPTIVE_THRESH_GAUSSIAN_C,
    cv.THRESH_BINARY_INV,
    ukuranBlok,
    18,
  );

  const kernel = pool.catat(
    cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(3, 3)),
  );
  cv.morphologyEx(biner, biner, cv.MORPH_CLOSE, kernel);

  const contours = pool.catat(new cv.MatVector());
  const hierarchy = pool.catat(new cv.Mat());
  cv.findContours(
    biner,
    contours,
    hierarchy,
    cv.RETR_LIST,
    cv.CHAIN_APPROX_SIMPLE,
  );

  const luasMin = luasGambar * 0.00012;
  const luasMaks = luasGambar * 0.025;
  const grayData = claheGray.data as Uint8Array;
  const kandidat: KandidatPenanda[] = [];

  for (let i = 0; i < contours.size(); i++) {
    const cnt = contours.get(i);
    try {
      const area = cv.contourArea(cnt);
      if (area < luasMin || area > luasMaks) continue;

      const rect = cv.boundingRect(cnt);
      if (rect.width < 8 || rect.height < 8) continue;

      const rasioAspek = rect.width / rect.height;
      if (rasioAspek < 0.55 || rasioAspek > 1.8) continue;

      const luasKotak = rect.width * rect.height;
      const rasioIsi = area / luasKotak;
      if (rasioIsi < 0.55) continue;

      // Pastikan bagian tengah penanda benar-benar gelap (bukan bingkai kosong)
      const marginX = Math.floor(rect.width * 0.2);
      const marginY = Math.floor(rect.height * 0.2);
      const meanInt = rataRataIntensitasKotak(
        grayData,
        lebar,
        rect.x + marginX,
        rect.y + marginY,
        Math.max(1, rect.width - 2 * marginX),
        Math.max(1, rect.height - 2 * marginY),
      );
      if (meanInt > 135) continue;

      kandidat.push({
        pusat: {
          x: rect.x + rect.width / 2,
          y: rect.y + rect.height / 2,
        },
        area,
        rasioIsi,
        kegelapan: 1 - meanInt / 255,
      });
    } finally {
      cnt.delete();
    }
  }

  if (kandidat.length < 4) return null;

  // Bagi ke 4 zona sudut pinggir gambar (abaikan bulatan/isi di area tengah kertas)
  const batasKiri = lebar * 0.38;
  const batasKanan = lebar * 0.62;
  const batasAtas = tinggi * 0.38;
  const batasBawah = tinggi * 0.62;
  const kuadran: KandidatPenanda[][] = [[], [], [], []];

  for (const k of kandidat) {
    if (k.pusat.x <= batasKiri && k.pusat.y <= batasAtas) {
      kuadran[0].push(k); // KA
    } else if (k.pusat.x >= batasKanan && k.pusat.y <= batasAtas) {
      kuadran[1].push(k); // KnA
    } else if (k.pusat.x <= batasKiri && k.pusat.y >= batasBawah) {
      kuadran[2].push(k); // KB
    } else if (k.pusat.x >= batasKanan && k.pusat.y >= batasBawah) {
      kuadran[3].push(k); // KnB
    }
  }

  if (kuadran.some((q) => q.length === 0)) return null;

  // Batasi 6 kandidat terbaik per kuadran (paling dekat ke pojok kuadran + solid & gelap)
  const pojokAcuan: Titik[] = [
    { x: 0, y: 0 },
    { x: lebar, y: 0 },
    { x: 0, y: tinggi },
    { x: lebar, y: tinggi },
  ];

  const topPerKuadran = kuadran.map((list, idx) => {
    const pojok = pojokAcuan[idx];
    return [...list]
      .sort((a, b) => {
        const skorA =
          jarakTitik(a.pusat, pojok) / Math.hypot(lebar, tinggi) -
          a.rasioIsi * 0.25 -
          a.kegelapan * 0.25;
        const skorB =
          jarakTitik(b.pusat, pojok) / Math.hypot(lebar, tinggi) -
          b.rasioIsi * 0.25 -
          b.kegelapan * 0.25;
        return skorA - skorB;
      })
      .slice(0, 6);
  });

  let terbaik: { sudut: EmpatSudut; skor: number } | null = null;

  for (const ka of topPerKuadran[0]) {
    for (const kna of topPerKuadran[1]) {
      for (const kb of topPerKuadran[2]) {
        for (const knb of topPerKuadran[3]) {
          const areaList = [ka.area, kna.area, kb.area, knb.area];
          const areaMin4 = Math.min(...areaList);
          const areaMaks4 = Math.max(...areaList);
          if (areaMaks4 / Math.max(1, areaMin4) > 3.2) continue;

          const sudut: EmpatSudut = {
            kiriAtas: ka.pusat,
            kananAtas: kna.pusat,
            kananBawah: knb.pusat,
            kiriBawah: kb.pusat,
          };

          const evalGeo = evaluasiGeometriSegiEmpat(sudut, lebar, tinggi);
          if (!evalGeo.sah || evalGeo.rasioArea < 0.32) continue;

          const rataSolid =
            (ka.rasioIsi + kna.rasioIsi + kb.rasioIsi + knb.rasioIsi) / 4;
          const rataGelap =
            (ka.kegelapan + kna.kegelapan + kb.kegelapan + knb.kegelapan) / 4;
          const konsistensiUkuran = 1 - (areaMaks4 - areaMin4) / areaMaks4;

          // Lebih suka segi empat berarea besar dengan penanda seragam, solid, dan gelap
          const skor =
            evalGeo.rasioArea * 2.0 +
            rataSolid * 0.8 +
            rataGelap * 0.8 +
            konsistensiUkuran * 0.6;

          if (!terbaik || skor > terbaik.skor) {
            terbaik = { sudut, skor };
          }
        }
      }
    }
  }

  return terbaik ? terbaik.sudut : null;
}

function cariSegiEmpatTerbesarDariBiner(
  cv: CV,
  maskBiner: Mat,
  lebar: number,
  tinggi: number,
  pool: PoolMat,
): EmpatSudut | null {
  const contours = pool.catat(new cv.MatVector());
  const hierarchy = pool.catat(new cv.Mat());
  cv.findContours(
    maskBiner,
    contours,
    hierarchy,
    cv.RETR_EXTERNAL,
    cv.CHAIN_APPROX_SIMPLE,
  );

  const kandidatKontur: Array<{ index: number; area: number }> = [];
  const luasGambar = lebar * tinggi;
  const luasMin = luasGambar * 0.25;
  const luasMaks = luasGambar * 0.995;

  for (let i = 0; i < contours.size(); i++) {
    const cnt = contours.get(i);
    try {
      const area = cv.contourArea(cnt);
      if (area >= luasMin && area <= luasMaks) {
        kandidatKontur.push({ index: i, area });
      }
    } finally {
      cnt.delete();
    }
  }

  kandidatKontur.sort((a, b) => b.area - a.area);

  for (const item of kandidatKontur.slice(0, 8)) {
    const cnt = contours.get(item.index);
    const approx = new cv.Mat();
    try {
      const peri = cv.arcLength(cnt, true);
      for (const eps of [0.02, 0.03, 0.04, 0.05]) {
        cv.approxPolyDP(cnt, approx, eps * peri, true);
        if (approx.rows === 4 && cv.isContourConvex(approx)) {
          const pts: Titik[] = [];
          for (let r = 0; r < 4; r++) {
            pts.push({
              x: approx.intAt(r, 0),
              y: approx.intAt(r, 1),
            });
          }
          const sudut = urutkanEmpatSudut(pts);
          const evaluasi = evaluasiGeometriSegiEmpat(sudut, lebar, tinggi);
          if (evaluasi.sah) {
            return sudut;
          }
        }
      }
    } finally {
      cnt.delete();
      approx.delete();
    }
  }

  return null;
}

function deteksiTepiKertas(
  cv: CV,
  gray: Mat,
  claheGray: Mat,
  pool: PoolMat,
): EmpatSudut | null {
  const lebar = gray.cols;
  const tinggi = gray.rows;

  // Jalur 1: Canny pada gambar halus CLAHE
  const blur = pool.catat(new cv.Mat());
  cv.GaussianBlur(claheGray, blur, new cv.Size(5, 5), 0);

  const canny = pool.catat(new cv.Mat());
  cv.Canny(blur, canny, 40, 120);

  const kernelTepi = pool.catat(
    cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(5, 5)),
  );
  cv.dilate(canny, canny, kernelTepi);

  const dariCanny = cariSegiEmpatTerbesarDariBiner(
    cv,
    canny,
    lebar,
    tinggi,
    pool,
  );
  if (dariCanny) return dariCanny;

  // Jalur 2: Otsu pada gambar grayscale asli (kertas terang di atas meja gelap)
  const blurAsli = pool.catat(new cv.Mat());
  cv.GaussianBlur(gray, blurAsli, new cv.Size(7, 7), 0);

  const otsu = pool.catat(new cv.Mat());
  cv.threshold(blurAsli, otsu, 0, 255, cv.THRESH_BINARY | cv.THRESH_OTSU);

  const kernelTutup = pool.catat(
    cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(9, 9)),
  );
  cv.morphologyEx(otsu, otsu, cv.MORPH_CLOSE, kernelTutup);

  return cariSegiEmpatTerbesarDariBiner(cv, otsu, lebar, tinggi, pool);
}

type WarnaTintaFormulir = 'hitam' | 'biru-cyan' | 'merah-oranye' | 'hijau';

/**
 * Mendeteksi warna tinta cetak formulir LJK (biru/cyan seperti LJK Karawang,
 * merah/oranye seperti LJK UN, hijau, atau hitam putih) dari piksel di sekitar
 * area bulatan jawaban, lalu menghasilkan kanal pengukuran yang menghilangkan
 * tinta cetak berwarna terang sambil mempertahankan pensil 2B, pulpen hitam,
 * dan pulpen biru tua tetap gelap tajam.
 */
function buatChannelTintaAdaptif(
  rgbaData: Uint8Array,
  grayHalusData: Uint8Array,
  lebar: number,
  tinggi: number,
  sampelBulatan: Array<{ pusat: Titik; radius: number }>,
): { data: Uint8Array; warnaFormulir: WarnaTintaFormulir } {
  let sumBR = 0;
  let sumGR = 0;
  let sumGB = 0;
  let jumlahPikselTinta = 0;

  // Ambil sampel warna tinta cetak dari maksimal 40 bulatan (mayoritas bulatan kosong)
  const langkah = Math.max(1, Math.floor(sampelBulatan.length / 40));
  for (let i = 0; i < sampelBulatan.length; i += langkah) {
    const { pusat, radius } = sampelBulatan[i];
    const jangkauan = Math.max(8, Math.round(radius * 1.6));
    const x0 = Math.max(0, Math.round(pusat.x) - jangkauan);
    const x1 = Math.min(lebar - 1, Math.round(pusat.x) + jangkauan);
    const y0 = Math.max(0, Math.round(pusat.y) - jangkauan);
    const y1 = Math.min(tinggi - 1, Math.round(pusat.y) + jangkauan);

    for (let y = y0; y <= y1; y += 2) {
      const baris = y * lebar;
      for (let x = x0; x <= x1; x += 2) {
        const idx = (baris + x) * 4;
        const r = rgbaData[idx];
        const g = rgbaData[idx + 1];
        const b = rgbaData[idx + 2];
        const maks = r > g ? (r > b ? r : b) : g > b ? g : b;
        const min = r < g ? (r < b ? r : b) : g < b ? g : b;
        // Ambil hanya piksel tinta cetak berwarna (bukan kertas putih & bukan hitam pekat)
        if (maks - min >= 20 && min >= 55 && maks <= 245) {
          sumBR += b - r;
          sumGR += g - r;
          sumGB += g - b;
          jumlahPikselTinta++;
        }
      }
    }
  }

  let warnaFormulir: WarnaTintaFormulir = 'hitam';
  if (jumlahPikselTinta >= 40) {
    const rataBR = sumBR / jumlahPikselTinta;
    const rataGR = sumGR / jumlahPikselTinta;
    const rataGB = sumGB / jumlahPikselTinta;

    if (rataBR >= 18) {
      warnaFormulir = 'biru-cyan';
    } else if (rataBR <= -18) {
      warnaFormulir = 'merah-oranye';
    } else if (rataGR >= 14 && rataGB >= 14) {
      warnaFormulir = 'hijau';
    }
  }

  if (warnaFormulir === 'hitam') {
    return { data: grayHalusData, warnaFormulir };
  }

  const out = new Uint8Array(lebar * tinggi);
  for (let i = 0, p = 0; i < out.length; i++, p += 4) {
    const r = rgbaData[p];
    const g = rgbaData[p + 1];
    const b = rgbaData[p + 2];
    const gray = grayHalusData[i];
    const min = r < g ? (r < b ? r : b) : g < b ? g : b;

    let kanalDrop: number;
    if (warnaFormulir === 'biru-cyan') {
      // Pada LJK biru/cyan, kanal Biru & Hijau paling terang di tinta cetak
      kanalDrop = b > g ? b : g;
    } else if (warnaFormulir === 'merah-oranye') {
      kanalDrop = r;
    } else {
      kanalDrop = g;
    }

    // Proteksi pulpen gelap & pulpen biru tua di atas LJK biru muda/cyan:
    // Tinta cetak LJK biru/cyan selalu memiliki kanal Hijau terang (G > 145) dan gray > 145,
    // sedangkan pulpen hitam/biru tua memiliki R & G jauh lebih gelap walau terkena lampu/senter.
    const adalahTintaPulpenGelap =
      warnaFormulir === 'biru-cyan'
        ? (min < 65 && gray < 120) ||
          (min < 95 && gray < 142 && (g < 138 || b - g >= 28))
        : min < 65 && gray < 115;

    if (adalahTintaPulpenGelap) {
      out[i] = Math.min(kanalDrop, Math.round(gray * 0.92 + 8));
    } else {
      out[i] = kanalDrop;
    }
  }

  return { data: out, warnaFormulir };
}

/**
 * Menghasilkan kanal tinta adaptif (bebas warna cetakan formulir biru/merah/hijau) dan
 * kanal keabuan dari gambar LJK yang sudah lurus agar dapat dibaca oleh AI Tiny-CNN offline
 * tanpa perlu alokasi OpenCV Mat tambahan.
 */
export function siapkanKanalAiDariGambarLurus(
  gambarLurus: GambarMentahRgba,
  semuaTitikBulatan: Array<{ pusat: Titik; radius: number }>,
): { channelTinta: Uint8Array; grayData: Uint8Array } {
  const { lebar, tinggi, data } = gambarLurus;
  const jumlahPiksel = lebar * tinggi;
  const grayData = new Uint8Array(jumlahPiksel);
  for (let i = 0, p = 0; i < jumlahPiksel; i++, p += 4) {
    grayData[i] = Math.round(
      data[p] * 0.299 + data[p + 1] * 0.587 + data[p + 2] * 0.114,
    );
  }
  const rgbaBytes = new Uint8Array(
    data.buffer,
    data.byteOffset,
    data.byteLength,
  );
  const { data: channelTinta } = buatChannelTintaAdaptif(
    rgbaBytes,
    grayData,
    lebar,
    tinggi,
    semuaTitikBulatan,
  );
  return { channelTinta, grayData };
}

function hitungLatarLokal(
  chData: Uint8Array,
  lebar: number,
  tinggi: number,
  cx: number,
  cy: number,
  jangkauan: number,
): number {
  const lx0 = Math.max(0, cx - jangkauan);
  const lx1 = Math.min(lebar - 1, cx + jangkauan);
  const ly0 = Math.max(0, cy - jangkauan);
  const ly1 = Math.min(tinggi - 1, cy + jangkauan);

  const hist = new Uint32Array(256);
  let totalLatar = 0;
  for (let y = ly0; y <= ly1; y += 2) {
    const baris = y * lebar;
    for (let x = lx0; x <= lx1; x += 2) {
      hist[chData[baris + x]]++;
      totalLatar++;
    }
  }

  let latarLokal = 235;
  if (totalLatar > 0) {
    const target = Math.floor(totalLatar * 0.85);
    let kumulatif = 0;
    for (let v = 0; v < 256; v++) {
      kumulatif += hist[v];
      if (kumulatif >= target) {
        latarLokal = v;
        break;
      }
    }
  }
  return latarLokal;
}

function ukurKegelapanSatuBulatan(
  grayData: Uint8Array,
  lebar: number,
  tinggi: number,
  pusat: Titik,
  radius: number,
): number {
  const cx = Math.round(pusat.x);
  const cy = Math.round(pusat.y);
  const rDalam = Math.max(1.5, radius * 0.7);
  const rDalamKuadrat = rDalam * rDalam;

  const jangkauanLatar = Math.max(12, Math.round(radius * 2.8));
  const latarLokal = hitungLatarLokal(
    grayData,
    lebar,
    tinggi,
    cx,
    cy,
    jangkauanLatar,
  );
  const rentangSkala = Math.max(48, latarLokal * 0.65);

  const x0 = Math.max(0, Math.floor(cx - rDalam));
  const x1 = Math.min(lebar - 1, Math.ceil(cx + rDalam));
  const y0 = Math.max(0, Math.floor(cy - rDalam));
  const y1 = Math.min(tinggi - 1, Math.ceil(cy + rDalam));

  let jumlahKegelapan = 0;
  let jumlahPiksel = 0;

  for (let y = y0; y <= y1; y++) {
    const dy = y - pusat.y;
    const baris = y * lebar;
    for (let x = x0; x <= x1; x++) {
      const dx = x - pusat.x;
      if (dx * dx + dy * dy > rDalamKuadrat) continue;

      const intensitas = grayData[baris + x];
      const selisih = latarLokal - intensitas;
      // Abaikan derau tekstur kertas sangat kecil (< 12 tingkat keabuan)
      if (selisih > 12) {
        const d = Math.min(1, selisih / rentangSkala);
        jumlahKegelapan += d;
      }
      jumlahPiksel++;
    }
  }

  if (jumlahPiksel === 0) return 0;
  return Number((jumlahKegelapan / jumlahPiksel).toFixed(3));
}

/**
 * Mengukur kegelapan 2 zona + sebaran 8 sektor sudut untuk setiap pilihan jawaban:
 * - `isi` & `gelapPuncakInti` (zona inti 0..rInti): menangkap bulatan yang dihitamkan,
 *   disilang (X), atau dicentang tanpa terencerkan kertas putih di luar bulatan.
 * - `cincin`, `sektorLingkar`, & `skorSektorLingkar` (zona lingkar rInti..rLingkar dibagi
 *   8 sektor 45°): menangkap lingkaran pulpen tipis maupun pensil 2B secara akurat sekaligus
 *   mengabaikan senggolan 1 sisi dari lingkaran pilihan sebelah.
 */
function ukurIsiDanCincinPilihan(
  chData: Uint8Array,
  lebar: number,
  tinggi: number,
  pusat: Titik,
  radius: number,
  jarakX?: number,
  jarakY?: number,
): {
  isi: number;
  cincin: number;
  cakupanInti: number;
  gelapPuncakInti: number;
  sektorLingkar: number;
  skorSektorLingkar: number;
} {
  const cx = Math.round(pusat.x);
  const cy = Math.round(pusat.y);

  const spasiMin = Math.min(
    jarakX ?? radius * 2.5,
    jarakY ?? radius * 2.5,
  );
  const batasSel = Math.max(radius * 1.15, spasiMin * 0.44);

  // Jaga rInti tetap di dalam bulatan asli agar tidak terencerkan kertas putih sekitar,
  // namun tetap mendukung template ber-radius kecil (<= 6 px) dengan spasi lebar.
  const targetInti = radius <= 6 ? radius * 1.35 : radius * 0.84;
  const rInti = Math.max(
    2.2,
    Math.min(batasSel * 0.6, Math.max(radius * 0.7, targetInti)),
  );
  const rLingkar = Math.max(
    rInti + 3.0,
    Math.min(batasSel * 1.08, Math.max(radius * 1.35, batasSel * 0.98)),
  );

  const jangkauanLatar = Math.max(14, Math.round(rLingkar * 2.4));
  const latarLokal = hitungLatarLokal(
    chData,
    lebar,
    tinggi,
    cx,
    cy,
    jangkauanLatar,
  );
  const rentangSkala = Math.max(48, latarLokal * 0.65);

  const x0 = Math.max(0, Math.floor(cx - rLingkar));
  const x1 = Math.min(lebar - 1, Math.ceil(cx + rLingkar));
  const y0 = Math.max(0, Math.floor(cy - rLingkar));
  const y1 = Math.min(tinggi - 1, Math.ceil(cy + rLingkar));

  const rInti2 = rInti * rInti;
  const rLingkar2 = rLingkar * rLingkar;

  let sumInti = 0;
  let cntInti = 0;
  let cntTerarsirInti = 0;
  // Histogram 16-bin untuk persentil ke-75 kegelapan inti (membedakan tinta nyata vs arsiran samar)
  const histInti = new Uint16Array(16);

  let sumCincin = 0;
  let cntCincin = 0;
  // 8 sektor sudut (masing-masing 45°): simpan 2 piksel tergelap per sektor agar tahan derau 1 piksel
  const top1Sektor = new Float32Array(8);
  const top2Sektor = new Float32Array(8);

  const duaPi = Math.PI * 2;

  for (let y = y0; y <= y1; y++) {
    const dy = y - pusat.y;
    const dy2 = dy * dy;
    const baris = y * lebar;
    for (let x = x0; x <= x1; x++) {
      const dx = x - pusat.x;
      const d2 = dx * dx + dy2;
      if (d2 > rLingkar2) continue;

      const selisih = latarLokal - chData[baris + x];
      const d = selisih > 12 ? Math.min(1, selisih / rentangSkala) : 0;
      if (d2 <= rInti2) {
        sumInti += d;
        cntInti++;
        if (selisih > 16) cntTerarsirInti++;
        const bin = Math.min(15, Math.floor(d * 15.999));
        histInti[bin]++;
      } else {
        sumCincin += d;
        cntCincin++;
        if (d > 0) {
          const sudut = Math.atan2(dy, dx) + Math.PI;
          const sIdx = Math.floor((sudut / duaPi) * 8) & 7;
          if (d >= top1Sektor[sIdx]) {
            top2Sektor[sIdx] = top1Sektor[sIdx];
            top1Sektor[sIdx] = d;
          } else if (d > top2Sektor[sIdx]) {
            top2Sektor[sIdx] = d;
          }
        }
      }
    }
  }

  // Hitung persentil ke-75 kegelapan inti dari histogram 16-bin
  let gelapPuncakInti = 0;
  if (cntInti > 0) {
    const targetP75 = Math.floor(cntInti * 0.75);
    let kum = 0;
    for (let b = 0; b < 16; b++) {
      kum += histInti[b];
      if (kum >= targetP75) {
        gelapPuncakInti = (b + 0.5) / 16;
        break;
      }
    }
  }

  // Hitung jumlah sektor gelap & rata-rata 5 sektor tergelap (225° busur):
  // lingkaran penuh/lonjong kena 5-8 sektor, sedangkan senggolan pilihan sebelah hanya 1-2 sektor.
  const urutSektor = Array.from(top2Sektor).sort((a, b) => b - a);
  let sektorLingkar = 0;
  for (let s = 0; s < 8; s++) {
    if (top2Sektor[s] >= 0.26) sektorLingkar++;
  }
  const skorSektorLingkar =
    (urutSektor[0] +
      urutSektor[1] +
      urutSektor[2] +
      urutSektor[3] +
      urutSektor[4]) /
    5;

  return {
    isi: cntInti > 0 ? Number((sumInti / cntInti).toFixed(3)) : 0,
    cincin: cntCincin > 0 ? Number((sumCincin / cntCincin).toFixed(3)) : 0,
    cakupanInti:
      cntInti > 0 ? Number((cntTerarsirInti / cntInti).toFixed(3)) : 0,
    gelapPuncakInti: Number(gelapPuncakInti.toFixed(3)),
    sektorLingkar,
    skorSektorLingkar: Number(skorSektorLingkar.toFixed(3)),
  };
}

/**
 * Mengukur kekuatan garis lingkaran cetakan pada radius r untuk mengecek apakah
 * kisi bulatan benar-benar sejajar atau bergeser secara sistematis.
 */
function skorTepiLingkaranPadaOffset(
  grayData: Uint8Array,
  lebar: number,
  tinggi: number,
  sampel: Array<{ pusat: Titik; radius: number }>,
  offsetX: number,
  offsetY: number,
): number {
  const jumlahSudut = 16;
  let totalSkor = 0;
  let terukur = 0;

  for (const item of sampel) {
    const cx = item.pusat.x + offsetX;
    const cy = item.pusat.y + offsetY;
    const r = item.radius;

    let gelapTepi = 0;
    let terangLuar = 0;
    let valid = 0;

    for (let k = 0; k < jumlahSudut; k++) {
      const theta = (k / jumlahSudut) * Math.PI * 2;
      const cosT = Math.cos(theta);
      const sinT = Math.sin(theta);

      const xTepi = Math.round(cx + cosT * r);
      const yTepi = Math.round(cy + sinT * r);
      const xLuar = Math.round(cx + cosT * (r + 4));
      const yLuar = Math.round(cy + sinT * (r + 4));

      if (
        xTepi < 0 ||
        xTepi >= lebar ||
        yTepi < 0 ||
        yTepi >= tinggi ||
        xLuar < 0 ||
        xLuar >= lebar ||
        yLuar < 0 ||
        yLuar >= tinggi
      ) {
        continue;
      }

      gelapTepi += grayData[yTepi * lebar + xTepi];
      terangLuar += grayData[yLuar * lebar + xLuar];
      valid++;
    }

    if (valid >= 8) {
      // Semakin gelap tepi dibanding tepat di luar lingkaran, semakin cocok posisinya
      totalSkor += (terangLuar - gelapTepi) / valid;
      terukur++;
    }
  }

  return terukur > 0 ? totalSkor / terukur : 0;
}

function cekPergeseranGrid(
  grayData: Uint8Array,
  lebar: number,
  tinggi: number,
  semuaBulatan: Array<{ pusat: Titik; radius: number }>,
): { bergeser: boolean; skorPergeseran: number } {
  if (semuaBulatan.length === 0) {
    return { bergeser: false, skorPergeseran: 0 };
  }

  // Ambil maksimal 24 sampel merata di seluruh lembar
  const langkah = Math.max(1, Math.floor(semuaBulatan.length / 24));
  const sampel: Array<{ pusat: Titik; radius: number }> = [];
  for (let i = 0; i < semuaBulatan.length && sampel.length < 24; i += langkah) {
    sampel.push(semuaBulatan[i]);
  }

  const rContoh = sampel[0].radius;
  const geser = Math.max(6, Math.round(rContoh * 0.75));
  const skorPusat = skorTepiLingkaranPadaOffset(
    grayData,
    lebar,
    tinggi,
    sampel,
    0,
    0,
  );

  const kandidatOffset: Array<[number, number]> = [
    [-geser, 0],
    [geser, 0],
    [0, -geser],
    [0, geser],
    [-geser, -geser],
    [geser, -geser],
    [-geser, geser],
    [geser, geser],
  ];

  let skorGeserMaks = skorPusat;
  for (const [ox, oy] of kandidatOffset) {
    const s = skorTepiLingkaranPadaOffset(
      grayData,
      lebar,
      tinggi,
      sampel,
      ox,
      oy,
    );
    if (s > skorGeserMaks) {
      skorGeserMaks = s;
    }
  }

  // Jika posisi geser menghasilkan kecocokan lingkaran jauh lebih tinggi dari posisi pusat,
  // berarti kertas melenceng dari kisi template.
  const selisih = skorGeserMaks - skorPusat;
  const bergeser = skorGeserMaks > 14 && selisih > Math.max(10, skorPusat * 0.65);

  return {
    bergeser,
    skorPergeseran: Number(Math.max(0, selisih).toFixed(1)),
  };
}

/**
 * Penyelarasan mikro per blok jawaban (±10 px, dibatasi < 70% radius bulatan)
 * berdasarkan kontras tepi lingkaran cetakan. Mengatasi kertas yang agak melengkung
 * atau terlipat halus sehingga blok soal bagian belakang tetap tepat di pusat bulatan.
 */
function hitungPosisiSoalDenganSelarasBlok(
  template: TemplateLJK,
  grayDataTepi: Uint8Array,
  lebarStd: number,
  tinggiStd: number,
) {
  const semua: ReturnType<typeof hitungPosisiSemuaSoal> = [];

  for (const blok of template.blokJawaban) {
    const soalBlok = hitungPosisiBulatanBlok(blok);
    const semuaBulatanBlok: Array<{ pusat: Titik; radius: number }> = [];
    for (const s of soalBlok) {
      for (const p of s.pilihan) {
        semuaBulatanBlok.push({ pusat: p.pusat, radius: p.radius });
      }
    }

    let geserX = 0;
    let geserY = 0;

    if (semuaBulatanBlok.length >= 4) {
      const langkah = Math.max(1, Math.floor(semuaBulatanBlok.length / 24));
      const sampel: Array<{ pusat: Titik; radius: number }> = [];
      for (let i = 0; i < semuaBulatanBlok.length && sampel.length < 24; i += langkah) {
        sampel.push(semuaBulatanBlok[i]);
      }

      const batasMaks = Math.max(3, Math.min(10, Math.round(blok.radiusBulatan * 0.65)));
      const skorPusat = skorTepiLingkaranPadaOffset(
        grayDataTepi,
        lebarStd,
        tinggiStd,
        sampel,
        0,
        0,
      );

      let bestSkor = skorPusat;
      let bestX = 0;
      let bestY = 0;

      // Pencarian kasar langkah 3 px
      const langkahKasar = Math.max(2, Math.round(batasMaks / 3));
      for (let dy = -batasMaks; dy <= batasMaks; dy += langkahKasar) {
        for (let dx = -batasMaks; dx <= batasMaks; dx += langkahKasar) {
          if (dx === 0 && dy === 0) continue;
          const s = skorTepiLingkaranPadaOffset(
            grayDataTepi,
            lebarStd,
            tinggiStd,
            sampel,
            dx,
            dy,
          );
          if (s > bestSkor) {
            bestSkor = s;
            bestX = dx;
            bestY = dy;
          }
        }
      }

      // Penghalusan ±2 px di sekitar kandidat terbaik
      const pusatX = bestX;
      const pusatY = bestY;
      for (let dy = pusatY - 2; dy <= pusatY + 2; dy++) {
        if (Math.abs(dy) > batasMaks) continue;
        for (let dx = pusatX - 2; dx <= pusatX + 2; dx++) {
          if (Math.abs(dx) > batasMaks) continue;
          if (dx === pusatX && dy === pusatY) continue;
          const s = skorTepiLingkaranPadaOffset(
            grayDataTepi,
            lebarStd,
            tinggiStd,
            sampel,
            dx,
            dy,
          );
          if (s > bestSkor) {
            bestSkor = s;
            bestX = dx;
            bestY = dy;
          }
        }
      }

      // Terapkan hanya jika lonjakan skor tepi lingkaran benar-benar signifikan (bukan derau)
      if (
        (bestX !== 0 || bestY !== 0) &&
        bestSkor > 16 &&
        bestSkor - skorPusat >= Math.max(4.5, skorPusat * 0.18)
      ) {
        geserX = bestX;
        geserY = bestY;
      }
    }

    if (geserX === 0 && geserY === 0) {
      semua.push(...soalBlok);
    } else {
      for (const s of soalBlok) {
        semua.push({
          ...s,
          pilihan: s.pilihan.map((p) => ({
            ...p,
            pusat: {
              x: p.pusat.x + geserX,
              y: p.pusat.y + geserY,
            },
          })),
        });
      }
    }
  }

  return semua.sort((a, b) => a.nomor - b.nomor);
}

/**
 * Normalisasi pencahayaan & auto-kontras dokumen sambil mempertahankan rasio warna RGB
 * (sehingga tinta cetak biru/cyan tetap bisa di-dropout, sementara bayangan hilang &
 * arsiran pensil/pulpen menjadi jauh lebih tajam).
 */
export function tingkatkanKontrasDokumenRgba(
  gambar: GambarMentahRgba,
): GambarMentahRgba {
  const { lebar, tinggi, data } = gambar;
  if (lebar < 16 || tinggi < 16) return gambar;

  // 1. Hitung peta kecerahan latar lokal (downsample 1/16 lalu box-blur 3-pass -> sangat cepat ~10ms)
  const blok = Math.max(8, Math.round(Math.min(lebar, tinggi) / 48));
  const gw = Math.max(4, Math.ceil(lebar / blok));
  const gh = Math.max(4, Math.ceil(tinggi / blok));
  const grid = new Float32Array(gw * gh);

  for (let gy = 0; gy < gh; gy++) {
    const y0 = gy * blok;
    const y1 = Math.min(tinggi, y0 + blok);
    for (let gx = 0; gx < gw; gx++) {
      const x0 = gx * blok;
      const x1 = Math.min(lebar, x0 + blok);
      // Ambil persentil ~85 (latar kertas, abaikan tinta gelap) lewat histogram ringkas
      const hist = new Uint16Array(64);
      let tot = 0;
      for (let y = y0; y < y1; y += 2) {
        const baris = y * lebar;
        for (let x = x0; x < x1; x += 2) {
          const p = (baris + x) * 4;
          const lum = (data[p] * 77 + data[p + 1] * 150 + data[p + 2] * 29) >> 8;
          hist[lum >> 2]++;
          tot++;
        }
      }
      let latar = 230;
      if (tot > 0) {
        const target = Math.floor(tot * 0.85);
        let kum = 0;
        for (let b = 0; b < 64; b++) {
          kum += hist[b];
          if (kum >= target) {
            latar = b * 4 + 2;
            break;
          }
        }
      }
      grid[gy * gw + gx] = Math.max(60, latar);
    }
  }

  // Haluskan peta latar 2 pass (3x3) agar transisi pencahayaan mulus tanpa halo
  const tmp = new Float32Array(gw * gh);
  for (let pass = 0; pass < 2; pass++) {
    const src = pass === 0 ? grid : tmp;
    const dst = pass === 0 ? tmp : grid;
    for (let gy = 0; gy < gh; gy++) {
      for (let gx = 0; gx < gw; gx++) {
        let sum = 0;
        let cnt = 0;
        for (let dy = -1; dy <= 1; dy++) {
          const ny = gy + dy;
          if (ny < 0 || ny >= gh) continue;
          for (let dx = -1; dx <= 1; dx++) {
            const nx = gx + dx;
            if (nx < 0 || nx >= gw) continue;
            sum += src[ny * gw + nx];
            cnt++;
          }
        }
        dst[gy * gw + gx] = sum / cnt;
      }
    }
  }

  // 2. Normalisasi per-piksel (interpolasi bilinear dari peta latar) + rentang kontras lembut
  const hasil = new Uint8ClampedArray(data.length);
  for (let y = 0; y < tinggi; y++) {
    const fy = y / blok - 0.5;
    const gy0 = Math.max(0, Math.min(gh - 1, Math.floor(fy)));
    const gy1 = Math.min(gh - 1, gy0 + 1);
    const wy = Math.max(0, Math.min(1, fy - gy0));
    const baris = y * lebar;

    for (let x = 0; x < lebar; x++) {
      const fx = x / blok - 0.5;
      const gx0 = Math.max(0, Math.min(gw - 1, Math.floor(fx)));
      const gx1 = Math.min(gw - 1, gx0 + 1);
      const wx = Math.max(0, Math.min(1, fx - gx0));

      const bgTop =
        grid[gy0 * gw + gx0] * (1 - wx) + grid[gy0 * gw + gx1] * wx;
      const bgBot =
        grid[gy1 * gw + gx0] * (1 - wx) + grid[gy1 * gw + gx1] * wx;
      const bg = Math.max(60, bgTop * (1 - wy) + bgBot * wy);

      const p = (baris + x) * 4;
      const faktor = 244 / bg;
      const rn = Math.min(255, data[p] * faktor);
      const gn = Math.min(255, data[p + 1] * faktor);
      const bn = Math.min(255, data[p + 2] * faktor);

      // Rentang kontras lembut [26..232] -> [0..255] sambil menjaga warna RGB proporsional
      const luma = 0.299 * rn + 0.587 * gn + 0.114 * bn;
      let lumaBaru = ((luma - 26) / (232 - 26)) * 255;
      if (lumaBaru < 0) lumaBaru = 0;
      else if (lumaBaru > 255) lumaBaru = 255;

      // Penguatan anti-silau khusus grafit pensil 2B (abu-abu netral R≈G≈B pada nada tengah 75..215):
      // Menggelapkan pensil 2B yang memantulkan lampu/senter tanpa menyentuh kertas putih (>=220)
      // dan tanpa mengubah tinta cetak berwarna (biru/cyan/merah) agar color-dropout tetap optimal.
      const maksC = rn > gn ? (rn > bn ? rn : bn) : gn > bn ? gn : bn;
      const minC = rn < gn ? (rn < bn ? rn : bn) : gn < bn ? gn : bn;
      const chroma = maksC - minC;
      if (chroma < 22 && lumaBaru > 45 && lumaBaru < 220) {
        const bobotNetral = chroma <= 12 ? 1 : (22 - chroma) / 10;
        const bobotNada = lumaBaru >= 200 ? (220 - lumaBaru) / 20 : 1;
        const norm = lumaBaru / 255;
        const gelapGrafit = Math.pow(norm, 1.65) * 255;
        const bobot = bobotNetral * bobotNada;
        lumaBaru = lumaBaru * (1 - bobot) + gelapGrafit * bobot;
      }

      if (luma <= 1) {
        hasil[p] = 0;
        hasil[p + 1] = 0;
        hasil[p + 2] = 0;
      } else {
        const skalaWarna = lumaBaru / luma;
        hasil[p] = Math.min(255, Math.round(rn * skalaWarna));
        hasil[p + 1] = Math.min(255, Math.round(gn * skalaWarna));
        hasil[p + 2] = Math.min(255, Math.round(bn * skalaWarna));
      }
      hasil[p + 3] = 255;
    }
  }

  return { lebar, tinggi, data: hasil };
}

/**
 * Memeriksa apakah matriks homografi 3x3 (H) menghasilkan transformasi segi empat
 * yang wajar (cembung, tidak terbalik, skala & distorsi masuk akal) sehingga
 * pencocokan yang meleset tidak pernah merusak gambar.
 */
function apakahHomografiWajar(
  hData: Float64Array,
  lebar: number,
  tinggi: number,
): boolean {
  if (hData.length < 9) return false;
  const proyeksikan = (x: number, y: number): Titik | null => {
    const w = hData[6] * x + hData[7] * y + hData[8];
    if (!Number.isFinite(w) || Math.abs(w) < 1e-6) return null;
    const px = (hData[0] * x + hData[1] * y + hData[2]) / w;
    const py = (hData[3] * x + hData[4] * y + hData[5]) / w;
    if (!Number.isFinite(px) || !Number.isFinite(py)) return null;
    return { x: px, y: py };
  };

  const ka = proyeksikan(0, 0);
  const kna = proyeksikan(lebar, 0);
  const knb = proyeksikan(lebar, tinggi);
  const kb = proyeksikan(0, tinggi);
  if (!ka || !kna || !knb || !kb) return false;

  const sudut: EmpatSudut = {
    kiriAtas: ka,
    kananAtas: kna,
    kananBawah: knb,
    kiriBawah: kb,
  };
  const evalGeo = evaluasiGeometriSegiEmpat(sudut, lebar, tinggi);
  return (
    evalGeo.sah &&
    evalGeo.rasioArea >= 0.45 &&
    evalGeo.rasioArea <= 2.0 &&
    evalGeo.rasioDistorsiSisi <= 1.55 &&
    evalGeo.kemiringanDerajat <= 25
  );
}

/**
 * Menyelaraskan foto terhadap `gambarAcuan` (gambarContoh kosong milik template)
 * menggunakan fitur visual CLAHE + ORB + RANSAC Homography.
 *
 * Keunggulan: tidak memerlukan 4 kotak hitam di pojok LJK; kop, teks, garis tabel,
 * dan sudut bingkai formulir otomatis menjadi jangkar virtual yang tahan terhadap
 * rotasi, skala, geser, bayangan, maupun bulatan yang sudah diisi/dilingkari siswa.
 */
function selaraskanDenganGambarAcuan(
  cv: CV,
  lurusRgba: Mat,
  gambarAcuan: GambarMentahRgba,
  pool: PoolMat,
): { mat: Mat; diselaraskan: boolean; jumlahJangkar: number } {
  const lebarStd = lurusRgba.cols;
  const tinggiStd = lurusRgba.rows;

  const acuanAsli = buatMatDariRgba(cv, gambarAcuan, pool);
  const acuanStd = pool.catat(new cv.Mat());
  if (acuanAsli.cols === lebarStd && acuanAsli.rows === tinggiStd) {
    acuanAsli.copyTo(acuanStd);
  } else {
    cv.resize(
      acuanAsli,
      acuanStd,
      new cv.Size(lebarStd, tinggiStd),
      0,
      0,
      cv.INTER_AREA,
    );
  }

  // Resolusi kerja sisi terpanjang 1000 px agar teks/logo tajam untuk ORB namun cepat (< 450 ms)
  const sisiTerpanjang = Math.max(lebarStd, tinggiStd);
  const skala = sisiTerpanjang > 1000 ? 1000 / sisiTerpanjang : 1;
  const wKerja = Math.max(160, Math.round(lebarStd * skala));
  const hKerja = Math.max(160, Math.round(tinggiStd * skala));

  const targetKecil = pool.catat(new cv.Mat());
  const refKecil = pool.catat(new cv.Mat());
  cv.resize(lurusRgba, targetKecil, new cv.Size(wKerja, hKerja), 0, 0, cv.INTER_AREA);
  cv.resize(acuanStd, refKecil, new cv.Size(wKerja, hKerja), 0, 0, cv.INTER_AREA);

  const targetGray = pool.catat(new cv.Mat());
  const refGray = pool.catat(new cv.Mat());
  cv.cvtColor(targetKecil, targetGray, cv.COLOR_RGBA2GRAY);
  cv.cvtColor(refKecil, refGray, cv.COLOR_RGBA2GRAY);

  const clahe = pool.catat(new cv.CLAHE(3.0, new cv.Size(8, 8)));
  const targetClahe = pool.catat(new cv.Mat());
  const refClahe = pool.catat(new cv.Mat());
  clahe.apply(targetGray, targetClahe);
  clahe.apply(refGray, refClahe);

  const orb = pool.catat(new cv.ORB(1500));
  const kpRef = pool.catat(new cv.KeyPointVector());
  const kpTgt = pool.catat(new cv.KeyPointVector());
  const descRef = pool.catat(new cv.Mat());
  const descTgt = pool.catat(new cv.Mat());
  const maskKosong = pool.catat(new cv.Mat());

  orb.detectAndCompute(refClahe, maskKosong, kpRef, descRef);
  orb.detectAndCompute(targetClahe, maskKosong, kpTgt, descTgt);

  if (descRef.rows < 12 || descTgt.rows < 12) {
    return { mat: lurusRgba, diselaraskan: false, jumlahJangkar: 0 };
  }

  const bf = pool.catat(new cv.BFMatcher(cv.NORM_HAMMING, false));
  const matches = pool.catat(new cv.DMatchVectorVector());
  bf.knnMatch(descTgt, descRef, matches, 2);

  const goodSrc: number[] = [];
  const goodDst: number[] = [];

  for (let i = 0; i < matches.size(); i++) {
    const mVec = matches.get(i);
    try {
      if (mVec.size() >= 2) {
        const m = mVec.get(0);
        const n = mVec.get(1);
        if (m.distance < 0.78 * n.distance) {
          const ptT = kpTgt.get(m.queryIdx).pt;
          const ptR = kpRef.get(m.trainIdx).pt;
          goodSrc.push(ptT.x / skala, ptT.y / skala);
          goodDst.push(ptR.x / skala, ptR.y / skala);
        }
      }
    } finally {
      mVec.delete();
    }
  }

  const jumlahCocok = goodSrc.length / 2;
  if (jumlahCocok < 10) {
    return { mat: lurusRgba, diselaraskan: false, jumlahJangkar: jumlahCocok };
  }

  const srcMat = pool.catat(
    cv.matFromArray(jumlahCocok, 1, cv.CV_32FC2, goodSrc),
  );
  const dstMat = pool.catat(
    cv.matFromArray(jumlahCocok, 1, cv.CV_32FC2, goodDst),
  );
  const inlierMask = pool.catat(new cv.Mat());
  const H = pool.catat(
    cv.findHomography(srcMat, dstMat, cv.RANSAC, 5.0, inlierMask),
  );

  if (H.empty() || H.rows !== 3 || H.cols !== 3) {
    return { mat: lurusRgba, diselaraskan: false, jumlahJangkar: 0 };
  }

  let jumlahInlier = 0;
  for (let i = 0; i < inlierMask.rows; i++) {
    if (inlierMask.ucharAt(i, 0)) jumlahInlier++;
  }

  if (jumlahInlier < 10) {
    return { mat: lurusRgba, diselaraskan: false, jumlahJangkar: jumlahInlier };
  }

  const hData = new Float64Array(H.data64F);
  if (!apakahHomografiWajar(hData, lebarStd, tinggiStd)) {
    return { mat: lurusRgba, diselaraskan: false, jumlahJangkar: jumlahInlier };
  }

  const hasil = pool.catat(new cv.Mat());
  cv.warpPerspective(
    lurusRgba,
    hasil,
    H,
    new cv.Size(lebarStd, tinggiStd),
    cv.INTER_LINEAR,
    cv.BORDER_REPLICATE,
  );

  return { mat: hasil, diselaraskan: true, jumlahJangkar: jumlahInlier };
}

function luruskanPerspektif(
  cv: CV,
  sumber: Mat,
  sudut: EmpatSudut,
  lebarTujuan: number,
  tinggiTujuan: number,
  pool: PoolMat,
): Mat {
  const srcPts = pool.catat(
    cv.matFromArray(4, 1, cv.CV_32FC2, [
      sudut.kiriAtas.x,
      sudut.kiriAtas.y,
      sudut.kananAtas.x,
      sudut.kananAtas.y,
      sudut.kananBawah.x,
      sudut.kananBawah.y,
      sudut.kiriBawah.x,
      sudut.kiriBawah.y,
    ]),
  );

  const dstPts = pool.catat(
    cv.matFromArray(4, 1, cv.CV_32FC2, [
      0,
      0,
      lebarTujuan - 1,
      0,
      lebarTujuan - 1,
      tinggiTujuan - 1,
      0,
      tinggiTujuan - 1,
    ]),
  );

  const matriks = pool.catat(cv.getPerspectiveTransform(srcPts, dstPts));
  const hasil = pool.catat(new cv.Mat());
  cv.warpPerspective(
    sumber,
    hasil,
    matriks,
    new cv.Size(lebarTujuan, tinggiTujuan),
    cv.INTER_LINEAR,
    cv.BORDER_REPLICATE,
  );
  return hasil;
}

export function deteksiDanLuruskanKertas(
  cv: CV,
  gambar: GambarMentahRgba,
  opsi: OpsiDeteksiKertas,
): HasilDeteksiKertas {
  const mulai = performance.now();
  const pool = new PoolMat();

  try {
    const rgbaAsli = buatMatDariRgba(cv, gambar, pool);

    // Langkah 1: kecilkan ke lebar sekitar 1600 piksel agar cepat
    let skalaKeKerja = 1;
    let rgbaKerja = rgbaAsli;
    if (gambar.lebar > LEBAR_KERJA_MAKSIMAL) {
      skalaKeKerja = LEBAR_KERJA_MAKSIMAL / gambar.lebar;
      const tinggiBaru = Math.max(1, Math.round(gambar.tinggi * skalaKeKerja));
      rgbaKerja = pool.catat(new cv.Mat());
      cv.resize(
        rgbaAsli,
        rgbaKerja,
        new cv.Size(LEBAR_KERJA_MAKSIMAL, tinggiBaru),
        0,
        0,
        cv.INTER_AREA,
      );
    }

    // Langkah 2: ubah ke abu-abu & CLAHE
    const grayKerja = pool.catat(new cv.Mat());
    cv.cvtColor(rgbaKerja, grayKerja, cv.COLOR_RGBA2GRAY);

    const { peringatan, kontrasStdDev } = cekKualitasPencahayaan(
      cv,
      grayKerja,
      pool,
    );

    const clahe = pool.catat(new cv.CLAHE(2.5, new cv.Size(8, 8)));
    const claheKerja = pool.catat(new cv.Mat());
    clahe.apply(grayKerja, claheKerja);

    // Langkah 3: temukan 4 sudut kertas (atau pakai utuh jika tanpa koreksi sudut)
    let metode: MetodeDeteksiKertas = 'gagal';
    let sudutKerja: EmpatSudut | null = null;
    const fotoPenuhKertas = apakahFotoSudahPenuhKertas(
      grayKerja.data as Uint8Array,
      rgbaKerja.cols,
      rgbaKerja.rows,
      kontrasStdDev,
    );

    if (opsi.tanpaKoreksiSudut) {
      sudutKerja = buatSudutPenuh(rgbaKerja.cols, rgbaKerja.rows);
      metode = 'langsung';
    } else if (opsi.sudutManual) {
      sudutKerja = skalaSudut(opsi.sudutManual, skalaKeKerja);
      metode = 'manual';
    } else if (opsi.jenisPenanda === 'penanda-sudut') {
      sudutKerja = deteksiPenandaSudut(cv, claheKerja, pool);
      if (sudutKerja) {
        metode = 'penanda-sudut';
      } else if (fotoPenuhKertas) {
        sudutKerja = buatSudutPenuh(rgbaKerja.cols, rgbaKerja.rows);
        metode = 'langsung';
      } else {
        sudutKerja = deteksiTepiKertas(cv, grayKerja, claheKerja, pool);
        if (sudutKerja) metode = 'tepi-kertas';
      }
    } else {
      if (fotoPenuhKertas) {
        sudutKerja = buatSudutPenuh(rgbaKerja.cols, rgbaKerja.rows);
        metode = 'langsung';
      } else {
        sudutKerja = deteksiTepiKertas(cv, grayKerja, claheKerja, pool);
        if (sudutKerja) {
          metode = 'tepi-kertas';
        } else {
          sudutKerja = deteksiPenandaSudut(cv, claheKerja, pool);
          if (sudutKerja) metode = 'penanda-sudut';
        }
      }
    }

    if (!sudutKerja) {
      peringatan.push({
        kode: 'kertas-tidak-ditemukan',
        pesan:
          'Kertas LJK tidak ditemukan. Pastikan seluruh kertas dan keempat pojok masuk bingkai, lalu foto ulang.',
        perluFotoUlang: true,
      });

      return {
        berhasil: false,
        metode: 'gagal',
        sudut: null,
        kemiringanDerajat: 0,
        peringatan,
        waktuProsesMs: Math.round(performance.now() - mulai),
      };
    }

    const evalGeo = evaluasiGeometriSegiEmpat(
      sudutKerja,
      rgbaKerja.cols,
      rgbaKerja.rows,
    );
    if (evalGeo.kemiringanDerajat > 18 || evalGeo.rasioDistorsiSisi > 1.38) {
      peringatan.push({
        kode: 'kemiringan-berlebihan',
        pesan:
          'Posisi kertas tampak terlalu miring. Ratakan kertas dan foto tegak lurus dari atas.',
        perluFotoUlang: true,
      });
    }

    const sudutAsli = skalaSudut(sudutKerja, 1 / skalaKeKerja);
    const ukuranTujuan =
      opsi.ukuranStandar ?? hitungUkuranStandarDariSudut(sudutAsli);
    let gambarLurus: GambarMentahRgba | undefined;

    if (opsi.sertakanGambarLurus !== false) {
      let lurusRgba: Mat;
      if (metode === 'langsung') {
        lurusRgba = pool.catat(new cv.Mat());
        cv.resize(
          rgbaKerja,
          lurusRgba,
          new cv.Size(ukuranTujuan.lebar, ukuranTujuan.tinggi),
          0,
          0,
          cv.INTER_AREA,
        );
      } else {
        lurusRgba = luruskanPerspektif(
          cv,
          rgbaKerja,
          sudutKerja,
          ukuranTujuan.lebar,
          ukuranTujuan.tinggi,
          pool,
        );
      }
      const lurusGrayDeteksi = pool.catat(new cv.Mat());
      cv.cvtColor(lurusRgba, lurusGrayDeteksi, cv.COLOR_RGBA2GRAY);
      const cekBayangan = cekBayanganTidakMerata(
        lurusGrayDeteksi.data as Uint8Array,
        ukuranTujuan.lebar,
        ukuranTujuan.tinggi,
      );
      if (cekBayangan.berbayangKuat) {
        peringatan.push({
          kode: 'berbayang-kuat',
          pesan:
            'Sebagian kertas tertutup bayangan gelap. Hindari bayangan tangan atau HP, pindah ke tempat yang cahayanya merata, lalu foto ulang.',
          perluFotoUlang: true,
        });
      }
      gambarLurus = ekstrakRgbaDariMat(lurusRgba);
    }

    return {
      berhasil: true,
      metode,
      sudut: sudutAsli,
      kemiringanDerajat: evalGeo.kemiringanDerajat,
      ukuranLurus: ukuranTujuan,
      gambarLurus,
      peringatan,
      waktuProsesMs: Math.round(performance.now() - mulai),
    };
  } finally {
    pool.bersihkan();
  }
}

export function bacaLjkDenganOpenCv(
  cv: CV,
  gambar: GambarMentahRgba,
  opsi: OpsiBacaLJK,
): HasilBacaLJK {
  const mulai = performance.now();
  const pool = new PoolMat();

  try {
    const { template, pengaturan, kunciJawaban, sudutManual } = opsi;
    const gambarMasuk = opsi.tingkatkanKontras
      ? tingkatkanKontrasDokumenRgba(gambar)
      : gambar;
    const rgbaAsli = buatMatDariRgba(cv, gambarMasuk, pool);

    // 1. Resize foto ke lebar maks 1600 piksel
    let skalaKeKerja = 1;
    let rgbaKerja = rgbaAsli;
    if (gambar.lebar > LEBAR_KERJA_MAKSIMAL) {
      skalaKeKerja = LEBAR_KERJA_MAKSIMAL / gambar.lebar;
      const tinggiBaru = Math.max(1, Math.round(gambar.tinggi * skalaKeKerja));
      rgbaKerja = pool.catat(new cv.Mat());
      cv.resize(
        rgbaAsli,
        rgbaKerja,
        new cv.Size(LEBAR_KERJA_MAKSIMAL, tinggiBaru),
        0,
        0,
        cv.INTER_AREA,
      );
    }

    // 2. Abu-abu & perbaikan kontras (CLAHE)
    const grayKerja = pool.catat(new cv.Mat());
    cv.cvtColor(rgbaKerja, grayKerja, cv.COLOR_RGBA2GRAY);

    const kualitasCahaya = cekKualitasPencahayaan(cv, grayKerja, pool);
    const peringatan: PeringatanKualitas[] = [...kualitasCahaya.peringatan];

    const claheAwal = pool.catat(new cv.CLAHE(2.5, new cv.Size(8, 8)));
    const claheKerja = pool.catat(new cv.Mat());
    claheAwal.apply(grayKerja, claheKerja);

    // 3. Temukan 4 sudut kertas / penanda sudut (atau pakai hasil AI XFeat langsung dari template)
    let metodeDeteksi: MetodeDeteksiKertas = 'gagal';
    let sudutKerja: EmpatSudut | null = null;
    const pakaiAiTemplate = Boolean(
      !sudutManual &&
        opsi.hasilSelarasAi &&
        opsi.hasilSelarasAi.homografi.length === 9,
    );

    if (pakaiAiTemplate && opsi.hasilSelarasAi) {
      sudutKerja = skalaSudut(opsi.hasilSelarasAi.sudutDiFoto, skalaKeKerja);
      metodeDeteksi = 'ai-template';
    } else {
      const fotoPenuhKertas = apakahFotoSudahPenuhKertas(
        grayKerja.data as Uint8Array,
        rgbaKerja.cols,
        rgbaKerja.rows,
        kualitasCahaya.kontrasStdDev,
      );

      if (opsi.tanpaKoreksiSudut) {
        sudutKerja = buatSudutPenuh(rgbaKerja.cols, rgbaKerja.rows);
        metodeDeteksi = 'langsung';
      } else if (sudutManual) {
        sudutKerja = skalaSudut(sudutManual, skalaKeKerja);
        metodeDeteksi = 'manual';
      } else if (template.jenisPenanda === 'penanda-sudut') {
        sudutKerja = deteksiPenandaSudut(cv, claheKerja, pool);
        if (sudutKerja) {
          metodeDeteksi = 'penanda-sudut';
        } else if (fotoPenuhKertas) {
          sudutKerja = buatSudutPenuh(rgbaKerja.cols, rgbaKerja.rows);
          metodeDeteksi = 'langsung';
        } else {
          sudutKerja = deteksiTepiKertas(cv, grayKerja, claheKerja, pool);
          if (sudutKerja) metodeDeteksi = 'tepi-kertas';
        }
      } else {
        if (fotoPenuhKertas) {
          sudutKerja = buatSudutPenuh(rgbaKerja.cols, rgbaKerja.rows);
          metodeDeteksi = 'langsung';
        } else {
          sudutKerja = deteksiTepiKertas(cv, grayKerja, claheKerja, pool);
          if (sudutKerja) {
            metodeDeteksi = 'tepi-kertas';
          } else {
            sudutKerja = deteksiPenandaSudut(cv, claheKerja, pool);
            if (sudutKerja) metodeDeteksi = 'penanda-sudut';
          }
        }
      }
    }

    if (!sudutKerja) {
      peringatan.push({
        kode: 'kertas-tidak-ditemukan',
        pesan:
          'Kertas LJK tidak ditemukan. Pastikan seluruh kertas dan keempat pojok masuk bingkai, lalu foto ulang.',
        perluFotoUlang: true,
      });

      return {
        berhasil: false,
        perluFotoUlang: true,
        peringatan,
        metodeDeteksi: 'gagal',
        sudutTerdeteksi: null,
        metrikKualitas: {
          kecerahanRataRata: kualitasCahaya.kecerahanRataRata,
          kontrasStdDev: kualitasCahaya.kontrasStdDev,
          rasioRagu: 0,
          kemiringanDerajat: 0,
          skorPergeseran: 0,
        },
        hasilPerNomor: [],
        jawabanTerbaca: [],
        statusPerNomor: [],
        waktuProsesMs: Math.round(performance.now() - mulai),
      };
    }

    const evalGeo = evaluasiGeometriSegiEmpat(
      sudutKerja,
      rgbaKerja.cols,
      rgbaKerja.rows,
    );
    const kemiringanEfektif =
      pakaiAiTemplate && opsi.hasilSelarasAi
        ? opsi.hasilSelarasAi.kemiringanDerajat
        : evalGeo.kemiringanDerajat;

    // Jika AI sudah meluruskan langsung dari foto bebas ke template, jangan tolak foto yang agak miring
    if (!pakaiAiTemplate) {
      if (evalGeo.kemiringanDerajat > 18 || evalGeo.rasioDistorsiSisi > 1.38) {
        peringatan.push({
          kode: 'kemiringan-berlebihan',
          pesan:
            'Posisi kertas tampak tidak sejajar, mohon foto ulang.',
          perluFotoUlang: true,
        });
      }

      // Periksa apakah orientasi foto (mendatar/tegak) bertolak belakang dengan template
      const ukuranFotoKertas = hitungUkuranStandarDariSudut(sudutKerja);
      const rasioTemplate =
        template.ukuranStandar.lebar / Math.max(1, template.ukuranStandar.tinggi);
      const rasioFoto =
        ukuranFotoKertas.lebar / Math.max(1, ukuranFotoKertas.tinggi);
      if (
        (rasioTemplate > 1.15 && rasioFoto < 0.87) ||
        (rasioTemplate < 0.87 && rasioFoto > 1.15)
      ) {
        peringatan.push({
          kode: 'kemiringan-berlebihan',
          pesan:
            'Arah foto kertas berbeda dengan template (mendatar/tegak). Putar posisi HP atau kertas agar searah dengan template, lalu foto ulang.',
          perluFotoUlang: true,
        });
      }
    }

    // 4. Luruskan perspektif ke ukuran standar template
    const lebarStd = template.ukuranStandar.lebar;
    const tinggiStd = template.ukuranStandar.tinggi;

    let lurusRgba: Mat;
    if (pakaiAiTemplate && opsi.hasilSelarasAi) {
      // Warp satu tahap langsung dari foto resolusi penuh menggunakan homografi AI XFeat
      const hMat = pool.catat(
        cv.matFromArray(3, 3, cv.CV_64FC1, Array.from(opsi.hasilSelarasAi.homografi)),
      );
      lurusRgba = pool.catat(new cv.Mat());
      cv.warpPerspective(
        rgbaAsli,
        lurusRgba,
        hMat,
        new cv.Size(lebarStd, tinggiStd),
        cv.INTER_LINEAR,
        cv.BORDER_REPLICATE,
      );
    } else if (metodeDeteksi === 'langsung') {
      lurusRgba = pool.catat(new cv.Mat());
      cv.resize(
        rgbaKerja,
        lurusRgba,
        new cv.Size(lebarStd, tinggiStd),
        0,
        0,
        cv.INTER_AREA,
      );
    } else {
      lurusRgba = luruskanPerspektif(
        cv,
        rgbaKerja,
        sudutKerja,
        lebarStd,
        tinggiStd,
        pool,
      );
    }

    // 4b. Jika belum diselaraskan oleh AI XFeat namun gambar contoh template tersedia,
    //     lakukan penyelarasan jangkar visual OpenCV (ORB) sebagai cadangan
    if (!pakaiAiTemplate && opsi.gambarAcuan && !sudutManual) {
      const hasilSelaras = selaraskanDenganGambarAcuan(
        cv,
        lurusRgba,
        opsi.gambarAcuan,
        pool,
      );
      if (hasilSelaras.diselaraskan) {
        lurusRgba = hasilSelaras.mat;
        if (hasilSelaras.jumlahJangkar >= 3 && metodeDeteksi === 'langsung') {
          metodeDeteksi = 'jangkar-template';
        }
      }
    }

    const lurusGray = pool.catat(new cv.Mat());
    cv.cvtColor(lurusRgba, lurusGray, cv.COLOR_RGBA2GRAY);

    // Haluskan sedikit derau sensor kamera tanpa membesar-besarkan arsiran tipis/bekas hapus
    const lurusHalus = pool.catat(new cv.Mat());
    cv.GaussianBlur(lurusGray, lurusHalus, new cv.Size(3, 3), 0);

    // Terapkan CLAHE khusus untuk pengecekan tepi lingkaran (keselarasan kisi)
    const claheLurus = pool.catat(new cv.CLAHE(2.0, new cv.Size(8, 8)));
    const lurusClahe = pool.catat(new cv.Mat());
    claheLurus.apply(lurusGray, lurusClahe);

    const grayDataUkur = lurusHalus.data as Uint8Array;
    const grayDataTepi = lurusClahe.data as Uint8Array;

    const cekBayangan = cekBayanganTidakMerata(grayDataUkur, lebarStd, tinggiStd);
    if (cekBayangan.berbayangKuat) {
      peringatan.push({
        kode: 'berbayang-kuat',
        pesan:
          'Sebagian kertas tertutup bayangan gelap. Hindari bayangan tangan atau HP, pindah ke tempat yang cahayanya merata, lalu foto ulang.',
        perluFotoUlang: true,
      });
    }

    // 5. Hitung posisi bulatan. Jika penyelarasan berbasis template (AI/jangkar) aktif,
    //    terapkan penyelarasan mikro per blok (anti-lengkung kertas); untuk deteksi klasik
    //    pertahankan kisi asli agar pergeseran sistematis besar tetap memicu peringatan PRD.
    const posisiSoal =
      metodeDeteksi === 'ai-template' || metodeDeteksi === 'jangkar-template'
        ? hitungPosisiSoalDenganSelarasBlok(
            template,
            grayDataTepi,
            lebarStd,
            tinggiStd,
          )
        : hitungPosisiSemuaSoal(template);
    const semuaTitikBulatan: Array<{ pusat: Titik; radius: number }> = [];
    for (const soal of posisiSoal) {
      for (const pil of soal.pilihan) {
        semuaTitikBulatan.push({ pusat: pil.pusat, radius: pil.radius });
      }
    }

    const { data: channelTinta, warnaFormulir } = buatChannelTintaAdaptif(
      lurusRgba.data as Uint8Array,
      grayDataUkur,
      lebarStd,
      tinggiStd,
      semuaTitikBulatan,
    );

    const hasilPerNomor: HasilBacaNomor[] = [];

    for (const soal of posisiSoal) {
      const ukurBaris = soal.pilihan.map((pil) => ({
        pil,
        ...ukurIsiDanCincinPilihan(
          channelTinta,
          lebarStd,
          tinggiStd,
          pil.pusat,
          pil.radius,
          soal.jarakX,
          soal.jarakY,
        ),
      }));

      // Hitung nilai dasar cincin, sektor sudut, & isi (terendah ke-2) di baris ini untuk
      // mendeteksi jawaban dilingkari (pulpen tipis/biru maupun pensil 2B) serta pensil 2B
      // mengkilap tanpa false positive pada bulatan kosong maupun senggolan pilihan sebelah.
      const cincinUrut = ukurBaris
        .map((u) => u.cincin)
        .sort((a, b) => a - b);
      const dasarCincin = cincinUrut.length >= 2 ? cincinUrut[1] : 0;

      const sektorUrut = ukurBaris
        .map((u) => u.skorSektorLingkar)
        .sort((a, b) => a - b);
      const dasarSektor = sektorUrut.length >= 2 ? sektorUrut[1] : 0;

      const isiUrut = ukurBaris.map((u) => u.isi).sort((a, b) => a - b);
      const dasarIsi = isiUrut.length >= 2 ? isiUrut[1] : 0;

      const rincianBaris = ukurBaris.map((u) => {
        const lonjakanCincin = Math.max(0, u.cincin - dasarCincin);
        const lonjakanSektor = Math.max(0, u.skorSektorLingkar - dasarSektor);

        // Deteksi jawaban dilingkari berbasis 8 sektor sudut:
        // - >= 5 sektor gelap: lingkaran penuh/lonjong tipis (pulpen atau pensil 2B)
        // - 4 sektor gelap: lingkaran agak geser/terbuka sebagian
        // - >= 3 sektor & cincin pekat: coretan tebal melingkar
        // Senggolan tepi dari lingkaran pilihan sebelah (hanya 1-2 sektor) otomatis diabaikan!
        let rasioCincinEfektif = 0;
        if (
          u.sektorLingkar >= 5 &&
          lonjakanSektor >= 0.2 &&
          lonjakanCincin >= 0.055
        ) {
          rasioCincinEfektif = Number(
            Math.min(1, 0.24 + lonjakanSektor * 0.72 + lonjakanCincin * 1.1).toFixed(3),
          );
        } else if (
          u.sektorLingkar >= 4 &&
          lonjakanSektor >= 0.2 &&
          lonjakanCincin >= 0.09
        ) {
          rasioCincinEfektif = Number(
            Math.min(1, 0.18 + lonjakanSektor * 0.62 + lonjakanCincin * 1.15).toFixed(3),
          );
        } else if (u.sektorLingkar >= 3 && lonjakanCincin >= 0.14) {
          rasioCincinEfektif = Number(
            Math.min(1, lonjakanCincin * 1.55 + 0.16).toFixed(3),
          );
        }

        // Penguatan khusus pensil 2B yang memantulkan cahaya (silau lampu/senter) maupun
        // coretan pulpen silang (X)/centang tegas di dalam inti:
        let isiEfektif = u.isi;
        if (
          warnaFormulir !== 'hitam' &&
          u.cakupanInti >= 0.7 &&
          u.isi >= 0.24 &&
          u.isi - dasarIsi >= 0.14
        ) {
          isiEfektif = Number(Math.min(1, u.isi * 1.38 + 0.06).toFixed(3));
        } else if (
          u.gelapPuncakInti >= 0.56 &&
          u.isi >= 0.24 &&
          u.isi - dasarIsi >= 0.15
        ) {
          isiEfektif = Number(
            Math.max(isiEfektif, Math.min(1, u.isi * 1.35 + 0.14)).toFixed(3),
          );
        }

        return {
          u,
          lonjakanSektor,
          isiEfektif,
          rasioCincinEfektif,
          rasioGelap: Math.max(isiEfektif, rasioCincinEfektif),
        };
      });

      // Penyelarasan relatif satu baris ("hitam/dilingkari sendirian"):
      // 1) Jika tepat 1 pilihan sudah sangat pekat (>= 0.58) dan pilihan lain hanya sedikit
      //    tersenggol di ring luar (intinya tetap bersih), redam efek senggolan luarnya.
      // 2) Jika tepat 1 pilihan mencolok sendiri di zona nanggung (0.30..ambangTerisi) dengan
      //    tinta nyata/lingkaran utuh sementara semua pilihan lain bersih seragam (tanpa bekas
      //    hapus), naikkan ke zona terisi agar tidak memicu 'ragu' palsu.
      const indeksUrut = rincianBaris
        .map((_, idx) => idx)
        .sort((a, b) => rincianBaris[b].rasioGelap - rincianBaris[a].rasioGelap);

      if (indeksUrut.length >= 2) {
        const idx1 = indeksUrut[0];
        const idx2 = indeksUrut[1];
        const v1 = rincianBaris[idx1].rasioGelap;
        const v2 = rincianBaris[idx2].rasioGelap;
        const dasarRow =
          indeksUrut.length >= 3
            ? rincianBaris[indeksUrut[indeksUrut.length - 2]].rasioGelap
            : 0;

        if (v1 >= 0.58) {
          for (let i = 0; i < rincianBaris.length; i++) {
            if (i === idx1) continue;
            const r = rincianBaris[i];
            if (
              r.rasioCincinEfektif > r.isiEfektif &&
              r.isiEfektif < pengaturan.ambangKosong - 0.02 &&
              r.u.sektorLingkar < 5 &&
              v1 - r.rasioGelap >= 0.25
            ) {
              r.rasioGelap = r.isiEfektif;
            }
          }
        } else if (
          v1 >= 0.3 &&
          v1 < pengaturan.ambangTerisi &&
          v1 - v2 >= 0.17 &&
          v2 < pengaturan.ambangKosong &&
          v2 - dasarRow <= 0.07
        ) {
          const pemenang = rincianBaris[idx1];
          const buktiTintaNyata =
            (pemenang.u.sektorLingkar >= 5 && pemenang.lonjakanSektor >= 0.2) ||
            pemenang.u.gelapPuncakInti >= 0.56 ||
            (warnaFormulir !== 'hitam' && pemenang.u.cakupanInti >= 0.72);
          if (buktiTintaNyata) {
            pemenang.rasioGelap = Number(
              Math.max(v1, pengaturan.ambangTerisi + 0.06).toFixed(3),
            );
          }
        }
      }

      const pengukuranMentah: Array<Omit<PengukuranBulatan, 'status'>> =
        rincianBaris.map(({ u, rasioGelap }) => ({
          label: u.pil.label,
          pusat: u.pil.pusat,
          radius: u.pil.radius,
          rasioGelap,
        }));

      // 6. Putuskan jawaban per nomor relatif terhadap baris yang sama
      hasilPerNomor.push(
        putuskanJawabanSatuNomor(soal.nomor, pengukuranMentah, pengaturan),
      );
    }

    // 5b. Baca area nama siswa (blokNama A-Z) atau identitas lama (blokIdentitas 0-9)
    const posisiIdentitas = hitungPosisiSemuaIdentitas(template);
    const kolomIdentitasMentah = posisiIdentitas.map((kolom) => ({
      kolomKe: kolom.kolomKe,
      bulatan: kolom.digit.map((d) => ({
        label: d.label,
        pusat: d.pusat,
        radius: d.radius,
        rasioGelap: ukurKegelapanSatuBulatan(
          channelTinta,
          lebarStd,
          tinggiStd,
          d.pusat,
          d.radius,
        ),
      })),
    }));

    const identitas =
      kolomIdentitasMentah.length > 0
        ? template.blokNama
          ? putuskanNamaSiswa(kolomIdentitasMentah, pengaturan)
          : putuskanIdentitas(kolomIdentitasMentah, pengaturan)
        : undefined;

    // 7. Periksa kualitas keseluruhan (jumlah ragu & keselarasan posisi bulatan)
    const jumlahRagu = hasilPerNomor.filter(
      (h) => h.statusMentah === 'ragu',
    ).length;
    const rasioRagu =
      hasilPerNomor.length > 0 ? jumlahRagu / hasilPerNomor.length : 0;

    if (rasioRagu * 100 > pengaturan.batasRaguPersen) {
      peringatan.push({
        kode: 'banyak-ragu',
        pesan: `Terlalu banyak nomor yang meragukan (${jumlahRagu} dari ${hasilPerNomor.length} soal). Mohon foto ulang di tempat yang lebih terang.`,
        perluFotoUlang: true,
      });
    }

    const cekGeser = cekPergeseranGrid(
      grayDataTepi,
      lebarStd,
      tinggiStd,
      semuaTitikBulatan,
    );
    if (
      cekGeser.bergeser &&
      metodeDeteksi !== 'jangkar-template' &&
      metodeDeteksi !== 'ai-template'
    ) {
      peringatan.push({
        kode: 'posisi-bergeser',
        pesan: 'Posisi kertas tampak tidak sejajar, mohon foto ulang.',
        perluFotoUlang: true,
      });
    }

    // 8. Hitung penilaian jika kunci jawaban diberikan
    const jawabanTerbaca = hasilPerNomor.map((h) => h.jawabanTerbaca);
    let statusPerNomor: StatusJawaban[];
    let ringkasanNilai: HasilBacaLJK['ringkasanNilai'];

    if (kunciJawaban && kunciJawaban.length > 0) {
      const penilaian = hitungPenilaianDariBacaan(
        hasilPerNomor,
        kunciJawaban,
        pengaturan,
      );
      statusPerNomor = penilaian.statusPerNomor;
      ringkasanNilai = penilaian.ringkasan;
    } else {
      statusPerNomor = hasilPerNomor.map((h) => {
        if (h.statusMentah === 'ganda') return 'ganda';
        if (h.statusMentah === 'ragu') return 'ragu';
        if (h.statusMentah === 'kosong') return 'kosong';
        return 'benar';
      });
    }

    const perluFotoUlang = peringatan.some((p) => p.perluFotoUlang);
    const sudutAsli = skalaSudut(sudutKerja, 1 / skalaKeKerja);

    return {
      berhasil: true,
      perluFotoUlang,
      peringatan,
      metodeDeteksi,
      sudutTerdeteksi: sudutAsli,
      metrikKualitas: {
        kecerahanRataRata: kualitasCahaya.kecerahanRataRata,
        kontrasStdDev: kualitasCahaya.kontrasStdDev,
        rasioRagu: Number(rasioRagu.toFixed(3)),
        kemiringanDerajat: kemiringanEfektif,
        skorPergeseran: cekGeser.skorPergeseran,
      },
      hasilPerNomor,
      identitas,
      jawabanTerbaca,
      statusPerNomor,
      ringkasanNilai,
      gambarLurus:
        opsi.sertakanGambarLurus !== false
          ? ekstrakRgbaDariMat(lurusRgba)
          : undefined,
      waktuProsesMs: Math.round(performance.now() - mulai),
    };
  } finally {
    pool.bersihkan();
  }
}
