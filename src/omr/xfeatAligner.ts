import type { CV } from '@techstark/opencv-js';
import type { TemplateLJK, Titik } from '../types/ljk.ts';
import { jarakTitik, luasSegiEmpat } from './geometry.ts';
import type { EmpatSudut, GambarMentahRgba } from './types.ts';

/**
 * Antarmuka minimal ONNX Runtime yang dipakai mesin XFeat agar bekerja identik
 * di Web Worker (via `/vendor/ort.wasm.min.js`) maupun Node.js (via `onnxruntime-web/wasm`).
 */
export interface TensorOrtMinimal {
  readonly dims: readonly number[];
  readonly data: Float32Array | ArrayLike<number>;
  dispose?: () => void;
}

export interface SesiOrtMinimal {
  readonly inputNames: readonly string[];
  readonly outputNames: readonly string[];
  run(
    feeds: Record<string, TensorOrtMinimal>,
  ): Promise<Record<string, TensorOrtMinimal>>;
}

export type KonstruktorTensorOrt = new (
  type: 'float32',
  data: Float32Array,
  dims: readonly number[],
) => TensorOrtMinimal;

export interface MesinAiXFeat {
  sesi: SesiOrtMinimal;
  Tensor: KonstruktorTensorOrt;
}

export interface FiturXFeat {
  /** Panjang = jumlah * 2, urutan [x0, y0, x1, y1, ...] dalam koordinat asli gambar. */
  titik: Float32Array;
  /** Panjang = jumlah * 64, vektor L2-normalized 64 dimensi keluaran jaringan saraf XFeat. */
  deskriptor: Float32Array;
  jumlah: number;
}

export interface HasilSelarasAiXFeat {
  berhasil: boolean;
  /** Matriks homografi 3x3 (row-major 9 elemen) yang memetakan foto mentah -> koordinat standar template. */
  homografi?: Float64Array;
  /** 4 sudut LJK yang terdeteksi di dalam foto mentah kamera (urutan: kiriAtas, kananAtas, kananBawah, kiriBawah). */
  sudutDiFoto?: EmpatSudut;
  /** Jumlah pasangan titik AI yang lolos RANSAC. */
  jumlahInlier: number;
  /** Total pasangan kandidat MNN sebelum RANSAC. */
  jumlahKandidat: number;
  /** Estimasi kemiringan (derajat) bidang kertas di foto. */
  kemiringanDerajat: number;
  /** Waktu proses AI + pencocokan (ms). */
  waktuMs: number;
}

/**
 * Model `xfeat.onnx` dari DavideCatto/XFeat-ONNX (V1.0.0) diekspor dengan konstanta
 * `normgrid([799, 575])` dan rasio skala Y `600/576` dari ukuran jejak tepat `800 x 600`.
 * Memberi masukan tepat `[1, 3, 600, 800]` (dengan letterbox mempertahankan rasio aspek)
 * menjamin 100% keselarasan spasial antara posisi keypoint dan deskriptor 64-dimensinya.
 */
const XFEAT_LEBAR_INPUT = 800;
const XFEAT_TINGGI_INPUT = 600;
const DIMENSI_DESKRIPTOR = 64;
const MAKS_KEYPOINT_COCOK = 1100;
const MIN_MATCH_MNN = 14;
const MIN_INLIER_RANSAC = 12;

interface EntriCacheTemplate {
  sidikJari: string;
  fitur: FiturXFeat;
}

const cacheFiturTemplate: EntriCacheTemplate[] = [];
const MAKS_CACHE_TEMPLATE = 4;

export function bersihkanCacheTemplateXFeat(): void {
  cacheFiturTemplate.length = 0;
}

/**
 * Mengubah gambar RGBA ke tensor NCHW float32 tepat `[1, 3, 600, 800]` bernilai 0..1
 * memakai letterbox (mempertahankan rasio aspek asli 1:1 tanpa melar/gepeng) serta
 * dukungan rotasi 90°/180°/270° searah jarum jam tanpa alokasi gambar sementara.
 */
