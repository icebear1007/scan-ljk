import type { PengaturanAplikasi, StatusJawaban } from '../types/ljk.ts';
import { hitungPenilaianDariBacaan } from './decision.ts';
import type { PosisiBulatanSoal } from './geometry.ts';
import type {
  HasilBacaLJK,
  HasilBacaNomor,
  PengukuranBulatan,
} from './types.ts';
import type { MesinAiXFeat, TensorOrtMinimal } from './xfeatAligner.ts';

export type MesinAiBulatan = MesinAiXFeat;

export interface ProbabilitasBulatanAi {
  pKosong: number;
  pTerisi: number;
  pRagu: number;
}

const UKURAN_PATCH = 32;
const LUAS_PATCH = UKURAN_PATCH * UKURAN_PATCH;

function hitungPersentil85(nilai: Float32Array): number {
  const hist = new Uint16Array(256);
  for (let i = 0; i < nilai.length; i++) {
    const v = Math.max(0, Math.min(255, Math.round(nilai[i])));
    hist[v]++;
  }
  const target = Math.floor(nilai.length * 0.85);
  let kum = 0;
  for (let v = 0; v < 256; v++) {
    kum += hist[v];
    if (kum >= target) return v;
  }
  return 235;
}

function sampelBilinear32(
  kanal: Uint8Array,
  lebar: number,
  tinggi: number,
  cx: number,
  cy: number,
  halfBox: number,
  out: Float32Array,
): void {
  const ukuranSumber = halfBox * 2;
  const langkah = ukuranSumber / UKURAN_PATCH;
  const xMulai = cx - halfBox;
  const yMulai = cy - halfBox;
  const maksX = lebar - 1;
  const maksY = tinggi - 1;

  for (let py = 0; py < UKURAN_PATCH; py++) {
    const sy = Math.max(0, Math.min(maksY, yMulai + (py + 0.5) * langkah));
    const y0 = Math.floor(sy);
    const y1 = Math.min(maksY, y0 + 1);
    const fy = sy - y0;
    const baris0 = y0 * lebar;
    const baris1 = y1 * lebar;
    const outBaris = py * UKURAN_PATCH;

    for (let px = 0; px < UKURAN_PATCH; px++) {
      const sx = Math.max(0, Math.min(maksX, xMulai + (px + 0.5) * langkah));
      const x0 = Math.floor(sx);
      const x1 = Math.min(maksX, x0 + 1);
      const fx = sx - x0;

      const v00 = kanal[baris0 + x0];
      const v10 = kanal[baris0 + x1];
      const v01 = kanal[baris1 + x0];
      const v11 = kanal[baris1 + x1];

      out[outBaris + px] =
        v00 * (1 - fx) * (1 - fy) +
        v10 * fx * (1 - fy) +
        v01 * (1 - fx) * fy +
        v11 * fx * fy;
    }
  }
}

/**
 * Mengekstrak batch tensor `[N, 3, 32, 32]` untuk seluruh pilihan dari seluruh soal
 * dalam 1 lembar LJK agar dapat diklasifikasikan oleh model Tiny-CNN offline dalam 1 panggilan.
 *
 * 3 kanal per patch (identik dengan skrip latih `scripts/train-bubble-cnn.py`):
 * - Channel 0: `ink_norm`  (kegelapan pada kanal tinta bebas warna cetakan formulir)
 * - Channel 1: `gray_norm` (kegelapan keabuan asli agar bingkai bulatan cetakan terlihat)
 * - Channel 2: `row_diff`  (selisih piksel-per-piksel terhadap dasar baris: 0.5 + 0.5 * (ch0 - dasar))
 */
