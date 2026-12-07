import { useLiveQuery } from 'dexie-react-hooks';
import {
  AlertTriangle,
  Camera,
  Check,
  FolderKanban,
  HardDrive,
  Plus,
  RotateCcw,
  Sparkles,
  Upload,
} from 'lucide-react';
import { useMemo, useRef, useState, type ChangeEvent, type FormEvent } from 'react';
import {
  KameraLjkModal,
  type HasilJepretKamera,
} from '../components/scan/KameraLjkModal.tsx';
import { CornerAdjuster } from '../components/template/CornerAdjuster.tsx';
import { ambilPengaturan, db, simpanPengaturan } from '../db/database.ts';
import {
  ambilSesiUjian,
  buatAtauAmbilSesiKelas,
} from '../db/sesiScans.ts';
import { daftarHurufSah } from '../db/ujians.ts';
import { tingkatkanKontrasDokumenRgba } from '../omr/cvPipeline.ts';
import {
  bacaLjkDiWorker,
  buatContohLjkDiWorker,
  deteksiKertasDiWorker,
  ubahFileGambarKeRgba,
  ubahRgbaKeDataUrl,
  ubahRgbaKeJpegBlob,
} from '../omr/omrClient.ts';
import type {
  EmpatSudut,
  GambarMentahRgba,
  HasilBacaLJK,
} from '../omr/types.ts';
import { PENGATURAN_AWAL, type SesiScan, type TemplateLJK, type Ujian } from '../types/ljk.ts';

type ModePosisiScan = 'langsung' | 'otomatis' | 'manual';

const KUNCI_MODE_POSISI = 'koreksi-ljk:mode-posisi-scan';

function muatModePosisiAwal(): ModePosisiScan {
  try {
    const tersimpan = window.localStorage.getItem(KUNCI_MODE_POSISI);
    if (
      tersimpan === 'langsung' ||
      tersimpan === 'otomatis' ||
      tersimpan === 'manual'
    ) {
      return tersimpan;
    }
  } catch {
    // Abaikan jika localStorage tidak tersedia
  }
  return 'langsung';
}

function buatSudutPenuhFoto(lebar: number, tinggi: number): EmpatSudut {
  const maksX = Math.max(1, lebar - 1);
  const maksY = Math.max(1, tinggi - 1);
  return {
    kiriAtas: { x: 0, y: 0 },
    kananAtas: { x: maksX, y: 0 },
    kananBawah: { x: maksX, y: maksY },
    kiriBawah: { x: 0, y: maksY },
  };
}

export interface HasilSiapTampil {
  hasilBaca: HasilBacaLJK;
  fotoLurusBlob?: Blob;
}

interface ScanPageProps {
  ujian: Ujian;
  sesiAktif: SesiScan | null;
  onPilihSesi: (sesi: SesiScan | null) => void;
  pesanBanner?: string | null;
  onTutupBanner?: () => void;
  onHasilSiap: (data: HasilSiapTampil) => void;
}

