/// <reference lib="webworker" />
import {
  klasifikasiBulatanDenganAi,
  perhalusHasilDenganAiBulatan,
} from './bubbleClassifier.ts';
import { muatAiBulatanDiWorker } from './bubbleClassifierLoaderWorker.ts';
import { muatOpenCvDiWorker } from './cvLoaderWorker.ts';
import {
  bacaLjkDenganOpenCv,
  deteksiDanLuruskanKertas,
  siapkanKanalAiDariGambarLurus,
} from './cvPipeline.ts';
import type { PosisiBulatanSoal } from './geometry.ts';
import { buatFotoContohLjkDenganOpenCv } from './sampleTemplate.ts';
import type { BalasanWorker, PermintaanWorker } from './workerProtocol.ts';
import { selaraskanFotoKeTemplateDenganXFeat } from './xfeatAligner.ts';
import { muatAiXFeatDiWorker } from './xfeatLoaderWorker.ts';

declare const self: DedicatedWorkerGlobalScope;

function kirimBalasan(balasan: BalasanWorker, transfer: Transferable[] = []) {
  self.postMessage(balasan, transfer);
}

function bangunPosisiDariHasilBaca(
  hasilPerNomor: ReturnType<typeof bacaLjkDenganOpenCv>['hasilPerNomor'],
): PosisiBulatanSoal[] {
  return hasilPerNomor.map((soal, idx) => {
    const pil = soal.bulatan;
    const jarakX =
      pil.length >= 2
        ? Math.hypot(
            pil[pil.length - 1].pusat.x - pil[0].pusat.x,
            pil[pil.length - 1].pusat.y - pil[0].pusat.y,
          ) /
          (pil.length - 1)
        : undefined;
    const tetangga = hasilPerNomor[idx + 1] ?? hasilPerNomor[idx - 1];
    const jarakY =
      tetangga && tetangga.bulatan.length > 0 && pil.length > 0
        ? Math.abs(tetangga.bulatan[0].pusat.y - pil[0].pusat.y) || undefined
        : undefined;
    return {
      nomor: soal.nomor,
      jarakX,
      jarakY,
      pilihan: pil.map((b) => ({
        label: b.label,
        pusat: b.pusat,
        radius: b.radius,
      })),
    };
  });
}

self.onmessage = async (event: MessageEvent<PermintaanWorker>) => {
  const pesan = event.data;

  try {
    const cv = await muatOpenCvDiWorker();

    if (pesan.jenis === 'init') {
      // Hangatkan kedua model AI on-device (XFeat pelurusan + Tiny-CNN bulatan) di latar belakang
      void muatAiXFeatDiWorker();
      void muatAiBulatanDiWorker();
      kirimBalasan({ id: pesan.id, ok: true, jenis: 'init', siap: true });
      return;
    }

    if (pesan.jenis === 'deteksi-kertas') {
      const hasil = deteksiDanLuruskanKertas(cv, pesan.gambar, pesan.opsi);
      const transfer: Transferable[] = [];
      if (hasil.gambarLurus) {
        transfer.push(hasil.gambarLurus.data.buffer);
      }
      kirimBalasan(
        { id: pesan.id, ok: true, jenis: 'deteksi-kertas', hasil },
        transfer,
      );
      return;
    }

    if (pesan.jenis === 'baca-ljk') {
      let opsiBaca = pesan.opsi;

      // 1. Jika gambar contoh template tersedia & bukan mode sudut manual, jalankan AI XFeat
      //    on-device untuk menemukan & meluruskan posisi LJK bebas langsung terhadap template
      if (pesan.opsi.gambarAcuan && !pesan.opsi.sudutManual) {
        const ai = await muatAiXFeatDiWorker();
        if (ai) {
          try {
            const hasilAi = await selaraskanFotoKeTemplateDenganXFeat(
              ai,
              cv,
              pesan.gambar,
              pesan.opsi.gambarAcuan,
              pesan.opsi.template,
            );
            if (
              hasilAi.berhasil &&
              hasilAi.homografi &&
              hasilAi.sudutDiFoto
            ) {
              opsiBaca = {
                ...pesan.opsi,
                hasilSelarasAi: {
                  homografi: hasilAi.homografi,
                  sudutDiFoto: hasilAi.sudutDiFoto,
                  jumlahInlier: hasilAi.jumlahInlier,
                  kemiringanDerajat: hasilAi.kemiringanDerajat,
                },
              };
            }
          } catch {
            // Jatuh mulus ke alur OpenCV jika inferensi AI menemui kendala
          }
        }
      }

      const mintaGambarLurusAsli = pesan.opsi.sertakanGambarLurus !== false;
      let hasil = bacaLjkDenganOpenCv(cv, pesan.gambar, {
        ...opsiBaca,
        sertakanGambarLurus: true,
      });

      // 2. Jika masih ada soal 'ragu' atau 'kosong', jalankan AI Tiny-CNN offline (~40 ms)
      //    untuk memperjelas jawaban dilingkari/coretan tangan yang meragukan
      const adaRaguAtauKosong =
        hasil.berhasil &&
        hasil.hasilPerNomor.some(
          (h) => h.statusMentah === 'ragu' || h.statusMentah === 'kosong',
        );

      if (adaRaguAtauKosong && hasil.gambarLurus) {
        const aiBulatan = await muatAiBulatanDiWorker();
        if (aiBulatan) {
          try {
            const posisiSoal = bangunPosisiDariHasilBaca(hasil.hasilPerNomor);
            const semuaTitik = posisiSoal.flatMap((s) =>
              s.pilihan.map((p) => ({ pusat: p.pusat, radius: p.radius })),
            );
            const { channelTinta, grayData } = siapkanKanalAiDariGambarLurus(
              hasil.gambarLurus,
              semuaTitik,
            );
            const probs = await klasifikasiBulatanDenganAi(
              aiBulatan,
              channelTinta,
              grayData,
              hasil.gambarLurus.lebar,
              hasil.gambarLurus.tinggi,
              posisiSoal,
            );
            hasil = perhalusHasilDenganAiBulatan(
              hasil,
              probs,
              pesan.opsi.pengaturan,
              pesan.opsi.kunciJawaban,
            );
          } catch {
            // Tetap pakai hasil OMR jika AI bulatan menemui kendala
          }
        }
      }

      if (!mintaGambarLurusAsli) {
        hasil = { ...hasil, gambarLurus: undefined };
      }

      const transfer: Transferable[] = [];
      if (hasil.gambarLurus) {
        transfer.push(hasil.gambarLurus.data.buffer);
      }
      kirimBalasan(
        { id: pesan.id, ok: true, jenis: 'baca-ljk', hasil },
        transfer,
      );
      return;
    }

    if (pesan.jenis === 'buat-contoh-ljk') {
      const hasil = buatFotoContohLjkDenganOpenCv(
        cv,
        pesan.template,
        pesan.opsi,
      );
      kirimBalasan(
        { id: pesan.id, ok: true, jenis: 'buat-contoh-ljk', hasil },
        [hasil.data.buffer],
      );
    }
  } catch (err) {
    kirimBalasan({
      id: pesan.id,
      ok: false,
      pesanGalat:
        err instanceof Error
          ? err.message
          : 'Terjadi gangguan saat memproses gambar LJK.',
    });
  }
};