export function bangunTensorBatchBulatan(
  channelTinta: Uint8Array,
  grayData: Uint8Array,
  lebar: number,
  tinggi: number,
  posisiSoal: PosisiBulatanSoal[],
): {
  data: Float32Array;
  totalPatch: number;
  petaIndeks: Array<{ indeksSoal: number; indeksPilihan: number }>;
} {
  let totalPatch = 0;
  for (const soal of posisiSoal) {
    totalPatch += soal.pilihan.length;
  }

  const data = new Float32Array(totalPatch * 3 * LUAS_PATCH);
  const petaIndeks: Array<{ indeksSoal: number; indeksPilihan: number }> = [];

  const bufTinta = new Float32Array(LUAS_PATCH);
  const bufGray = new Float32Array(LUAS_PATCH);
  let cursorBatch = 0;

  for (let sIdx = 0; sIdx < posisiSoal.length; sIdx++) {
    const soal = posisiSoal[sIdx];
    const nPil = soal.pilihan.length;
    if (nPil === 0) continue;

    const ch0Baris: Float32Array[] = [];
    const ch1Baris: Float32Array[] = [];

    for (let pIdx = 0; pIdx < nPil; pIdx++) {
      const pil = soal.pilihan[pIdx];
      const spasiMin = Math.min(
        soal.jarakX ?? pil.radius * 2.5,
        soal.jarakY ?? pil.radius * 2.5,
      );
      const halfBox = Math.min(
        spasiMin * 0.68,
        Math.max(pil.radius * 1.75, spasiMin * 0.58),
      );

      sampelBilinear32(
        channelTinta,
        lebar,
        tinggi,
        pil.pusat.x,
        pil.pusat.y,
        halfBox,
        bufTinta,
      );
      sampelBilinear32(
        grayData,
        lebar,
        tinggi,
        pil.pusat.x,
        pil.pusat.y,
        halfBox,
        bufGray,
      );

      const latarTinta = hitungPersentil85(bufTinta);
      const rentangTinta = Math.max(48, latarTinta * 0.65);
      const latarGray = hitungPersentil85(bufGray);
      const rentangGray = Math.max(48, latarGray * 0.65);

      const ch0 = new Float32Array(LUAS_PATCH);
      const ch1 = new Float32Array(LUAS_PATCH);
      for (let i = 0; i < LUAS_PATCH; i++) {
        const sT = latarTinta - bufTinta[i];
        ch0[i] = sT > 12 ? Math.min(1, sT / rentangTinta) : 0;
        const sG = latarGray - bufGray[i];
        ch1[i] = sG > 12 ? Math.min(1, sG / rentangGray) : 0;
      }

      ch0Baris.push(ch0);
      ch1Baris.push(ch1);
    }

    // Hitung dasar baris piksel-per-piksel (nilai terendah ke-2 di baris yang sama)
    const dasarBarisPx = new Float32Array(LUAS_PATCH);
    if (nPil === 1) {
      dasarBarisPx.set(ch0Baris[0]);
    } else {
      for (let i = 0; i < LUAS_PATCH; i++) {
        let min1 = 2;
        let min2 = 2;
        for (let k = 0; k < nPil; k++) {
          const v = ch0Baris[k][i];
          if (v <= min1) {
            min2 = min1;
            min1 = v;
          } else if (v < min2) {
            min2 = v;
          }
        }
        dasarBarisPx[i] = min2;
      }
    }

    for (let pIdx = 0; pIdx < nPil; pIdx++) {
      const offBatch = cursorBatch * 3 * LUAS_PATCH;
      const ch0 = ch0Baris[pIdx];
      const ch1 = ch1Baris[pIdx];
      data.set(ch0, offBatch);
      data.set(ch1, offBatch + LUAS_PATCH);

      const offCh2 = offBatch + 2 * LUAS_PATCH;
      for (let i = 0; i < LUAS_PATCH; i++) {
        const diff = (ch0[i] - dasarBarisPx[i]) * 1.35;
        data[offCh2 + i] = diff <= 0 ? 0 : diff >= 1 ? 1 : diff;
      }

      petaIndeks.push({ indeksSoal: sIdx, indeksPilihan: pIdx });
      cursorBatch++;
    }
  }

  return { data, totalPatch, petaIndeks };
}

/**
 * Menjalankan inferensi batch Tiny-CNN ONNX offline untuk seluruh bulatan pada satu lembar LJK.
 */
