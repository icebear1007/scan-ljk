import {
  AlertTriangle,
  Camera,
  Eye,
  EyeOff,
  Flashlight,
  FlashlightOff,
  RotateCw,
  Sparkles,
  Upload,
  X,
} from 'lucide-react';
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { tingkatkanKontrasDokumenRgba } from '../../omr/cvPipeline.ts';
import type { GambarMentahRgba } from '../../omr/types.ts';
import type { TemplateLJK } from '../../types/ljk.ts';

export interface HasilJepretKamera {
  /** Foto yang ditangkap (frame penuh saat mode AI Template, atau dipotong bingkai saat buat template baru). */
  rgbaAsli: GambarMentahRgba;
  /** Foto yang sudah ditingkatkan kontras + normalisasi cahaya. */
  rgbaKontras: GambarMentahRgba;
  /** Apakah auto-kontras diaktifkan saat menjepret. */
  pakaiAutoKontras: boolean;
  /** True jika kamera menangkap frame penuh agar AI meluruskan LJK bebas terhadap contoh template. */
  framePenuh: boolean;
}

interface KameraLjkModalProps {
  open: boolean;
  /** Template aktif (opsional). Jika tersedia, bingkai panduan & ghost layout blok jawaban ditampilkan langsung di kamera. */
  template?: TemplateLJK | null;
  judul?: string;
  onTangkap: (hasil: HasilJepretKamera) => void;
  onTutup: () => void;
  /** Fallback jika browser tidak mengizinkan akses kamera langsung (mis. non-HTTPS). */
  onFallbackGaleri?: () => void;
}

interface ExtendedMediaTrackCapabilities extends MediaTrackCapabilities {
  torch?: boolean;
  focusMode?: string[];
}

interface ExtendedMediaTrackConstraintSet extends MediaTrackConstraintSet {
  torch?: boolean;
  focusMode?: string;
}