export function ScanPage({
  ujian,
  sesiAktif,
  onPilihSesi,
  pesanBanner,
  onTutupBanner,
  onHasilSiap,
}: ScanPageProps) {
  const pengaturan =
    useLiveQuery(() => ambilPengaturan(), []) ?? PENGATURAN_AWAL;

  // Ambil master template agar gambarContoh tersedia untuk ghost layout & penyelarasan ORB
  // (meski salinanTemplate pada ujian dari Supabase tidak membawa duplikat gambar)
  const masterTemplate = useLiveQuery(
    () => db.templates.get(ujian.idTemplate),
    [ujian.idTemplate],
  );

  const templateUntukKamera: TemplateLJK = useMemo(() => {
    if (ujian.salinanTemplate.gambarContoh) return ujian.salinanTemplate;
    if (masterTemplate?.gambarContoh) {
      return {
        ...ujian.salinanTemplate,
        gambarContoh: masterTemplate.gambarContoh,
      };
    }
    return ujian.salinanTemplate;
  }, [ujian.salinanTemplate, masterTemplate]);

  const daftarSesi =
    useLiveQuery(() => ambilSesiUjian(ujian.id), [ujian.id]) ?? [];

  const jumlahTerkoreksiTotal =
    useLiveQuery(
      () => db.hasilScans.where('idUjian').equals(ujian.id).count(),
      [ujian.id],
    ) ?? 0;

  const jumlahTerkoreksiSesi =
    sesiAktif
      ? (daftarSesi.find((s) => s.sesi.id === sesiAktif.id)?.jumlahScan ?? 0)
      : jumlahTerkoreksiTotal;

  const [namaKelasBaru, setNamaKelasBaru] = useState(ujian.kelas || '');
  const [galatSesi, setGalatSesi] = useState<string | null>(null);
  const [sedangBuatSesi, setSedangBuatSesi] = useState(false);

  const handleMulaiSesiKelas = async (e: FormEvent) => {
    e.preventDefault();
    const bersih = namaKelasBaru.trim();
    if (!bersih) {
      setGalatSesi('Isi nama kelas terlebih dahulu (misalnya IX-A).');
      return;
    }
    setSedangBuatSesi(true);
    setGalatSesi(null);
    try {
      const sesi = await buatAtauAmbilSesiKelas(ujian.id, bersih);
      setNamaKelasBaru('');
      onPilihSesi(sesi);
    } catch (err) {
      setGalatSesi(
        err instanceof Error ? err.message : 'Gagal membuat sesi kelas.',
      );
    } finally {
      setSedangBuatSesi(false);
    }
  };

  const [kameraTerbuka, setKameraTerbuka] = useState(false);
  const [modePosisi, setModePosisi] = useState<ModePosisiScan>(muatModePosisiAwal);
  const [fotoDipilih, setFotoDipilih] = useState<{
    rgbaAsli: GambarMentahRgba;
    rgbaKontras: GambarMentahRgba;
    previewAsliUrl: string;
    previewKontrasUrl: string;
    pakaiAutoKontras: boolean;
    sudut: EmpatSudut;
    dariSimulasi?: boolean;
  } | null>(null);
  const [sedangMembaca, setSedangMembaca] = useState(false);
  const [galatBaca, setGalatBaca] = useState<string | null>(null);

  const inputGaleriRef = useRef<HTMLInputElement>(null);

  const simpanModePosisi = (modeBaru: ModePosisiScan) => {
    setModePosisi(modeBaru);
    try {
      window.localStorage.setItem(KUNCI_MODE_POSISI, modeBaru);
    } catch {
      // Abaikan
    }
  };

  const siapkanPratinjauFoto = async (
    rgbaAsli: GambarMentahRgba,
    opsi?: {
      rgbaKontrasSudahAda?: GambarMentahRgba;
      pakaiAutoKontras?: boolean;
      dariSimulasi?: boolean;
    },
  ) => {
    const dariSimulasi = Boolean(opsi?.dariSimulasi);
    const pakaiAutoKontras = opsi?.pakaiAutoKontras ?? !dariSimulasi;
    const rgbaKontras =
      opsi?.rgbaKontrasSudahAda ??
      (dariSimulasi ? rgbaAsli : tingkatkanKontrasDokumenRgba(rgbaAsli));

    const previewAsliUrl = ubahRgbaKeDataUrl(rgbaAsli, 0.82);
    const previewKontrasUrl =
      rgbaKontras === rgbaAsli
        ? previewAsliUrl
        : ubahRgbaKeDataUrl(rgbaKontras, 0.84);
    let sudutAwal = buatSudutPenuhFoto(rgbaAsli.lebar, rgbaAsli.tinggi);

    if (modePosisi === 'manual' || dariSimulasi) {
      try {
        const det = await deteksiKertasDiWorker(
          pakaiAutoKontras ? rgbaKontras : rgbaAsli,
          {
            jenisPenanda: ujian.salinanTemplate.jenisPenanda,
            sertakanGambarLurus: false,
          },
        );
        if (det.berhasil && det.sudut) {
          sudutAwal = det.sudut;
        }
      } catch {
        // Pakai sudut penuh jika deteksi awal gagal
      }
    }

    setFotoDipilih({
      rgbaAsli,
      rgbaKontras,
      previewAsliUrl,
      previewKontrasUrl,
      pakaiAutoKontras,
      sudut: sudutAwal,
      dariSimulasi,
    });
  };

  const handleTangkapKamera = async (hasil: HasilJepretKamera) => {
    setGalatBaca(null);
    simpanModePosisi('langsung');
    await siapkanPratinjauFoto(hasil.rgbaAsli, {
      rgbaKontrasSudahAda: hasil.rgbaKontras,
      pakaiAutoKontras: hasil.pakaiAutoKontras,
      dariSimulasi: false,
    });
  };

  const handleUbahModePosisi = async (modeBaru: ModePosisiScan) => {
    simpanModePosisi(modeBaru);
    if (modeBaru === 'manual' && fotoDipilih) {
      const targetRgba = fotoDipilih.pakaiAutoKontras
        ? fotoDipilih.rgbaKontras
        : fotoDipilih.rgbaAsli;
      try {
        const det = await deteksiKertasDiWorker(targetRgba, {
          jenisPenanda: ujian.salinanTemplate.jenisPenanda,
          sertakanGambarLurus: false,
        });
        if (det.berhasil && det.sudut) {
          setFotoDipilih((prev) =>
            prev ? { ...prev, sudut: det.sudut!, dariSimulasi: false } : null,
          );
        }
      } catch {
        // Biarkan sudut yang ada
      }
    } else if (fotoDipilih) {
      setFotoDipilih((prev) =>
        prev ? { ...prev, dariSimulasi: false } : null,
      );
    }
  };

  const handlePilihFile = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;

    setGalatBaca(null);
    setSedangMembaca(true);
    try {
      const rgba = await ubahFileGambarKeRgba(file, 1600);
      await siapkanPratinjauFoto(rgba, { pakaiAutoKontras: true });
    } catch (err) {
      setGalatBaca(
        err instanceof Error
          ? err.message
          : 'Foto tidak dapat dibuka. Silakan foto ulang.',
      );
    } finally {
      setSedangMembaca(false);
    }
  };

  const handleBuatSimulasiSiswa = async () => {
    setGalatBaca(null);
    setSedangMembaca(true);
    try {
      const tpl = ujian.salinanTemplate;
      const hurufSah = daftarHurufSah(tpl.jumlahPilihan);
      const kunci = ujian.kunciJawaban;

      // Buat jawaban siswa realistis: mayoritas benar, beberapa salah, 1 kosong, 1 ganda, 1 pensil tipis
      const jawabanSiswa = kunci.map((k, idx) => {
        if (idx === 2) return ''; // kosong
        if (idx === 4 && hurufSah.length >= 2) {
          return `${hurufSah[0]}${hurufSah[hurufSah.length - 1]}`; // ganda
        }
        if (idx === 6) return ''; // diisi tipis
        if (idx % 9 === 1) {
          return hurufSah.find((h) => h !== k) ?? hurufSah[0]; // salah
        }
        return k || hurufSah[idx % hurufSah.length];
      });

      const nomorTipis = Math.min(7, tpl.jumlahSoal);
      const hurufTipis = kunci[nomorTipis - 1] || hurufSah[0];

      const contohDaftarNama = [
        'ANI RAHMAWATI',
        'BUDI SANTOSO',
        'CITRA DEWI',
        'DIMAS PRATAMA',
        'EKA PUTRI',
      ];
      const namaSimulasi = tpl.blokNama
        ? contohDaftarNama[jumlahTerkoreksiTotal % contohDaftarNama.length].slice(
            0,
            tpl.blokNama.jumlahKolom,
          )
        : undefined;

      const idDigit =
        !tpl.blokNama && tpl.blokIdentitas && tpl.blokIdentitas.length > 0
          ? Array.from({ length: tpl.blokIdentitas.length }, (_, i) =>
              String((jumlahTerkoreksiTotal + i + 1) % 10),
            ).join('')
          : undefined;

      const rgba = await buatContohLjkDiWorker(tpl, {
        jawabanDiisi: jawabanSiswa,
        arsiranTipis: tpl.jumlahSoal >= 7 ? { [nomorTipis]: hurufTipis } : undefined,
        namaSiswa: namaSimulasi,
        identitasDigit: idDigit,
        kemiringanDerajat: 4,
        perspektif: 0.04,
        bayangan: 40,
        tanpaPenandaSudut: tpl.jenisPenanda === 'tepi-kertas',
      });

      simpanModePosisi('otomatis');
      await siapkanPratinjauFoto(rgba, { dariSimulasi: true });
    } catch (err) {
      setGalatBaca(
        err instanceof Error
          ? err.message
          : 'Gagal menyiapkan contoh foto LJK siswa.',
      );
    } finally {
      setSedangMembaca(false);
    }
  };

  const handlePakaiFotoIni = async () => {
    if (!fotoDipilih) return;
    setSedangMembaca(true);
    setGalatBaca(null);

    try {
      const modeEfektif: ModePosisiScan = fotoDipilih.dariSimulasi
        ? 'otomatis'
        : modePosisi;
      const gambarUntukBaca = fotoDipilih.pakaiAutoKontras
        ? fotoDipilih.rgbaKontras
        : fotoDipilih.rgbaAsli;

      // Siapkan gambar acuan template (jika ada) untuk penyelarasan otomatis tanpa kotak hitam
      let gambarAcuan: GambarMentahRgba | undefined;
      if (
        !fotoDipilih.dariSimulasi &&
        modeEfektif !== 'manual' &&
        templateUntukKamera.gambarContoh
      ) {
        try {
          gambarAcuan = await ubahFileGambarKeRgba(
            templateUntukKamera.gambarContoh,
            1600,
          );
        } catch {
          // Lanjut tanpa gambar acuan jika gagal decode
        }
      }

      const hasilBaca = await bacaLjkDiWorker(gambarUntukBaca, {
        template: ujian.salinanTemplate,
        pengaturan,
        kunciJawaban: ujian.kunciJawaban,
        ...(modeEfektif === 'langsung' ? { tanpaKoreksiSudut: true } : {}),
        ...(modeEfektif === 'manual'
          ? { sudutManual: fotoDipilih.sudut }
          : {}),
        ...(gambarAcuan ? { gambarAcuan } : {}),
        sertakanGambarLurus: true,
      });

      // PRD Layar 5: Jangan pernah menampilkan nilai dari hasil yang gagal dibaca
      if (!hasilBaca.berhasil) {
        setGalatBaca(
          hasilBaca.peringatan[0]?.pesan ||
            'Kertas LJK tidak terdeteksi. Pastikan seluruh kertas dan keempat pojok terlihat jelas, lalu foto ulang.',
        );
        setFotoDipilih(null);
        return;
      }

      const fotoLurusBlob = hasilBaca.gambarLurus
        ? await ubahRgbaKeJpegBlob(hasilBaca.gambarLurus, 0.82)
        : undefined;

      onHasilSiap({ hasilBaca, fotoLurusBlob });
    } catch (err) {
      setGalatBaca(
        err instanceof Error
          ? err.message
          : 'Gagal membaca LJK. Mohon foto ulang.',
      );
      setFotoDipilih(null);
    } finally {
      setSedangMembaca(false);
    }
  };

  return (
    <div className="space-y-4">
      {pesanBanner ? (
        <div
          role="status"
          aria-live="polite"
          className="flex items-center justify-between gap-3 rounded-2xl border border-emerald-300 bg-emerald-50 px-4 py-3 text-sm font-medium text-emerald-950"
        >
          <span>{pesanBanner}</span>
          <button
            type="button"
            onClick={onTutupBanner}
            className="inline-flex min-h-12 min-w-12 shrink-0 items-center justify-center rounded-xl px-2.5 text-sm font-bold text-emerald-900 hover:bg-emerald-100"
          >
            Tutup
          </button>
        </div>
      ) : null}

      {/* Info Ujian & Sesi Kelas Lokal */}
      <section className="rounded-2xl border border-slate-200 bg-white p-4 shadow-xs space-y-3">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0 flex-1">
            <h2 className="text-base font-bold text-slate-900">{ujian.nama}</h2>
            <p className="text-xs text-slate-700">
              {ujian.kunciJawaban.length} soal &middot; Total {jumlahTerkoreksiTotal}{' '}
              LJK tersimpan lokal
            </p>
          </div>
          <span className="inline-flex shrink-0 items-center gap-1 rounded-xl bg-slate-100 px-2.5 py-1.5 text-xs font-bold text-slate-700">
            <HardDrive className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Hanya Lokal</span>
          </span>
        </div>

        {sesiAktif ? (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-blue-200 bg-blue-50 px-3.5 py-2.5">
            <div className="flex items-center gap-2 min-w-0">
              <FolderKanban
                className="h-5 w-5 shrink-0 text-blue-900"
                aria-hidden="true"
              />
              <div className="min-w-0">
                <p className="text-sm font-bold text-blue-950">
                  Sesi Aktif: Kelas {sesiAktif.namaKelas}
                </p>
                <p className="text-xs text-blue-900">
                  {jumlahTerkoreksiSesi} LJK di sesi ini &middot; Foto tidak masuk
                  server
                </p>
              </div>
            </div>
            <button
              type="button"
              disabled={sedangMembaca}
              onClick={() => {
                setFotoDipilih(null);
                setGalatBaca(null);
                setNamaKelasBaru('');
                onPilihSesi(null);
              }}
              className="inline-flex min-h-12 shrink-0 items-center justify-center rounded-xl border border-blue-300 bg-white px-3 py-2 text-xs font-bold text-blue-950 hover:bg-blue-100 disabled:opacity-50"
            >
              Ganti Kelas
            </button>
          </div>
        ) : null}
      </section>

      {/* Pemilih / Pembuat Sesi Scan Per Kelas (Lokal) */}
      {!sesiAktif ? (
        <section className="rounded-2xl border border-blue-200 bg-white p-5 shadow-xs space-y-4">
          <div className="flex items-start gap-3">
            <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-blue-50 text-blue-900">
              <FolderKanban className="h-6 w-6" aria-hidden="true" />
            </div>
            <div className="min-w-0 flex-1">
              <h3 className="text-base font-bold text-slate-900">
                Pilih atau Buat Sesi Kelas (Lokal)
              </h3>
              <p className="mt-1 text-sm text-slate-700">
                Pisahkan hasil scan per kelas supaya rekap rapi. Semua hasil scan
                dan foto hanya disimpan di perangkat ini (tidak masuk ke database
                online).
              </p>
            </div>
          </div>

          {daftarSesi.length > 0 ? (
            <div className="space-y-2">
              <p className="text-xs font-bold uppercase tracking-wide text-slate-600">
                Lanjutkan Sesi Kelas yang Ada
              </p>
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                {daftarSesi.map(({ sesi, jumlahScan }) => (
                  <button
                    key={sesi.id}
                    type="button"
                    onClick={() => onPilihSesi(sesi)}
                    className="flex min-h-14 items-center justify-between gap-2 rounded-xl border-2 border-slate-200 bg-slate-50 px-4 py-3 text-left transition-colors hover:border-blue-900 hover:bg-blue-50"
                  >
                    <div className="min-w-0">
                      <p className="text-sm font-bold text-slate-900">
                        Kelas {sesi.namaKelas}
                      </p>
                      <p className="text-xs text-slate-600">
                        Ketuk untuk lanjut scan
                      </p>
                    </div>
                    <span className="shrink-0 rounded-lg bg-blue-100 px-2.5 py-1 text-xs font-bold text-blue-950">
                      {jumlahScan} LJK
                    </span>
                  </button>
                ))}
              </div>
            </div>
          ) : null}

          <form
            onSubmit={handleMulaiSesiKelas}
            noValidate
            className="space-y-2.5 border-t border-slate-200 pt-3.5"
          >
            <label
              htmlFor="nama-kelas-sesi"
              className="block text-sm font-bold text-slate-900"
            >
              Buat / Mulai Sesi Kelas Baru
            </label>
            <div className="flex flex-col gap-2 sm:flex-row">
              <input
                id="nama-kelas-sesi"
                type="text"
                value={namaKelasBaru}
                onChange={(e) => {
                  setNamaKelasBaru(e.target.value);
                  if (galatSesi) setGalatSesi(null);
                }}
                placeholder="Contoh: IX-A, IX-B, X-IPA-1"
                className="min-h-12 flex-1 rounded-xl border-2 border-slate-300 bg-white px-3.5 text-base font-medium text-slate-900"
              />
              <button
                type="submit"
                disabled={sedangBuatSesi}
                className="inline-flex min-h-12 shrink-0 items-center justify-center gap-1.5 rounded-xl bg-blue-900 px-4 py-3 text-sm font-bold text-white hover:bg-blue-800 active:bg-blue-950 disabled:opacity-50"
              >
                <Plus className="h-5 w-5 shrink-0" aria-hidden="true" />
                <span>Mulai Sesi</span>
              </button>
            </div>
            {galatSesi ? (
              <p role="alert" className="text-xs font-semibold text-red-700">
                {galatSesi}
              </p>
            ) : null}
          </form>
        </section>
      ) : null}

      {/* Indikator Sedang Membaca */}
      {sedangMembaca ? (
        <section
          role="status"
          aria-live="polite"
          className="flex flex-col items-center justify-center gap-4 rounded-2xl border border-blue-200 bg-blue-50 p-8 text-center text-blue-950"
        >
          <progress
            aria-label="Sedang membaca..."
            className="loading-spinner"
          />
          <div className="space-y-1">
            <p className="text-lg font-bold">Sedang membaca...</p>
            <p className="text-sm text-blue-900">
              Meluruskan kertas dan memeriksa setiap bulatan jawaban.
            </p>
          </div>
        </section>
      ) : null}

      {/* Pesan Gagal Deteksi Kertas (tanpa menampilkan nilai) */}
      {galatBaca && !sedangMembaca ? (
        <section
          role="alert"
          className="rounded-2xl border-2 border-red-300 bg-red-50 p-5 text-red-950 space-y-3"
        >
          <div className="flex items-start gap-3">
            <AlertTriangle
              className="mt-0.5 h-6 w-6 shrink-0 text-red-700"
              aria-hidden="true"
            />
            <div className="space-y-1">
              <h3 className="text-base font-bold">LJK Belum Dapat Dibaca</h3>
              <p className="text-sm">{galatBaca}</p>
            </div>
          </div>
          <p className="text-xs text-red-900">
            Tips: letakkan LJK di atas meja yang agak gelap, hindari bayangan
            tangan, dan pastikan keempat pojok kertas masuk seluruhnya.
          </p>
        </section>
      ) : null}

      {/* Tahap Konfirmasi Foto */}
      {sesiAktif && fotoDipilih && !sedangMembaca ? (
        <section className="rounded-2xl border border-slate-200 bg-white p-4 shadow-xs space-y-4">
          <div>
            <h3 className="text-base font-bold text-slate-900">
              Periksa Foto Sebelum Dibaca
            </h3>
            <p className="mt-0.5 text-sm text-slate-700">
              Pastikan gambar jelas, tidak buram, dan keempat pojok kertas
              terlihat utuh.
            </p>
          </div>

          {/* Pilihan mode koreksi posisi kertas */}
          <div className="space-y-1.5">
            <p className="text-xs font-bold text-slate-800">
              Cara menyesuaikan posisi kertas:
            </p>
            <div
              className="grid grid-cols-3 gap-1.5"
              role="group"
              aria-label="Pilih cara penyesuaian posisi foto"
            >
              {(
                [
                  { id: 'langsung', label: 'Sudah Lurus (Utuh)' },
                  { id: 'otomatis', label: 'Cari Otomatis' },
                  { id: 'manual', label: 'Atur 4 Sudut' },
                ] as const
              ).map((opsi) => (
                <button
                  key={opsi.id}
                  type="button"
                  aria-pressed={modePosisi === opsi.id}
                  onClick={() => {
                    void handleUbahModePosisi(opsi.id);
                  }}
                  className={`min-h-12 rounded-xl border-2 px-2 py-2 text-xs font-bold transition-colors ${
                    modePosisi === opsi.id
                      ? 'border-blue-900 bg-blue-900 text-white'
                      : 'border-slate-200 bg-white text-slate-800 hover:bg-slate-50'
                  }`}
                >
                  {opsi.label}
                </button>
              ))}
            </div>
            <p className="text-xs text-slate-600">
              {modePosisi === 'langsung'
                ? 'Foto dibaca utuh tanpa pemotongan sudut otomatis — cocok bila foto sudah lurus/pas bingkai.'
                : modePosisi === 'manual'
                  ? 'Geser 4 titik biru tepat ke pojok kertas atau penanda sudut sebelum dibaca.'
                  : 'Aplikasi mencari 4 pojok kertas secara otomatis (cocok jika kertas difoto di atas meja gelap).'}
            </p>
          </div>

          {/* Toggle Auto-Kontras & Mode Peka Pensil 2B */}
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            <div className="flex items-center justify-between gap-2 rounded-xl border border-slate-200 bg-slate-50 px-3 py-2">
              <div className="flex items-center gap-1.5 min-w-0">
                <Sparkles
                  className="h-4 w-4 shrink-0 text-emerald-700"
                  aria-hidden="true"
                />
                <span className="text-xs font-bold text-slate-900">
                  Auto-Kontras
                </span>
              </div>
              <button
                type="button"
                aria-pressed={fotoDipilih.pakaiAutoKontras}
                onClick={() =>
                  setFotoDipilih((prev) =>
                    prev
                      ? { ...prev, pakaiAutoKontras: !prev.pakaiAutoKontras }
                      : null,
                  )
                }
                className={`min-h-12 shrink-0 rounded-xl px-3 py-2 text-xs font-bold transition-colors ${
                  fotoDipilih.pakaiAutoKontras
                    ? 'bg-emerald-700 text-white'
                    : 'border border-slate-300 bg-white text-slate-800'
                }`}
              >
                {fotoDipilih.pakaiAutoKontras ? 'Aktif' : 'Asli'}
              </button>
            </div>

            <div className="flex items-center justify-between gap-2 rounded-xl border border-slate-200 bg-slate-50 px-3 py-2">
              <span className="text-xs font-bold text-slate-900">
                Peka Pensil 2B
              </span>
              <button
                type="button"
                aria-pressed={pengaturan.ambangTerisi < 0.4}
                onClick={() => {
                  const sedangPeka = pengaturan.ambangTerisi < 0.4;
                  void simpanPengaturan(
                    sedangPeka
                      ? { ambangTerisi: 0.45, ambangKosong: 0.2 }
                      : { ambangTerisi: 0.32, ambangKosong: 0.18 },
                  );
                }}
                className={`min-h-12 shrink-0 rounded-xl px-3 py-2 text-xs font-bold transition-colors ${
                  pengaturan.ambangTerisi < 0.4
                    ? 'bg-emerald-700 text-white'
                    : 'border border-slate-300 bg-white text-slate-800'
                }`}
              >
                {pengaturan.ambangTerisi < 0.4 ? 'Aktif' : 'Normal'}
              </button>
            </div>
          </div>

          {modePosisi === 'manual' ? (
            <CornerAdjuster
              fotoUrl={
                fotoDipilih.pakaiAutoKontras
                  ? fotoDipilih.previewKontrasUrl
                  : fotoDipilih.previewAsliUrl
              }
              lebarGambar={fotoDipilih.rgbaAsli.lebar}
              tinggiGambar={fotoDipilih.rgbaAsli.tinggi}
              sudut={fotoDipilih.sudut}
              onChange={(sudutBaru) =>
                setFotoDipilih((prev) =>
                  prev ? { ...prev, sudut: sudutBaru, dariSimulasi: false } : null,
                )
              }
            />
          ) : (
            <img
              src={
                fotoDipilih.pakaiAutoKontras
                  ? fotoDipilih.previewKontrasUrl
                  : fotoDipilih.previewAsliUrl
              }
              alt="Pratinjau foto LJK siswa untuk dikonfirmasi"
              className="block max-h-[55dvh] w-full rounded-xl border border-slate-300 bg-slate-900 object-contain"
            />
          )}

          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
            <button
              type="button"
              onClick={() => {
                setFotoDipilih(null);
                setGalatBaca(null);
              }}
              className="inline-flex min-h-14 items-center justify-center gap-2 rounded-2xl border border-slate-300 bg-slate-100 px-4 py-3 text-base font-bold text-slate-900 hover:bg-slate-200"
            >
              <RotateCcw className="h-5 w-5 shrink-0" aria-hidden="true" />
              <span>Foto Ulang</span>
            </button>

            <button
              type="button"
              onClick={() => {
                void handlePakaiFotoIni();
              }}
              className="inline-flex min-h-14 items-center justify-center gap-2 rounded-2xl bg-blue-900 px-4 py-3 text-base font-bold text-white shadow-sm hover:bg-blue-800 active:bg-blue-950"
            >
              <Check className="h-5 w-5 shrink-0" strokeWidth={2.5} aria-hidden="true" />
              <span>Pakai Foto Ini</span>
            </button>
          </div>
        </section>
      ) : null}

      {/* Tahap Ambil Foto / Unggah dari Galeri */}
      {sesiAktif && !fotoDipilih && !sedangMembaca ? (
        <section className="rounded-2xl border border-slate-200 bg-white p-5 shadow-xs space-y-4">
          <div className="rounded-xl border border-blue-200 bg-blue-50 p-4 text-sm text-blue-950 space-y-1.5">
            <p className="font-bold">Panduan memotret LJK:</p>
            <ul className="list-disc pl-5 space-y-1">
              <li>Kertas rata, tidak terlipat.</li>
              <li>Cahaya merata, tanpa bayangan tangan atau HP.</li>
              <li>Seluruh kertas dan keempat pojok masuk bingkai foto.</li>
            </ul>
          </div>

          <div className="space-y-2.5">
            <button
              type="button"
              onClick={() => setKameraTerbuka(true)}
              className="flex min-h-16 w-full items-center justify-center gap-3 rounded-2xl bg-blue-900 px-5 py-4 text-lg font-bold text-white shadow-sm transition-colors hover:bg-blue-800 active:bg-blue-950"
            >
              <Camera className="h-6 w-6 shrink-0" aria-hidden="true" />
              <span>Buka Kamera Scan (Senter + Panduan)</span>
            </button>

            <button
              type="button"
              onClick={() => inputGaleriRef.current?.click()}
              className="flex min-h-12 w-full items-center justify-center gap-2 rounded-xl border-2 border-blue-900 bg-white px-4 py-3 text-base font-bold text-blue-900 transition-colors hover:bg-blue-50"
            >
              <Upload className="h-5 w-5 shrink-0" aria-hidden="true" />
              <span>Unggah dari Galeri</span>
            </button>

            <button
              type="button"
              onClick={() => {
                void handleBuatSimulasiSiswa();
              }}
              className="flex min-h-12 w-full items-center justify-center rounded-xl border border-slate-300 bg-slate-50 px-4 py-2.5 text-sm font-bold text-slate-800 hover:bg-slate-100"
            >
              Uji Cepat dengan Simulasi Foto LJK Siswa
            </button>

            <input
              ref={inputGaleriRef}
              type="file"
              accept="image/*"
              onChange={(e) => {
                void handlePilihFile(e);
              }}
              className="sr-only"
              aria-label="Unggah foto LJK siswa dari galeri"
            />
          </div>
        </section>
      ) : null}

      <KameraLjkModal
        open={kameraTerbuka}
        template={templateUntukKamera}
        judul={
          sesiAktif
            ? `Scan Kelas ${sesiAktif.namaKelas}`
            : `Scan ${ujian.nama}`
        }
        onTangkap={(hasil) => {
          void handleTangkapKamera(hasil);
        }}
        onTutup={() => setKameraTerbuka(false)}
        onFallbackGaleri={() => inputGaleriRef.current?.click()}
      />
    </div>
  );
}