export async function klasifikasiBulatanDenganAi(
  ai: MesinAiBulatan,
  channelTinta: Uint8Array,
  grayData: Uint8Array,
  lebar: number,
  tinggi: number,
  posisiSoal: PosisiBulatanSoal[],
): Promise<ProbabilitasBulatanAi[][]> {
  const { data, totalPatch, petaIndeks } = bangunTensorBatchBulatan(
    channelTinta,
    grayData,
    lebar,
    tinggi,
    posisiSoal,
  );

  const hasilPerSoal: ProbabilitasBulatanAi[][] = posisiSoal.map((s) =>
    Array.from({ length: s.pilihan.length }, () => ({
      pKosong: 1,
      pTerisi: 0,
      pRagu: 0,
    })),
  );

  if (totalPatch === 0) return hasilPerSoal;

  const inputName = ai.sesi.inputNames[0] ?? 'patches';
  const tensorMasuk = new ai.Tensor('float32', data, [
    totalPatch,
    3,
    UKURAN_PATCH,
    UKURAN_PATCH,
  ]);

  let keluaran: Record<string, TensorOrtMinimal> | null = null;
  try {
    keluaran = await ai.sesi.run({ [inputName]: tensorMasuk });
    const logitsTensor = keluaran.logits ?? keluaran[ai.sesi.outputNames[0]];
    const logits = logitsTensor.data;

    for (let i = 0; i < totalPatch; i++) {
      const l0 = Number(logits[i * 3]);
      const l1 = Number(logits[i * 3 + 1]);
      const l2 = Number(logits[i * 3 + 2]);
      const maks = Math.max(l0, l1, l2);
      const e0 = Math.exp(l0 - maks);
      const e1 = Math.exp(l1 - maks);
      const e2 = Math.exp(l2 - maks);
      const jumlah = e0 + e1 + e2 || 1;

      const { indeksSoal, indeksPilihan } = petaIndeks[i];
      hasilPerSoal[indeksSoal][indeksPilihan] = {
        pKosong: e0 / jumlah,
        pTerisi: e1 / jumlah,
        pRagu: e2 / jumlah,
      };
    }

    return hasilPerSoal;
  } finally {
    tensorMasuk.dispose?.();
    if (keluaran) {
      for (const t of Object.values(keluaran)) {
        t?.dispose?.();
      }
    }
  }
}

/**
 * Memperhalus hasil baca OMR klasik menggunakan probabilitas AI Tiny-CNN offline,
 * khusus menuntaskan nomor-nomor yang sebelumnya 'ragu' (atau jawaban dilingkari tipis
 * yang terlewat jadi 'kosong') tanpa mengorbankan keamanan bekas hapus maupun jawaban ganda.
 */