function buatTensorLetterboxXFeat(
  gambar: GambarMentahRgba,
  rotasiDerajat: 0 | 90 | 180 | 270 = 0,
): {
  data: Float32Array;
  skala: number;
  padX: number;
  padY: number;
  kontenW: number;
  kontenH: number;
} {
  const tukarSisi = rotasiDerajat === 90 || rotasiDerajat === 270;
  const lebarEfektif = tukarSisi ? gambar.tinggi : gambar.lebar;
  const tinggiEfektif = tukarSisi ? gambar.lebar : gambar.tinggi;

  const skala = Math.min(
    XFEAT_LEBAR_INPUT / Math.max(1, lebarEfektif),
    XFEAT_TINGGI_INPUT / Math.max(1, tinggiEfektif),
  );
  const kontenW = Math.max(1, Math.round(lebarEfektif * skala));
  const kontenH = Math.max(1, Math.round(tinggiEfektif * skala));
  const padX = Math.floor((XFEAT_LEBAR_INPUT - kontenW) / 2);
  const padY = Math.floor((XFEAT_TINGGI_INPUT - kontenH) / 2);

  const luasNet = XFEAT_LEBAR_INPUT * XFEAT_TINGGI_INPUT;
  const tensorData = new Float32Array(3 * luasNet);
  // Isi margin letterbox dengan abu-abu netral (0.5) agar tidak memicu tepi kontras palsu
  tensorData.fill(0.5);

  const src = gambar.data;
  const srcW = gambar.lebar;
  const srcH = gambar.tinggi;
  const invSkalaX = lebarEfektif / kontenW;
  const invSkalaY = tinggiEfektif / kontenH;
  const inv255 = 1 / 255;

  const offG = luasNet;
  const offB = luasNet * 2;

  for (let y = 0; y < kontenH; y++) {
    const efY = Math.min(tinggiEfektif - 1, Math.max(0, (y + 0.5) * invSkalaY - 0.5));
    const barisOut = (y + padY) * XFEAT_LEBAR_INPUT + padX;

    for (let x = 0; x < kontenW; x++) {
      const efX = Math.min(lebarEfektif - 1, Math.max(0, (x + 0.5) * invSkalaX - 0.5));

      let sx: number;
      let sy: number;
      if (rotasiDerajat === 0) {
        sx = efX;
        sy = efY;
      } else if (rotasiDerajat === 90) {
        sx = efY;
        sy = srcH - 1 - efX;
      } else if (rotasiDerajat === 180) {
        sx = srcW - 1 - efX;
        sy = srcH - 1 - efY;
      } else {
        sx = srcW - 1 - efY;
        sy = efX;
      }

      const x0 = Math.max(0, Math.min(srcW - 1, Math.floor(sx)));
      const y0 = Math.max(0, Math.min(srcH - 1, Math.floor(sy)));
      const x1 = Math.min(srcW - 1, x0 + 1);
      const y1 = Math.min(srcH - 1, y0 + 1);
      const fx = sx - x0;
      const fy = sy - y0;
      const w00 = (1 - fx) * (1 - fy);
      const w10 = fx * (1 - fy);
      const w01 = (1 - fx) * fy;
      const w11 = fx * fy;

      const i00 = (y0 * srcW + x0) * 4;
      const i10 = (y0 * srcW + x1) * 4;
      const i01 = (y1 * srcW + x0) * 4;
      const i11 = (y1 * srcW + x1) * 4;

      const idx = barisOut + x;
      tensorData[idx] =
        (src[i00] * w00 + src[i10] * w10 + src[i01] * w01 + src[i11] * w11) *
        inv255;
      tensorData[offG + idx] =
        (src[i00 + 1] * w00 +
          src[i10 + 1] * w10 +
          src[i01 + 1] * w01 +
          src[i11 + 1] * w11) *
        inv255;
      tensorData[offB + idx] =
        (src[i00 + 2] * w00 +
          src[i10 + 2] * w10 +
          src[i01 + 2] * w01 +
          src[i11 + 2] * w11) *
        inv255;
    }
  }

  return { data: tensorData, skala, padX, padY, kontenW, kontenH };
}

function petakanTitikRotasiKeAsli(
  efX: number,
  efY: number,
  srcW: number,
  srcH: number,
  rotasiDerajat: 0 | 90 | 180 | 270,
): [number, number] {
  if (rotasiDerajat === 0) return [efX, efY];
  if (rotasiDerajat === 90) return [efY, srcH - 1 - efX];
  if (rotasiDerajat === 180) return [srcW - 1 - efX, srcH - 1 - efY];
  return [srcW - 1 - efY, efX];
}

/**
 * Menjalankan inferensi jaringan saraf XFeat pada satu gambar dan mengembalikan
 * keypoint + deskriptor L2-normalized dalam sistem koordinat target.
 */