export function KameraLjkModal({
  open,
  template,
  judul = 'Kamera Scan LJK',
  onTangkap,
  onTutup,
  onFallbackGaleri,
}: KameraLjkModalProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const wadahVideoRef = useRef<HTMLDivElement>(null);
  const bingkaiRef = useRef<HTMLDivElement>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const judulId = useId();

  // Mode AI Template aktif otomatis bila template sudah memiliki foto contoh
  const pakaiAiTemplate = Boolean(template?.gambarContoh);

  // Flashlight Always-On secara default sesuai permintaan pengguna
  const [senterAktif, setSenterAktif] = useState(true);
  const [senterDidukung, setSenterDidukung] = useState<boolean | null>(null);
  const [autoKontras, setAutoKontras] = useState(true);
  const [tampilkanLayout, setTampilkanLayout] = useState(!pakaiAiTemplate);
  const [orientasiTanpaTemplate, setOrientasiTanpaTemplate] = useState<
    'mendatar' | 'tegak'
  >('mendatar');
  const [sedangMemuat, setSedangMemuat] = useState(false);
  const [sedangJepret, setSedangJepret] = useState(false);
  const [galatKamera, setGalatKamera] = useState<string | null>(null);
  const [ukuranViewport, setUkuranViewport] = useState<{
    lebar: number;
    tinggi: number;
  }>({ lebar: 360, tinggi: 640 });

  // Rasio bingkai panduan: ikuti ukuranStandar template atau A4 saat membuat template baru
  const rasioBingkai = useMemo(() => {
    if (template) {
      return (
        template.ukuranStandar.lebar /
        Math.max(1, template.ukuranStandar.tinggi)
      );
    }
    return orientasiTanpaTemplate === 'mendatar' ? 1414 / 1000 : 1000 / 1414;
  }, [template, orientasiTanpaTemplate]);

  const templateMendatar = rasioBingkai > 1.05;
  const layarTegak = ukuranViewport.tinggi > ukuranViewport.lebar * 1.1;

  // URL pratinjau sangat tipis dari gambarContoh template (jika ada) untuk bantuan posisi
  const [ghostUrl, setGhostUrl] = useState<string | null>(null);
  useEffect(() => {
    const blob = template?.gambarContoh;
    if (!blob) {
      setGhostUrl(null);
      return;
    }
    const url = URL.createObjectURL(blob);
    setGhostUrl(url);
    return () => {
      URL.revokeObjectURL(url);
    };
  }, [template?.gambarContoh]);

  const hentikanKamera = useCallback(() => {
    const stream = streamRef.current;
    if (stream) {
      for (const track of stream.getTracks()) {
        try {
          const caps =
            typeof track.getCapabilities === 'function'
              ? (track.getCapabilities() as ExtendedMediaTrackCapabilities)
              : null;
          if (caps?.torch) {
            void track.applyConstraints({
              advanced: [{ torch: false } as ExtendedMediaTrackConstraintSet],
            });
          }
        } catch {
          // Abaikan jika gagal mematikan senter saat stop
        }
        track.stop();
      }
      streamRef.current = null;
    }
    if (videoRef.current) {
      videoRef.current.srcObject = null;
    }
  }, []);

  const terapkanSenter = useCallback(async (nyala: boolean) => {
    const track = streamRef.current?.getVideoTracks()[0];
    if (!track) return;
    try {
      const caps =
        typeof track.getCapabilities === 'function'
          ? (track.getCapabilities() as ExtendedMediaTrackCapabilities)
          : null;
      if (!caps?.torch) {
        setSenterDidukung(false);
        return;
      }
      await track.applyConstraints({
        advanced: [{ torch: nyala } as ExtendedMediaTrackConstraintSet],
      });
      setSenterDidukung(true);
      setSenterAktif(nyala);
    } catch {
      setSenterDidukung(false);
    }
  }, []);

  const mulaiKamera = useCallback(async () => {
    hentikanKamera();
    setGalatKamera(null);
    setSenterDidukung(null);
    setSedangMemuat(true);

    if (
      typeof navigator === 'undefined' ||
      !navigator.mediaDevices ||
      typeof navigator.mediaDevices.getUserMedia !== 'function'
    ) {
      setSedangMemuat(false);
      setGalatKamera(
        'Kamera langsung tidak tersedia di browser ini (pastikan alamat memakai HTTPS atau localhost). Anda tetap bisa memakai tombol Unggah Galeri di bawah.',
      );
      return;
    }

    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: {
          facingMode: { ideal: 'environment' },
          width: { ideal: 1920 },
          height: { ideal: 1080 },
        },
        audio: false,
      });

      streamRef.current = stream;
      const video = videoRef.current;
      if (video) {
        video.srcObject = stream;
        await video.play();
      }

      const track = stream.getVideoTracks()[0];
      if (track && typeof track.getCapabilities === 'function') {
        const caps = track.getCapabilities() as ExtendedMediaTrackCapabilities;
        const advanced: ExtendedMediaTrackConstraintSet[] = [];

        if (
          Array.isArray(caps.focusMode) &&
          caps.focusMode.includes('continuous')
        ) {
          advanced.push({ focusMode: 'continuous' });
        }

        // Flashlight Always-On: nyalakan senter otomatis begitu kamera aktif
        if (caps.torch) {
          advanced.push({ torch: true });
          setSenterDidukung(true);
          setSenterAktif(true);
        } else {
          setSenterDidukung(false);
        }

        if (advanced.length > 0) {
          try {
            await track.applyConstraints({ advanced });
          } catch {
            // Jika gabungan constraint ditolak perangkat, coba nyalakan torch terpisah
            if (caps.torch) {
              try {
                await track.applyConstraints({
                  advanced: [{ torch: true } as ExtendedMediaTrackConstraintSet],
                });
              } catch {
                setSenterDidukung(false);
              }
            }
          }
        }
      } else {
        setSenterDidukung(false);
      }
    } catch (err) {
      const namaErr = err instanceof Error ? err.name : '';
      if (namaErr === 'NotAllowedError' || namaErr === 'PermissionDeniedError') {
        setGalatKamera(
          'Izin kamera ditolak. Berikan izin kamera di browser HP Anda lalu coba lagi.',
        );
      } else if (namaErr === 'NotFoundError') {
        setGalatKamera('Kamera belakang tidak ditemukan pada perangkat ini.');
      } else {
        setGalatKamera(
          err instanceof Error
            ? `Gagal membuka kamera: ${err.message}`
            : 'Gagal membuka kamera perangkat.',
        );
      }
    } finally {
      setSedangMemuat(false);
    }
  }, [hentikanKamera]);

  // Sinkronkan state `open` dengan native <dialog>.showModal()
  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;

    if (open) {
      if (!dialog.open) {
        dialog.showModal();
      }
      void mulaiKamera();
    } else {
      hentikanKamera();
      if (dialog.open) {
        dialog.close();
      }
    }
  }, [open, mulaiKamera, hentikanKamera]);

  // Pastikan kamera berhenti saat komponen dilepas
  useEffect(() => {
    return () => {
      hentikanKamera();
    };
  }, [hentikanKamera]);

  // Pantau ukuran area viewfinder untuk menghitung ukuran bingkai panduan presisi
  useEffect(() => {
    if (!open) return;
    const perbaruiUkuran = () => {
      const el = wadahVideoRef.current;
      if (el) {
        setUkuranViewport({
          lebar: el.clientWidth || window.innerWidth,
          tinggi: el.clientHeight || window.innerHeight,
        });
      }
    };
    perbaruiUkuran();
    window.addEventListener('resize', perbaruiUkuran);
    const observer =
      typeof ResizeObserver !== 'undefined' && wadahVideoRef.current
        ? new ResizeObserver(perbaruiUkuran)
        : null;
    if (observer && wadahVideoRef.current) {
      observer.observe(wadahVideoRef.current);
    }
    return () => {
      window.removeEventListener('resize', perbaruiUkuran);
      observer?.disconnect();
    };
  }, [open]);

  // Hitung ukuran kotak panduan (maks 92% lebar & 86% tinggi area video) sesuai rasio template
  const ukuranBingkai = useMemo(() => {
    const maksW = Math.max(120, ukuranViewport.lebar * 0.92);
    const maksH = Math.max(120, ukuranViewport.tinggi * 0.86);
    let lebar = maksW;
    let tinggi = lebar / rasioBingkai;
    if (tinggi > maksH) {
      tinggi = maksH;
      lebar = tinggi * rasioBingkai;
    }
    return {
      lebar: Math.round(lebar),
      tinggi: Math.round(tinggi),
    };
  }, [ukuranViewport, rasioBingkai]);

  const handleDialogClose = () => {
    const dialog = dialogRef.current;
    if (dialog) {
      dialog.returnValue = '';
    }
    hentikanKamera();
    onTutup();
  };

  const handleJepret = () => {
    const video = videoRef.current;
    const bingkaiEl = bingkaiRef.current;
    if (!video || !bingkaiEl || video.videoWidth <= 0 || video.videoHeight <= 0) {
      return;
    }

    setSedangJepret(true);
    try {
      const vw = video.videoWidth;
      const vh = video.videoHeight;

      let sx = 0;
      let sy = 0;
      let sw = vw;
      let sh = vh;

      // Saat membuat template baru (belum ada contoh AI), potong mengikuti bingkai panduan.
      // Saat scan memakai template yang sudah punya contoh, tangkap FRAME PENUH agar
      // pengguna bisa memotret santai tanpa harus pas bingkai dan AI merapikan bentuknya otomatis.
      if (!pakaiAiTemplate) {
        const videoRect = video.getBoundingClientRect();
        const guideRect = bingkaiEl.getBoundingClientRect();

        // Hitung kotak tampil video asli di dalam elemen <video class="object-contain">
        const rasioVideo = vw / vh;
        const rasioElem = videoRect.width / Math.max(1, videoRect.height);
        let renderW: number;
        let renderH: number;
        let renderLeft: number;
        let renderTop: number;

        if (rasioVideo > rasioElem) {
          renderW = videoRect.width;
          renderH = videoRect.width / rasioVideo;
          renderLeft = videoRect.left;
          renderTop = videoRect.top + (videoRect.height - renderH) / 2;
        } else {
          renderH = videoRect.height;
          renderW = videoRect.height * rasioVideo;
          renderTop = videoRect.top;
          renderLeft = videoRect.left + (videoRect.width - renderW) / 2;
        }

        // Petakan bingkai panduan dari koordinat layar ke piksel sensor kamera asli
        const skalaX = vw / Math.max(1, renderW);
        const skalaY = vh / Math.max(1, renderH);

        sx = (guideRect.left - renderLeft) * skalaX;
        sy = (guideRect.top - renderTop) * skalaY;
        sw = guideRect.width * skalaX;
        sh = guideRect.height * skalaY;

        const bleedX = sw * 0.025;
        const bleedY = sh * 0.025;
        sx = Math.max(0, Math.round(sx - bleedX));
        sy = Math.max(0, Math.round(sy - bleedY));
        sw = Math.min(vw - sx, Math.round(sw + bleedX * 2));
        sh = Math.min(vh - sy, Math.round(sh + bleedY * 2));

        if (sw < 100 || sh < 100) {
          sx = 0;
          sy = 0;
          sw = vw;
          sh = vh;
        }
      }

      // Skalakan sisi terpanjang maks 1600 px agar tajam namun cepat di HP
      const sisiMaks = 1600;
      const terpanjang = Math.max(sw, sh);
      const faktor = terpanjang > sisiMaks ? sisiMaks / terpanjang : 1;
      const outW = Math.max(1, Math.round(sw * faktor));
      const outH = Math.max(1, Math.round(sh * faktor));

      const kanvas = document.createElement('canvas');
      kanvas.width = outW;
      kanvas.height = outH;
      const ctx = kanvas.getContext('2d');
      if (!ctx) {
        throw new Error('Perangkat tidak dapat menangkap frame kamera.');
      }

      ctx.drawImage(video, sx, sy, sw, sh, 0, 0, outW, outH);
      const imgData = ctx.getImageData(0, 0, outW, outH);
      const rgbaAsli: GambarMentahRgba = {
        lebar: imgData.width,
        tinggi: imgData.height,
        data: imgData.data,
      };
      const rgbaKontras = tingkatkanKontrasDokumenRgba(rgbaAsli);

      hentikanKamera();
      const dialog = dialogRef.current;
      if (dialog?.open) {
        dialog.close('captured');
      }
      onTangkap({
        rgbaAsli,
        rgbaKontras,
        pakaiAutoKontras: autoKontras,
        framePenuh: pakaiAiTemplate,
      });
    } catch (err) {
      setGalatKamera(
        err instanceof Error ? err.message : 'Gagal mengambil foto dari kamera.',
      );
    } finally {
      setSedangJepret(false);
    }
  };

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby={judulId}
      onClose={handleDialogClose}
      className="kamera-dialog"
    >
      {/* Bilah Atas: Judul, Senter Always-On, Auto-Kontras, Tutup */}
      <header className="flex shrink-0 items-center justify-between gap-2 bg-slate-950/90 px-3 py-2.5 text-white border-b border-slate-800">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5">
            <h1 id={judulId} className="truncate text-sm font-bold text-white">
              {judul}
            </h1>
            {pakaiAiTemplate ? (
              <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-emerald-500/20 px-2 py-0.5 text-[10px] font-bold text-emerald-300 border border-emerald-400/40">
                <Sparkles className="h-3 w-3" aria-hidden="true" />
                AI Template
              </span>
            ) : null}
          </div>
          <p className="truncate text-[11px] text-slate-300">
            {pakaiAiTemplate
              ? 'Foto santai tidak perlu pas bingkai — asal seluruh LJK masuk layar, AI merapikan otomatis'
              : senterAktif && senterDidukung !== false
                ? 'Jika pensil 2B mengkilap kena senter, miringkan HP ~10° atau matikan senter'
                : template
                  ? 'Paskan LJK & kotak jawaban pada garis hijau'
                  : 'Paskan keempat tepi kertas di dalam bingkai'}
          </p>
        </div>

        <div className="flex items-center gap-1.5">
          {/* Tombol Senter / Flashlight Always-On */}
          <button
            type="button"
            aria-pressed={senterAktif}
            disabled={senterDidukung === false || Boolean(galatKamera)}
            onClick={() => {
              void terapkanSenter(!senterAktif);
            }}
            title={
              senterDidukung === false
                ? 'Senter tidak didukung browser/kamera ini'
                : senterAktif
                  ? 'Matikan senter'
                  : 'Nyalakan senter'
            }
            className={`inline-flex min-h-12 items-center gap-1 rounded-xl px-3 py-2 text-xs font-bold transition-colors disabled:opacity-40 ${
              senterAktif && senterDidukung !== false
                ? 'bg-amber-400 text-slate-950'
                : 'bg-slate-800 text-slate-200 hover:bg-slate-700'
            }`}
          >
            {senterAktif && senterDidukung !== false ? (
              <Flashlight className="h-4 w-4 shrink-0" aria-hidden="true" />
            ) : (
              <FlashlightOff className="h-4 w-4 shrink-0" aria-hidden="true" />
            )}
            <span className="hidden sm:inline">
              {senterDidukung === false
                ? 'Tanpa Senter'
                : senterAktif
                  ? 'Senter Nyala'
                  : 'Senter Mati'}
            </span>
          </button>

          {/* Toggle Auto-Kontras */}
          <button
            type="button"
            aria-pressed={autoKontras}
            onClick={() => setAutoKontras((v) => !v)}
            className={`inline-flex min-h-12 items-center gap-1 rounded-xl px-3 py-2 text-xs font-bold transition-colors ${
              autoKontras
                ? 'bg-emerald-600 text-white'
                : 'bg-slate-800 text-slate-200 hover:bg-slate-700'
            }`}
          >
            <Sparkles className="h-4 w-4 shrink-0" aria-hidden="true" />
            <span className="hidden sm:inline">Auto-Kontras</span>
          </button>

          {/* Tombol Tutup */}
          <button
            type="button"
            onClick={() => dialogRef.current?.close('cancel')}
            aria-label="Tutup kamera"
            className="inline-flex min-h-12 min-w-12 items-center justify-center rounded-xl bg-slate-800 text-white hover:bg-slate-700"
          >
            <X className="h-5 w-5" aria-hidden="true" />
          </button>
        </div>
      </header>

      {/* Area Viewfinder Kamera + Live Auto-Layout Guide */}
      <div
        ref={wadahVideoRef}
        className="relative flex min-h-0 flex-1 items-center justify-center overflow-hidden bg-black"
      >
        <video
          ref={videoRef}
          autoPlay
          playsInline
          muted
          className="h-full w-full object-contain"
        />

        {/* Overlay Bingkai Panduan & Ghost Layout Template */}
        {!galatKamera ? (
          <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
            <div
              ref={bingkaiRef}
              style={{
                width: `${ukuranBingkai.lebar}px`,
                height: `${ukuranBingkai.tinggi}px`,
                boxShadow: pakaiAiTemplate
                  ? '0 0 0 9999px rgba(2, 6, 23, 0.22)'
                  : '0 0 0 9999px rgba(2, 6, 23, 0.56)',
              }}
              className={`relative rounded-md border-2 ${
                pakaiAiTemplate
                  ? 'border-dashed border-emerald-300/65'
                  : 'border-emerald-400/90'
              }`}
            >
              {/* 4 Siku Pojok Hijau Terang */}
              <span className="absolute -left-0.5 -top-0.5 h-7 w-7 border-l-4 border-t-4 border-emerald-400 rounded-tl-md" />
              <span className="absolute -right-0.5 -top-0.5 h-7 w-7 border-r-4 border-t-4 border-emerald-400 rounded-tr-md" />
              <span className="absolute -bottom-0.5 -left-0.5 h-7 w-7 border-b-4 border-l-4 border-emerald-400 rounded-bl-md" />
              <span className="absolute -bottom-0.5 -right-0.5 h-7 w-7 border-b-4 border-r-4 border-emerald-400 rounded-br-md" />

              {/* Bayangan super-tipis gambar contoh template (jika layout aktif) */}
              {tampilkanLayout && ghostUrl ? (
                <img
                  src={ghostUrl}
                  alt=""
                  aria-hidden="true"
                  className="absolute inset-0 h-full w-full object-fill opacity-20 mix-blend-screen"
                />
              ) : null}

              {/* Auto-Layout SVG: Blok Jawaban & Area Nama dari Template */}
              {template && tampilkanLayout ? (
                <svg
                  viewBox={`0 0 ${template.ukuranStandar.lebar} ${template.ukuranStandar.tinggi}`}
                  preserveAspectRatio="none"
                  aria-hidden="true"
                  className="absolute inset-0 h-full w-full"
                >
                  {/* Kotak & titik bantu untuk tiap blok jawaban */}
                  {template.blokJawaban.map((blok, idx) => {
                    const padX = Math.max(14, blok.radiusBulatan * 2.2);
                    const padY = Math.max(10, blok.radiusBulatan * 1.8);
                    const x0 = Math.max(0, blok.titikBulatanPertama.x - padX);
                    const y0 = Math.max(0, blok.titikBulatanPertama.y - padY);
                    const x1 = Math.min(
                      template.ukuranStandar.lebar,
                      blok.titikBulatanTerakhir.x + padX,
                    );
                    const y1 = Math.min(
                      template.ukuranStandar.tinggi,
                      blok.titikBulatanTerakhir.y + padY,
                    );
                    return (
                      <g key={`guide-blok-${idx}`}>
                        <rect
                          x={x0}
                          y={y0}
                          width={Math.max(4, x1 - x0)}
                          height={Math.max(4, y1 - y0)}
                          rx={6}
                          fill="rgba(16, 185, 129, 0.14)"
                          stroke="#34d399"
                          strokeWidth={3}
                          strokeDasharray="10 6"
                        />
                        <text
                          x={x0 + 6}
                          y={Math.max(18, y0 - 6)}
                          fill="#6ee7b7"
                          fontSize={18}
                          fontWeight="bold"
                        >
                          {blok.nomorAwal}–{blok.nomorAwal + blok.jumlahNomor - 1}
                        </text>
                        <circle
                          cx={blok.titikBulatanPertama.x}
                          cy={blok.titikBulatanPertama.y}
                          r={Math.max(6, blok.radiusBulatan)}
                          fill="rgba(251, 191, 36, 0.65)"
                          stroke="#fef08a"
                          strokeWidth={2}
                        />
                        <circle
                          cx={blok.titikBulatanTerakhir.x}
                          cy={blok.titikBulatanTerakhir.y}
                          r={Math.max(6, blok.radiusBulatan)}
                          fill="rgba(56, 189, 248, 0.65)"
                          stroke="#bae6fd"
                          strokeWidth={2}
                        />
                      </g>
                    );
                  })}

                  {/* Kotak bantu Area Nama jika ada */}
                  {template.blokNama ? (
                    <g>
                      <rect
                        x={Math.max(0, template.blokNama.titikHurufAPertama.x - 10)}
                        y={Math.max(0, template.blokNama.titikHurufAPertama.y - 10)}
                        width={Math.max(
                          10,
                          template.blokNama.titikHurufZTerakhir.x -
                            template.blokNama.titikHurufAPertama.x +
                            20,
                        )}
                        height={Math.max(
                          10,
                          template.blokNama.titikHurufZTerakhir.y -
                            template.blokNama.titikHurufAPertama.y +
                            20,
                        )}
                        rx={6}
                        fill="rgba(168, 85, 247, 0.10)"
                        stroke="#c084fc"
                        strokeWidth={2.5}
                        strokeDasharray="10 6"
                      />
                      <text
                        x={template.blokNama.titikHurufAPertama.x}
                        y={Math.max(18, template.blokNama.titikHurufAPertama.y - 14)}
                        fill="#e9d5ff"
                        fontSize={18}
                        fontWeight="bold"
                      >
                        AREA NAMA
                      </text>
                    </g>
                  ) : null}
                </svg>
              ) : null}

              {/* Garis bantu tengah tipis */}
              <span className="absolute left-1/2 top-1/2 h-5 w-0.5 -translate-x-1/2 -translate-y-1/2 bg-emerald-300/60" />
              <span className="absolute left-1/2 top-1/2 h-0.5 w-5 -translate-x-1/2 -translate-y-1/2 bg-emerald-300/60" />
            </div>
          </div>
        ) : null}

        {/* Petunjuk orientasi jika LJK mendatar tapi HP tegak */}
        {!galatKamera && !sedangMemuat && templateMendatar && layarTegak ? (
          <div className="pointer-events-none absolute top-3 left-1/2 -translate-x-1/2 rounded-full bg-amber-400/95 px-3.5 py-1.5 text-center text-xs font-bold text-slate-950 shadow-md">
            Tips: Miringkan HP mendatar agar bulatan lebih tajam
          </div>
        ) : null}

        {/* Status Memuat Kamera */}
        {sedangMemuat ? (
          <div
            role="status"
            aria-live="polite"
            className="absolute inset-0 flex flex-col items-center justify-center gap-3 bg-slate-950/85 p-6 text-center"
          >
            <progress
              aria-label="Membuka kamera belakang..."
              className="loading-spinner"
            />
            <p className="text-sm font-bold text-white">
              Membuka kamera belakang &amp; menyalakan senter...
            </p>
          </div>
        ) : null}

        {/* Pesan Galat + Fallback */}
        {galatKamera ? (
          <div
            role="alert"
            className="absolute inset-0 flex flex-col items-center justify-center gap-4 bg-slate-950/95 p-6 text-center"
          >
            <AlertTriangle
              className="h-12 w-12 text-amber-400"
              aria-hidden="true"
            />
            <div className="max-w-sm space-y-1.5">
              <h2 className="text-base font-bold text-white">
                Kamera Langsung Belum Dapat Dibuka
              </h2>
              <p className="text-sm text-slate-300">{galatKamera}</p>
            </div>
            <div className="flex w-full max-w-xs flex-col gap-2.5">
              <button
                type="button"
                onClick={() => {
                  void mulaiKamera();
                }}
                className="inline-flex min-h-12 w-full items-center justify-center rounded-xl bg-blue-700 px-4 py-3 text-sm font-bold text-white hover:bg-blue-600"
              >
                Coba Buka Kamera Lagi
              </button>
              {onFallbackGaleri ? (
                <button
                  type="button"
                  onClick={() => {
                    dialogRef.current?.close('fallback');
                    onFallbackGaleri();
                  }}
                  className="inline-flex min-h-12 w-full items-center justify-center gap-2 rounded-xl border border-slate-600 bg-slate-800 px-4 py-3 text-sm font-bold text-white hover:bg-slate-700"
                >
                  <Upload className="h-4 w-4" aria-hidden="true" />
                  <span>Unggah Foto dari Galeri</span>
                </button>
              ) : null}
            </div>
          </div>
        ) : null}
      </div>

      {/* Bilah Bawah: Toggle Panduan/Orientasi + Tombol Jepret Besar */}
      <footer className="flex shrink-0 items-center justify-between gap-3 bg-slate-950/95 px-4 py-3.5 border-t border-slate-800">
        {template ? (
          <button
            type="button"
            aria-pressed={tampilkanLayout}
            onClick={() => setTampilkanLayout((v) => !v)}
            className="inline-flex min-h-12 items-center gap-1.5 rounded-xl border border-slate-700 bg-slate-900 px-3 py-2 text-xs font-bold text-slate-100 hover:bg-slate-800"
          >
            {tampilkanLayout ? (
              <Eye className="h-4 w-4 text-emerald-400" aria-hidden="true" />
            ) : (
              <EyeOff className="h-4 w-4 text-slate-400" aria-hidden="true" />
            )}
            <span>Tata Letak</span>
          </button>
        ) : (
          <button
            type="button"
            onClick={() =>
              setOrientasiTanpaTemplate((v) =>
                v === 'mendatar' ? 'tegak' : 'mendatar',
              )
            }
            className="inline-flex min-h-12 items-center gap-1.5 rounded-xl border border-slate-700 bg-slate-900 px-3 py-2 text-xs font-bold text-slate-100 hover:bg-slate-800"
          >
            <RotateCw className="h-4 w-4 text-emerald-400" aria-hidden="true" />
            <span>
              {orientasiTanpaTemplate === 'mendatar' ? 'Mendatar' : 'Tegak'}
            </span>
          </button>
        )}

        <button
          type="button"
          autoFocus
          disabled={sedangMemuat || sedangJepret || Boolean(galatKamera)}
          onClick={handleJepret}
          aria-label="Jepret foto LJK"
          className="inline-flex min-h-16 min-w-40 items-center justify-center gap-2 rounded-full bg-emerald-500 px-6 py-3.5 text-base font-extrabold text-slate-950 shadow-lg transition-transform hover:bg-emerald-400 active:scale-95 disabled:opacity-45"
        >
          <Camera className="h-6 w-6 shrink-0" strokeWidth={2.5} aria-hidden="true" />
          <span>{sedangJepret ? 'Memproses...' : 'Jepret'}</span>
        </button>

        {onFallbackGaleri ? (
          <button
            type="button"
            onClick={() => {
              dialogRef.current?.close('fallback');
              onFallbackGaleri();
            }}
            className="inline-flex min-h-12 items-center gap-1.5 rounded-xl border border-slate-700 bg-slate-900 px-3 py-2 text-xs font-bold text-slate-100 hover:bg-slate-800"
          >
            <Upload className="h-4 w-4" aria-hidden="true" />
            <span>Galeri</span>
          </button>
        ) : (
          <div className="w-16" aria-hidden="true" />
        )}
      </footer>
    </dialog>
  );
}