export function perhalusHasilDenganAiBulatan(
  hasilAwal: HasilBacaLJK,
  probPerSoal: ProbabilitasBulatanAi[][],
  pengaturan: PengaturanAplikasi,
  kunciJawaban?: string[],
): HasilBacaLJK {
  if (
    !hasilAwal.berhasil ||
    probPerSoal.length !== hasilAwal.hasilPerNomor.length
  ) {
    return hasilAwal;
  }

  let jumlahDiselesaikanAi = 0;
  const hasilBaru: HasilBacaNomor[] = hasilAwal.hasilPerNomor.map(
    (item, idxSoal) => {
      const probs = probPerSoal[idxSoal];
      if (!probs || probs.length !== item.bulatan.length || probs.length < 2) {
        return item;
      }

      // Fokus pada baris yang masih 'ragu', atau 'kosong' yang ternyata sangat yakin terisi menurut AI
      if (item.statusMentah !== 'ragu' && item.statusMentah !== 'kosong') {
        return item;
      }

      const urut = probs
        .map((p, idx) => ({ p, idx }))
        .sort((a, b) => b.p.pTerisi - a.p.pTerisi);

      const top1 = urut[0];
      const top2 = urut[1];

      // Cek apakah ada pilihan lain yang benar-benar mengandung bekas hapus samar:
      // mensyaratkan sinyal AI `pRagu` tinggi SEKALIGUS konfirmasi kegelapan piksel fisik
      // (`rasioGelap >= 0.15`) agar variasi huruf cetak kosong A/B/C/D tidak salah dianggap hapus.
      let adaBekasHapusLain = false;
      let maxRaguSemua = 0;
      for (let i = 0; i < probs.length; i++) {
        if (probs[i].pRagu > maxRaguSemua) maxRaguSemua = probs[i].pRagu;
        if (
          i !== top1.idx &&
          probs[i].pRagu >= 0.55 &&
          item.bulatan[i].rasioGelap >= 0.15
        ) {
          adaBekasHapusLain = true;
        }
      }

      // 1. Tepat satu pilihan jelas dilingkari/terisi menurut AI (tanpa bekas hapus di pilihan lain)
      const ambangYakin = item.statusMentah === 'ragu' ? 0.72 : 0.85;
      const ambangKedua = item.statusMentah === 'ragu' ? 0.25 : 0.22;
      const selisihMin = item.statusMentah === 'ragu' ? 0.45 : 0.62;

      if (
        top1.p.pTerisi >= ambangYakin &&
        top2.p.pTerisi <= ambangKedua &&
        top1.p.pTerisi - top2.p.pTerisi >= selisihMin &&
        !adaBekasHapusLain
      ) {
        jumlahDiselesaikanAi++;
        const bulatanBaru: PengukuranBulatan[] = item.bulatan.map((b, i) => ({
          ...b,
          rasioGelap:
            i === top1.idx
              ? Number(Math.max(b.rasioGelap, pengaturan.ambangTerisi + 0.08).toFixed(3))
              : b.rasioGelap,
          status: i === top1.idx ? 'terisi' : 'kosong',
        }));
        return {
          nomor: item.nomor,
          bulatan: bulatanBaru,
          jawabanTerbaca: item.bulatan[top1.idx].label,
          statusMentah: 'terjawab',
        };
      }

      // 2. Pada baris ragu: AI melihat tepat 2+ pilihan sama-sama terisi jelas -> ganda
      if (
        item.statusMentah === 'ragu' &&
        top1.p.pTerisi >= 0.78 &&
        top2.p.pTerisi >= 0.72
      ) {
        jumlahDiselesaikanAi++;
        const bulatanBaru: PengukuranBulatan[] = item.bulatan.map((b, i) => ({
          ...b,
          status: probs[i].pTerisi >= 0.72 ? 'terisi' : 'kosong',
        }));
        return {
          nomor: item.nomor,
          bulatan: bulatanBaru,
          jawabanTerbaca: '',
          statusMentah: 'ganda',
        };
      }

      // 3. Pada baris ragu: AI sangat yakin seluruh pilihan bersih kosong (mis. senggolan luar/derau)
      if (
        item.statusMentah === 'ragu' &&
        top1.p.pTerisi <= 0.12 &&
        maxRaguSemua <= 0.25
      ) {
        jumlahDiselesaikanAi++;
        const bulatanBaru: PengukuranBulatan[] = item.bulatan.map((b) => ({
          ...b,
          status: 'kosong',
        }));
        return {
          nomor: item.nomor,
          bulatan: bulatanBaru,
          jawabanTerbaca: '',
          statusMentah: 'kosong',
        };
      }

      return item;
    },
  );

  if (jumlahDiselesaikanAi === 0) {
    return hasilAwal;
  }

  // Hitung ulang rasio ragu, peringatan 'banyak-ragu', dan ringkasan nilai setelah diperhalus AI
  const jumlahRagu = hasilBaru.filter((h) => h.statusMentah === 'ragu').length;
  const rasioRagu = hasilBaru.length > 0 ? jumlahRagu / hasilBaru.length : 0;

  const peringatanBaru = hasilAwal.peringatan.filter(
    (p) => p.kode !== 'banyak-ragu',
  );
  if (rasioRagu * 100 > pengaturan.batasRaguPersen) {
    peringatanBaru.push({
      kode: 'banyak-ragu',
      pesan: `Terlalu banyak nomor yang meragukan (${jumlahRagu} dari ${hasilBaru.length} soal). Mohon foto ulang di tempat yang lebih terang.`,
      perluFotoUlang: true,
    });
  }

  const jawabanTerbaca = hasilBaru.map((h) => h.jawabanTerbaca);
  let statusPerNomor: StatusJawaban[];
  let ringkasanNilai: HasilBacaLJK['ringkasanNilai'];

  if (kunciJawaban && kunciJawaban.length > 0) {
    const penilaian = hitungPenilaianDariBacaan(
      hasilBaru,
      kunciJawaban,
      pengaturan,
    );
    statusPerNomor = penilaian.statusPerNomor;
    ringkasanNilai = penilaian.ringkasan;
  } else {
    statusPerNomor = hasilBaru.map((h) => {
      if (h.statusMentah === 'ganda') return 'ganda';
      if (h.statusMentah === 'ragu') return 'ragu';
      if (h.statusMentah === 'kosong') return 'kosong';
      return 'benar';
    });
  }

  return {
    ...hasilAwal,
    perluFotoUlang: peringatanBaru.some((p) => p.perluFotoUlang),
    peringatan: peringatanBaru,
    metrikKualitas: {
      ...hasilAwal.metrikKualitas,
      rasioRagu: Number(rasioRagu.toFixed(3)),
    },
    hasilPerNomor: hasilBaru,
    jawabanTerbaca,
    statusPerNomor,
    ringkasanNilai,
    jumlahDiselesaikanAi,
  };
}