export async function ekstrakFiturXFeat(
  ai: MesinAiXFeat,
  gambar: GambarMentahRgba,
  opsi: {
    maksKeypoint?: number;
    lebarTujuan?: number;
    tinggiTujuan?: number;
    rotasiDerajat?: 0 | 90 | 180 | 270;
  } = {},
): Promise<FiturXFeat> {
  const rotasi = opsi.rotasiDerajat ?? 0;
  const maksKp = opsi.maksKeypoint ?? MAKS_KEYPOINT_COCOK;
  const { data, padX, padY, kontenW, kontenH } = buatTensorLetterboxXFeat(
    gambar,
    rotasi,
  );

  const tukarSisi = rotasi === 90 || rotasi === 270;
  const lebarEfektif = tukarSisi ? gambar.tinggi : gambar.lebar;
  const tinggiEfektif = tukarSisi ? gambar.lebar : gambar.tinggi;

  const inputName = ai.sesi.inputNames[0] ?? 'images';
  const tensorMasuk = new ai.Tensor('float32', data, [
    1,
    3,
    XFEAT_TINGGI_INPUT,
    XFEAT_LEBAR_INPUT,
  ]);

  let hasil: Record<string, TensorOrtMinimal> | null = null;
  try {
    hasil = await ai.sesi.run({ [inputName]: tensorMasuk });
    const kpTensor = hasil.keypoints ?? hasil[ai.sesi.outputNames[0]];
    const descTensor = hasil.descriptors ?? hasil[ai.sesi.outputNames[1]];

    const jumlahTotal = kpTensor?.dims?.[0] ?? 0;
    const kpMentah = kpTensor.data;
    const descMentah = descTensor.data;

    // Abaikan keypoint yang jatuh di area margin abu-abu letterbox dan sebar merata
    // di kisi 4x4 agar jangkar tidak menumpuk di satu sisi (mis. hanya di kop atas).
    const minX = padX + 3;
    const maxX = padX + kontenW - 3;
    const minY = padY + 3;
    const maxY = padY + kontenH - 3;

    const GRID_X = 4;
    const GRID_Y = 4;
    const kuotaSel = Math.ceil((maksKp * 1.15) / (GRID_X * GRID_Y));
    const hitungSel = new Int32Array(GRID_X * GRID_Y);
    const indeksSah: number[] = [];
    const cadangan: number[] = [];

    for (let i = 0; i < jumlahTotal; i++) {
      const kx = Number(kpMentah[i * 2]);
      const ky = Number(kpMentah[i * 2 + 1]);
      if (kx < minX || kx > maxX || ky < minY || ky > maxY) continue;

      const gx = Math.min(
        GRID_X - 1,
        Math.max(0, Math.floor(((kx - padX) / kontenW) * GRID_X)),
      );
      const gy = Math.min(
        GRID_Y - 1,
        Math.max(0, Math.floor(((ky - padY) / kontenH) * GRID_Y)),
      );
      const selIdx = gy * GRID_X + gx;

      if (hitungSel[selIdx] < kuotaSel) {
        hitungSel[selIdx]++;
        indeksSah.push(i);
        if (indeksSah.length >= maksKp) break;
      } else if (cadangan.length < maksKp) {
        cadangan.push(i);
      }
    }

    for (let c = 0; c < cadangan.length && indeksSah.length < maksKp; c++) {
      indeksSah.push(cadangan[c]);
    }

    const jumlah = indeksSah.length;
    const titik = new Float32Array(jumlah * 2);
    const deskriptor = new Float32Array(jumlah * DIMENSI_DESKRIPTOR);

    const tujuanW = opsi.lebarTujuan ?? gambar.lebar;
    const tujuanH = opsi.tinggiTujuan ?? gambar.tinggi;
    const skalaKeEfX = lebarEfektif / kontenW;
    const skalaKeEfY = tinggiEfektif / kontenH;
    const skalaKeTujuanX = tujuanW / gambar.lebar;
    const skalaKeTujuanY = tujuanH / gambar.tinggi;

    for (let k = 0; k < jumlah; k++) {
      const srcIdx = indeksSah[k];
      const efX = (Number(kpMentah[srcIdx * 2]) - padX) * skalaKeEfX;
      const efY = (Number(kpMentah[srcIdx * 2 + 1]) - padY) * skalaKeEfY;
      const [asliX, asliY] = petakanTitikRotasiKeAsli(
        efX,
        efY,
        gambar.lebar,
        gambar.tinggi,
        rotasi,
      );
      titik[k * 2] = asliX * skalaKeTujuanX;
      titik[k * 2 + 1] = asliY * skalaKeTujuanY;

      const offSrc = srcIdx * DIMENSI_DESKRIPTOR;
      const offDst = k * DIMENSI_DESKRIPTOR;
      for (let d = 0; d < DIMENSI_DESKRIPTOR; d++) {
        deskriptor[offDst + d] = Number(descMentah[offSrc + d]);
      }
    }

    return { titik, deskriptor, jumlah };
  } finally {
    tensorMasuk.dispose?.();
    if (hasil) {
      for (const t of Object.values(hasil)) {
        t?.dispose?.();
      }
    }
  }
}

interface KotakArea {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

function kumpulkanAreaBulatanTemplate(template: TemplateLJK): KotakArea[] {
  const kotak: KotakArea[] = [];

  for (const blok of template.blokJawaban) {
    const pad = Math.max(8, blok.radiusBulatan * 1.35);
    kotak.push({
      x0: Math.min(blok.titikBulatanPertama.x, blok.titikBulatanTerakhir.x) - pad,
      y0: Math.min(blok.titikBulatanPertama.y, blok.titikBulatanTerakhir.y) - pad,
      x1: Math.max(blok.titikBulatanPertama.x, blok.titikBulatanTerakhir.x) + pad,
      y1: Math.max(blok.titikBulatanPertama.y, blok.titikBulatanTerakhir.y) + pad,
    });
  }

  if (template.blokNama) {
    const pad = Math.max(8, template.blokNama.radiusBulatan * 1.35);
    kotak.push({
      x0:
        Math.min(
          template.blokNama.titikHurufAPertama.x,
          template.blokNama.titikHurufZTerakhir.x,
        ) - pad,
      y0:
        Math.min(
          template.blokNama.titikHurufAPertama.y,
          template.blokNama.titikHurufZTerakhir.y,
        ) - pad,
      x1:
        Math.max(
          template.blokNama.titikHurufAPertama.x,
          template.blokNama.titikHurufZTerakhir.x,
        ) + pad,
      y1:
        Math.max(
          template.blokNama.titikHurufAPertama.y,
          template.blokNama.titikHurufZTerakhir.y,
        ) + pad,
    });
  }

  if (template.blokIdentitas) {
    for (const id of template.blokIdentitas) {
      const pad = Math.max(8, id.radiusBulatan * 1.35);
      kotak.push({
        x0: Math.min(id.titikDigitPertama.x, id.titikDigitTerakhir.x) - pad,
        y0: Math.min(id.titikDigitPertama.y, id.titikDigitTerakhir.y) - pad,
        x1: Math.max(id.titikDigitPertama.x, id.titikDigitTerakhir.x) + pad,
        y1: Math.max(id.titikDigitPertama.y, id.titikDigitTerakhir.y) + pad,
      });
    }
  }

  return kotak;
}

function beradaDalamSalahSatuKotak(
  x: number,
  y: number,
  kotak: KotakArea[],
): boolean {
  for (let i = 0; i < kotak.length; i++) {
    const k = kotak[i];
    if (x >= k.x0 && x <= k.x1 && y >= k.y0 && y <= k.y1) {
      return true;
    }
  }
  return false;
}

function buatSidikJariTemplate(
  gambarAcuan: GambarMentahRgba,
  template: TemplateLJK,
): string {
  const data = gambarAcuan.data;
  const langkah = Math.max(4, Math.floor(data.length / 96));
  let hash = 2166136261;
  for (let i = 0; i < data.length; i += langkah) {
    hash ^= data[i];
    hash = Math.imul(hash, 16777619);
  }
  return `${template.id}|${template.ukuranStandar.lebar}x${template.ukuranStandar.tinggi}|${gambarAcuan.lebar}x${gambarAcuan.tinggi}|${hash >>> 0}`;
}

/**
 * Mengekstrak & menyaring fitur XFeat dari gambar contoh template (dengan cache LRU).
 * Memprioritaskan titik di luar area bulatan yang bisa dihitamkan siswa (kop, nomor,
 * garis tabel, sudut kertas), namun tetap menyertakan sebagian titik area bulatan jika
 * template terlalu minimalis agar pencocokan tetap tangguh.
 */
async function ambilFiturTemplateTerCache(
  ai: MesinAiXFeat,
  gambarAcuan: GambarMentahRgba,
  template: TemplateLJK,
): Promise<FiturXFeat> {
  const sidikJari = buatSidikJariTemplate(gambarAcuan, template);
  const idxAda = cacheFiturTemplate.findIndex((e) => e.sidikJari === sidikJari);
  if (idxAda >= 0) {
    const entri = cacheFiturTemplate[idxAda];
    // Pindahkan ke paling baru (LRU)
    cacheFiturTemplate.splice(idxAda, 1);
    cacheFiturTemplate.push(entri);
    return entri.fitur;
  }

  // Jika template berbentuk tegak (tinggi > lebar), putar 90° saat masuk jaringan 800x600
  // agar resolusi efektif naik hampir 2x lipat (800x566 dibanding 424x600) — koordinat
  // tetap dipetakan kembali ke sistem koordinat tegak asli template.
  const rotasiTemplate: 0 | 90 =
    template.ukuranStandar.tinggi > template.ukuranStandar.lebar * 1.05 ? 90 : 0;

  const mentah = await ekstrakFiturXFeat(ai, gambarAcuan, {
    maksKeypoint: 2200,
    lebarTujuan: template.ukuranStandar.lebar,
    tinggiTujuan: template.ukuranStandar.tinggi,
    rotasiDerajat: rotasiTemplate,
  });

  const areaBulatan = kumpulkanAreaBulatanTemplate(template);
  const indeksLuar: number[] = [];
  const indeksDalam: number[] = [];

  for (let i = 0; i < mentah.jumlah; i++) {
    const x = mentah.titik[i * 2];
    const y = mentah.titik[i * 2 + 1];
    if (beradaDalamSalahSatuKotak(x, y, areaBulatan)) {
      indeksDalam.push(i);
    } else {
      indeksLuar.push(i);
    }
  }

  // Gabungkan titik permanen (kop/tepi/nomor) dengan titik terdistribusi dari area dalam
  // (bila perlu) agar jangkar merata dari atas sampai bawah kertas, bukan hanya di kop atas.
  const terpilih: number[] = [];
  const kuotaLuar = Math.min(indeksLuar.length, Math.round(MAKS_KEYPOINT_COCOK * 0.72));
  for (let i = 0; i < kuotaLuar; i++) {
    terpilih.push(indeksLuar[i]);
  }
  for (
    let i = 0;
    i < indeksDalam.length && terpilih.length < MAKS_KEYPOINT_COCOK;
    i++
  ) {
    terpilih.push(indeksDalam[i]);
  }
  for (
    let i = kuotaLuar;
    i < indeksLuar.length && terpilih.length < MAKS_KEYPOINT_COCOK;
    i++
  ) {
    terpilih.push(indeksLuar[i]);
  }

  const jumlah = terpilih.length;
  const titik = new Float32Array(jumlah * 2);
  const deskriptor = new Float32Array(jumlah * DIMENSI_DESKRIPTOR);
  for (let k = 0; k < jumlah; k++) {
    const srcIdx = terpilih[k];
    titik[k * 2] = mentah.titik[srcIdx * 2];
    titik[k * 2 + 1] = mentah.titik[srcIdx * 2 + 1];
    deskriptor.set(
      mentah.deskriptor.subarray(
        srcIdx * DIMENSI_DESKRIPTOR,
        (srcIdx + 1) * DIMENSI_DESKRIPTOR,
      ),
      k * DIMENSI_DESKRIPTOR,
    );
  }

  const fitur: FiturXFeat = { titik, deskriptor, jumlah };
  cacheFiturTemplate.push({ sidikJari, fitur });
  if (cacheFiturTemplate.length > MAKS_CACHE_TEMPLATE) {
    cacheFiturTemplate.shift();
  }
  return fitur;
}

/**
 * Mutual Nearest Neighbor (MNN) cepat pada deskriptor neural L2-normalized 64-D.
 * Mengembalikan pasangan koordinat [srcPhotoX, srcPhotoY] -> [dstTemplateX, dstTemplateY].
 */
export function cocokkanFiturXFeatMnn(
  fiturFoto: FiturXFeat,
  fiturTemplate: FiturXFeat,
  minCosSim = 0.62,
): { srcFoto: number[]; dstTemplate: number[]; jumlah: number } {
  const nFoto = fiturFoto.jumlah;
  const nTpl = fiturTemplate.jumlah;
  if (nFoto < MIN_MATCH_MNN || nTpl < MIN_MATCH_MNN) {
    return { srcFoto: [], dstTemplate: [], jumlah: 0 };
  }

  const dFoto = fiturFoto.deskriptor;
  const dTpl = fiturTemplate.deskriptor;

  const bestTplUntukFoto = new Int32Array(nFoto).fill(-1);
  const bestSimFoto = new Float32Array(nFoto).fill(-2);
  const secondSimFoto = new Float32Array(nFoto).fill(-2);

  const bestFotoUntukTpl = new Int32Array(nTpl).fill(-1);
  const bestSimTpl = new Float32Array(nTpl).fill(-2);

  for (let i = 0; i < nFoto; i++) {
    const offA = i * DIMENSI_DESKRIPTOR;
    let b1 = -2;
    let b2 = -2;
    let idxBest = -1;

    for (let j = 0; j < nTpl; j++) {
      const offB = j * DIMENSI_DESKRIPTOR;
      let dot = 0;
      for (let d = 0; d < DIMENSI_DESKRIPTOR; d += 8) {
        dot +=
          dFoto[offA + d] * dTpl[offB + d] +
          dFoto[offA + d + 1] * dTpl[offB + d + 1] +
          dFoto[offA + d + 2] * dTpl[offB + d + 2] +
          dFoto[offA + d + 3] * dTpl[offB + d + 3] +
          dFoto[offA + d + 4] * dTpl[offB + d + 4] +
          dFoto[offA + d + 5] * dTpl[offB + d + 5] +
          dFoto[offA + d + 6] * dTpl[offB + d + 6] +
          dFoto[offA + d + 7] * dTpl[offB + d + 7];
      }

      if (dot > b1) {
        b2 = b1;
        b1 = dot;
        idxBest = j;
      } else if (dot > b2) {
        b2 = dot;
      }

      if (dot > bestSimTpl[j]) {
        bestSimTpl[j] = dot;
        bestFotoUntukTpl[j] = i;
      }
    }

    bestTplUntukFoto[i] = idxBest;
    bestSimFoto[i] = b1;
    secondSimFoto[i] = b2;
  }

  const srcFoto: number[] = [];
  const dstTemplate: number[] = [];

  for (let i = 0; i < nFoto; i++) {
    const j = bestTplUntukFoto[i];
    if (j < 0 || bestFotoUntukTpl[j] !== i) continue;
    const sim = bestSimFoto[i];
    if (sim < minCosSim) continue;
    // Tolak kecocokan ambigu pada pola bulatan identik kecuali cukup meyakinkan
    if (sim < 0.78 && sim - secondSimFoto[i] < 0.015) continue;

    srcFoto.push(fiturFoto.titik[i * 2], fiturFoto.titik[i * 2 + 1]);
    dstTemplate.push(fiturTemplate.titik[j * 2], fiturTemplate.titik[j * 2 + 1]);
  }

  return { srcFoto, dstTemplate, jumlah: srcFoto.length / 2 };
}

function kaliMatriks3x3(a: Float64Array, b: Float64Array): Float64Array {
  const out = new Float64Array(9);
  for (let r = 0; r < 3; r++) {
    for (let c = 0; c < 3; c++) {
      out[r * 3 + c] =
        a[r * 3] * b[c] +
        a[r * 3 + 1] * b[3 + c] +
        a[r * 3 + 2] * b[6 + c];
    }
  }
  const norm = out[8];
  if (Number.isFinite(norm) && Math.abs(norm) > 1e-12) {
    for (let i = 0; i < 9; i++) out[i] /= norm;
  }
  return out;
}

function balikMatriks3x3(m: Float64Array): Float64Array | null {
  const [a, b, c, d, e, f, g, h, i] = m;
  const A = e * i - f * h;
  const B = -(d * i - f * g);
  const C = d * h - e * g;
  const D = -(b * i - c * h);
  const E = a * i - c * g;
  const F = -(a * h - b * g);
  const G = b * f - c * e;
  const H = -(a * f - c * d);
  const I = a * e - b * d;

  const det = a * A + b * B + c * C;
  if (!Number.isFinite(det) || Math.abs(det) < 1e-12) return null;

  const invDet = 1 / det;
  return new Float64Array([
    A * invDet,
    D * invDet,
    G * invDet,
    B * invDet,
    E * invDet,
    H * invDet,
    C * invDet,
    F * invDet,
    I * invDet,
  ]);
}

function proyeksikanTitik(h: Float64Array, x: number, y: number): Titik | null {
  const w = h[6] * x + h[7] * y + h[8];
  if (!Number.isFinite(w) || Math.abs(w) < 1e-6) return null;
  const px = (h[0] * x + h[1] * y + h[2]) / w;
  const py = (h[3] * x + h[4] * y + h[5]) / w;
  if (!Number.isFinite(px) || !Number.isFinite(py)) return null;
  return { x: px, y: py };
}

/**
 * Memeriksa apakah segi empat cembung dengan orientasi searah jarum jam (positif di koordinat layar)
 * tanpa bergantung pada orientasi tegak/mendatar sehingga tahan rotasi 90°/180°.
 */
function apakahSegiEmpatCembungPositif(pts: [Titik, Titik, Titik, Titik]): boolean {
  for (let i = 0; i < 4; i++) {
    const p0 = pts[i];
    const p1 = pts[(i + 1) % 4];
    const p2 = pts[(i + 2) % 4];
    const cross =
      (p1.x - p0.x) * (p2.y - p1.y) - (p1.y - p0.y) * (p2.x - p1.x);
    if (!Number.isFinite(cross) || cross <= 0) {
      return false;
    }
  }
  return true;
}

function validasiHomografiFotoKeTemplate(
  hFotoKeTpl: Float64Array,
  lebarFoto: number,
  tinggiFoto: number,
  lebarTpl: number,
  tinggiTpl: number,
): {
  sah: boolean;
  sudutDiFoto?: EmpatSudut;
  kemiringanDerajat: number;
  rasioArea: number;
} {
  const hTplKeFoto = balikMatriks3x3(hFotoKeTpl);
  if (!hTplKeFoto) return { sah: false, kemiringanDerajat: 0, rasioArea: 0 };

  const ka = proyeksikanTitik(hTplKeFoto, 0, 0);
  const kna = proyeksikanTitik(hTplKeFoto, lebarTpl, 0);
  const knb = proyeksikanTitik(hTplKeFoto, lebarTpl, tinggiTpl);
  const kb = proyeksikanTitik(hTplKeFoto, 0, tinggiTpl);
  if (!ka || !kna || !knb || !kb) {
    return { sah: false, kemiringanDerajat: 0, rasioArea: 0 };
  }

  const pts: [Titik, Titik, Titik, Titik] = [ka, kna, knb, kb];
  if (!apakahSegiEmpatCembungPositif(pts)) {
    return { sah: false, kemiringanDerajat: 0, rasioArea: 0 };
  }

  const sudutDiFoto: EmpatSudut = {
    kiriAtas: ka,
    kananAtas: kna,
    kananBawah: knb,
    kiriBawah: kb,
  };

  const areaFoto = Math.max(1, lebarFoto * tinggiFoto);
  const rasioArea = luasSegiEmpat(sudutDiFoto) / areaFoto;
  // Izinkan LJK mengisi mulai 8% hingga 140% bingkai kamera (foto agak jauh maupun sangat dekat)
  if (rasioArea < 0.08 || rasioArea > 1.4) {
    return { sah: false, kemiringanDerajat: 0, rasioArea };
  }

  const lebarAtas = jarakTitik(ka, kna);
  const lebarBawah = jarakTitik(kb, knb);
  const tinggiKiri = jarakTitik(ka, kb);
  const tinggiKanan = jarakTitik(kna, knb);
  const sisiMin = Math.min(lebarAtas, lebarBawah, tinggiKiri, tinggiKanan);
  if (sisiMin < Math.min(lebarFoto, tinggiFoto) * 0.14) {
    return { sah: false, kemiringanDerajat: 0, rasioArea };
  }

  const rasioLebar =
    Math.max(lebarAtas, lebarBawah) / Math.max(1, Math.min(lebarAtas, lebarBawah));
  const rasioTinggi =
    Math.max(tinggiKiri, tinggiKanan) / Math.max(1, Math.min(tinggiKiri, tinggiKanan));
  if (Math.max(rasioLebar, rasioTinggi) > 2.2) {
    return { sah: false, kemiringanDerajat: 0, rasioArea };
  }

  // Periksa rasio aspek kertas yang ditemukan di foto agar tidak melar/gepeng ekstrem terhadap template
  const rasioAspekTpl = lebarTpl / Math.max(1, tinggiTpl);
  const rasioAspekDet =
    ((lebarAtas + lebarBawah) * 0.5) /
    Math.max(1, (tinggiKiri + tinggiKanan) * 0.5);
  const simpanganAspek =
    Math.max(rasioAspekDet, rasioAspekTpl) /
    Math.max(0.01, Math.min(rasioAspekDet, rasioAspekTpl));
  if (simpanganAspek > 1.55) {
    return { sah: false, kemiringanDerajat: 0, rasioArea };
  }

  // Minimal 3 sudut harus berada dalam area foto (toleransi tepi 12% untuk tepi tipis terpotong)
  const marginX = lebarFoto * 0.12;
  const marginY = tinggiFoto * 0.12;
  let sudutDalamFrame = 0;
  for (const p of pts) {
    if (
      p.x >= -marginX &&
      p.x <= lebarFoto + marginX &&
      p.y >= -marginY &&
      p.y <= tinggiFoto + marginY
    ) {
      sudutDalamFrame++;
    }
  }
  if (sudutDalamFrame < 3) {
    return { sah: false, kemiringanDerajat: 0, rasioArea };
  }

  // Hitung sudut kemiringan terhadap sumbu terdekat (0°, 90°, 180°, 270°)
  const sudutAtas = (Math.atan2(kna.y - ka.y, kna.x - ka.x) * 180) / Math.PI;
  const sisa90 = Math.abs(((sudutAtas + 405) % 90) - 45);
  const kemiringanDerajat = Number(Math.abs(45 - sisa90).toFixed(1));

  return { sah: true, sudutDiFoto, kemiringanDerajat, rasioArea };
}

function hitungHomografiRansac(
  cv: CV,
  srcFoto: number[],
  dstTemplate: number[],
  lebarFoto: number,
  tinggiFoto: number,
  lebarTpl: number,
  tinggiTpl: number,
  ambangRansac = 5.5,
): {
  berhasil: boolean;
  homografi?: Float64Array;
  sudutDiFoto?: EmpatSudut;
  jumlahInlier: number;
  kemiringanDerajat: number;
  rasioArea: number;
} {
  const jumlah = srcFoto.length / 2;
  if (jumlah < MIN_MATCH_MNN) {
    return { berhasil: false, jumlahInlier: 0, kemiringanDerajat: 0, rasioArea: 0 };
  }

  const srcMat = cv.matFromArray(jumlah, 1, cv.CV_32FC2, srcFoto);
  const dstMat = cv.matFromArray(jumlah, 1, cv.CV_32FC2, dstTemplate);
  const inlierMask = new cv.Mat();
  const H = cv.findHomography(srcMat, dstMat, cv.RANSAC, ambangRansac, inlierMask);

  try {
    if (H.empty() || H.rows !== 3 || H.cols !== 3) {
      return { berhasil: false, jumlahInlier: 0, kemiringanDerajat: 0, rasioArea: 0 };
    }

    const inlierSrc: number[] = [];
    const inlierDst: number[] = [];
    for (let i = 0; i < inlierMask.rows; i++) {
      if (inlierMask.ucharAt(i, 0)) {
        inlierSrc.push(srcFoto[i * 2], srcFoto[i * 2 + 1]);
        inlierDst.push(dstTemplate[i * 2], dstTemplate[i * 2 + 1]);
      }
    }
    const jumlahInlier = inlierSrc.length / 2;

    const rasioInlier = jumlahInlier / Math.max(1, jumlah);
    if (
      jumlahInlier < MIN_INLIER_RANSAC ||
      (jumlahInlier < 22 && rasioInlier < 0.11)
    ) {
      return { berhasil: false, jumlahInlier, kemiringanDerajat: 0, rasioArea: 0 };
    }

    // Haluskan homografi dengan least-squares atas seluruh titik inlier agar bebas jitter 4-titik RANSAC
    let hData = new Float64Array(H.data64F);
    if (jumlahInlier >= 8) {
      const sIn = cv.matFromArray(jumlahInlier, 1, cv.CV_32FC2, inlierSrc);
      const dIn = cv.matFromArray(jumlahInlier, 1, cv.CV_32FC2, inlierDst);
      const hRefined = cv.findHomography(sIn, dIn, 0);
      try {
        if (!hRefined.empty() && hRefined.rows === 3 && hRefined.cols === 3) {
          hData = new Float64Array(hRefined.data64F);
        }
      } finally {
        sIn.delete();
        dIn.delete();
        hRefined.delete();
      }
    }

    const val = validasiHomografiFotoKeTemplate(
      hData,
      lebarFoto,
      tinggiFoto,
      lebarTpl,
      tinggiTpl,
    );
    if (!val.sah || !val.sudutDiFoto) {
      return { berhasil: false, jumlahInlier, kemiringanDerajat: 0, rasioArea: val.rasioArea };
    }

    return {
      berhasil: true,
      homografi: hData,
      sudutDiFoto: val.sudutDiFoto,
      jumlahInlier,
      kemiringanDerajat: val.kemiringanDerajat,
      rasioArea: val.rasioArea,
    };
  } finally {
    srcMat.delete();
    dstMat.delete();
    inlierMask.delete();
    H.delete();
  }
}

function warpFotoSementara(
  cv: CV,
  gambarFoto: GambarMentahRgba,
  homografi: Float64Array,
  lebarTpl: number,
  tinggiTpl: number,
): GambarMentahRgba {
  const srcMat = cv.matFromImageData({
    width: gambarFoto.lebar,
    height: gambarFoto.tinggi,
    data: new Uint8ClampedArray(gambarFoto.data),
  });
  const hMat = cv.matFromArray(3, 3, cv.CV_64FC1, Array.from(homografi));
  const dstMat = new cv.Mat();
  try {
    cv.warpPerspective(
      srcMat,
      dstMat,
      hMat,
      new cv.Size(lebarTpl, tinggiTpl),
      cv.INTER_LINEAR,
      cv.BORDER_REPLICATE,
    );
    return {
      lebar: dstMat.cols,
      tinggi: dstMat.rows,
      data: new Uint8ClampedArray(dstMat.data),
    };
  } finally {
    srcMat.delete();
    hMat.delete();
    dstMat.delete();
  }
}

/**
 * Mencocokkan foto kamera bebas langsung ke gambar contoh template menggunakan
 * model AI Deep Learning on-device (XFeat ONNX) + MNN + RANSAC Homography 2-tahap
 * (kasar -> halus) sehingga foto agak jauh, miring, atau terputar 90°/180° tetap
 * terkunci presisi ~1 piksel ke template.
 */
export async function selaraskanFotoKeTemplateDenganXFeat(
  ai: MesinAiXFeat,
  cv: CV,
  gambarFoto: GambarMentahRgba,
  gambarAcuan: GambarMentahRgba,
  template: TemplateLJK,
): Promise<HasilSelarasAiXFeat> {
  const mulai = performance.now();
  const lebarTpl = template.ukuranStandar.lebar;
  const tinggiTpl = template.ukuranStandar.tinggi;

  const fiturTemplate = await ambilFiturTemplateTerCache(
    ai,
    gambarAcuan,
    template,
  );
  if (fiturTemplate.jumlah < MIN_MATCH_MNN) {
    return {
      berhasil: false,
      jumlahInlier: 0,
      jumlahKandidat: 0,
      kemiringanDerajat: 0,
      waktuMs: Math.round(performance.now() - mulai),
    };
  }

  // Sesuaikan orientasi pemindaian foto terhadap orientasi internal template (yang selalu
  // dimasukkan ke jaringan 800x600 dalam posisi mendatar agar resolusi maksimal).
  const rotasiDasarTemplate: 0 | 90 = tinggiTpl > lebarTpl * 1.05 ? 90 : 0;
  const fotoMendatar = gambarFoto.lebar > gambarFoto.tinggi * 1.1;
  const tplMendatar = lebarTpl > tinggiTpl * 1.1;
  const rasioBerlawanan =
    (fotoMendatar && tinggiTpl > lebarTpl * 1.1) ||
    (gambarFoto.tinggi > gambarFoto.lebar * 1.1 && tplMendatar);

  const geserRot = (r: number): 0 | 90 | 180 | 270 =>
    ((((r + rotasiDasarTemplate) % 360) + 360) % 360) as 0 | 90 | 180 | 270;

  // Jika rasio berlawanan, langsung coba rotasi 90° & 270° juga sebelum 180°
  const urutanRotasi: Array<0 | 90 | 180 | 270> = rasioBerlawanan
    ? [geserRot(0), geserRot(270), geserRot(90), geserRot(180)]
    : [geserRot(0), geserRot(180)];

  let terbaik: HasilSelarasAiXFeat = {
    berhasil: false,
    jumlahInlier: 0,
    jumlahKandidat: 0,
    kemiringanDerajat: 0,
    waktuMs: 0,
  };

  for (const rotasi of urutanRotasi) {
    const fiturFoto = await ekstrakFiturXFeat(ai, gambarFoto, {
      maksKeypoint: MAKS_KEYPOINT_COCOK,
      rotasiDerajat: rotasi,
    });

    const cocok = cocokkanFiturXFeatMnn(fiturFoto, fiturTemplate);
    if (cocok.jumlah < MIN_MATCH_MNN) {
      if (cocok.jumlah > terbaik.jumlahKandidat) {
        terbaik.jumlahKandidat = cocok.jumlah;
      }
      continue;
    }

    const ransacKasar = hitungHomografiRansac(
      cv,
      cocok.srcFoto,
      cocok.dstTemplate,
      gambarFoto.lebar,
      gambarFoto.tinggi,
      lebarTpl,
      tinggiTpl,
      7.0,
    );

    if (ransacKasar.berhasil && ransacKasar.homografi && ransacKasar.sudutDiFoto) {
      let homografiFinal = ransacKasar.homografi;
      let sudutFinal = ransacKasar.sudutDiFoto;
      let inlierFinal = ransacKasar.jumlahInlier;
      let kandidatFinal = cocok.jumlah;
      let kemiringanFinal = ransacKasar.kemiringanDerajat;

      // Tahap 2 (Penghalusan AI): jika kertas di foto agak jauh/miring atau inlier < 70,
      // jalankan sekali lagi XFeat pada hasil warp kasar terhadap fitur template ter-cache
      // lalu gabungkan H_total = H_halus * H_kasar untuk warp 1x berpresisi sub-piksel!
      if (
        ransacKasar.rasioArea < 0.72 ||
        ransacKasar.kemiringanDerajat > 6 ||
        ransacKasar.jumlahInlier < 70
      ) {
        const fotoKasar = warpFotoSementara(
          cv,
          gambarFoto,
          ransacKasar.homografi,
          lebarTpl,
          tinggiTpl,
        );
        const fiturHalus = await ekstrakFiturXFeat(ai, fotoKasar, {
          maksKeypoint: MAKS_KEYPOINT_COCOK,
          rotasiDerajat: rotasiDasarTemplate,
        });
        const cocokHalus = cocokkanFiturXFeatMnn(fiturHalus, fiturTemplate, 0.65);
        if (cocokHalus.jumlah >= MIN_MATCH_MNN) {
          const ransacHalus = hitungHomografiRansac(
            cv,
            cocokHalus.srcFoto,
            cocokHalus.dstTemplate,
            lebarTpl,
            tinggiTpl,
            lebarTpl,
            tinggiTpl,
            4.0,
          );
          if (ransacHalus.berhasil && ransacHalus.homografi) {
            const hGabung = kaliMatriks3x3(
              ransacHalus.homografi,
              ransacKasar.homografi,
            );
            const valGabung = validasiHomografiFotoKeTemplate(
              hGabung,
              gambarFoto.lebar,
              gambarFoto.tinggi,
              lebarTpl,
              tinggiTpl,
            );
            if (valGabung.sah && valGabung.sudutDiFoto) {
              homografiFinal = hGabung;
              sudutFinal = valGabung.sudutDiFoto;
              inlierFinal = Math.max(inlierFinal, ransacHalus.jumlahInlier);
              kandidatFinal = Math.max(kandidatFinal, cocokHalus.jumlah);
              kemiringanFinal = valGabung.kemiringanDerajat;
            }
          }
        }
      }

      return {
        berhasil: true,
        homografi: homografiFinal,
        sudutDiFoto: sudutFinal,
        jumlahInlier: inlierFinal,
        jumlahKandidat: kandidatFinal,
        kemiringanDerajat: kemiringanFinal,
        waktuMs: Math.round(performance.now() - mulai),
      };
    }

    if (ransacKasar.jumlahInlier > terbaik.jumlahInlier) {
      terbaik.jumlahInlier = ransacKasar.jumlahInlier;
      terbaik.jumlahKandidat = cocok.jumlah;
    }
  }

  terbaik.waktuMs = Math.round(performance.now() - mulai);
  return terbaik;
}
