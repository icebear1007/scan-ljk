import type {
  HasilScan,
  PengaturanAplikasi,
  SesiScan,
  TemplateLJK,
  Ujian,
} from '../types/ljk.ts';
import {
  ambilPengaturan,
  db,
  normalkanPengaturan,
  simpanPengaturan,
  type KoreksiLJKDatabase,
} from './database.ts';

export const KODE_APLIKASI_CADANGAN = 'koreksi-ljk' as const;
export const VERSI_CADANGAN = 1 as const;

type TemplateTerserialisasi = Omit<TemplateLJK, 'gambarContoh'> & {
  gambarContoh?: string;
};

type UjianTerserialisasi = Omit<Ujian, 'salinanTemplate'> & {
  salinanTemplate: TemplateTerserialisasi;
};

type HasilScanTerserialisasi = Omit<HasilScan, 'fotoLurus'> & {
  fotoLurus?: string;
};

export interface FormatCadanganLJK {
  aplikasi: typeof KODE_APLIKASI_CADANGAN;
  versiCadangan: typeof VERSI_CADANGAN;
  tanggalDibuat: string;
  data: {
    templates: TemplateTerserialisasi[];
    ujians: UjianTerserialisasi[];
    sesiScans?: SesiScan[];
    hasilScans: HasilScanTerserialisasi[];
    pengaturan: PengaturanAplikasi;
  };
}

export interface RingkasanCadangan {
  tanggalDibuat: string;
  jumlahTemplate: number;
  jumlahUjian: number;
  jumlahHasilScan: number;
}

export async function blobKeDataUrl(blob: Blob): Promise<string> {
  const buffer = await blob.arrayBuffer();
  const bytes = new Uint8Array(buffer);
  const ukuranPotongan = 0x8000;
  let biner = '';
  for (let i = 0; i < bytes.length; i += ukuranPotongan) {
    const potongan = bytes.subarray(i, i + ukuranPotongan);
    biner += String.fromCharCode(...potongan);
  }
  const tipe = blob.type || 'application/octet-stream';
  return `data:${tipe};base64,${btoa(biner)}`;
}

export function dataUrlKeBlob(dataUrl: string): Blob {
  const cocok = /^data:([^;,]+)(?:;[^,]*)*;base64,(.*)$/.exec(dataUrl.trim());
  if (!cocok) {
    throw new Error('Format gambar di dalam file cadangan tidak dikenali.');
  }
  const [, tipe, base64] = cocok;
  if (!base64) {
    return new Blob([], { type: tipe });
  }
  const biner = atob(base64);
  const bytes = new Uint8Array(biner.length);
  for (let i = 0; i < biner.length; i++) {
    bytes[i] = biner.charCodeAt(i);
  }
  return new Blob([bytes], { type: tipe });
}

function adalahBlobValid(nilai: unknown): nilai is Blob {
  return (
    typeof Blob !== 'undefined' &&
    nilai instanceof Blob &&
    typeof nilai.arrayBuffer === 'function' &&
    nilai.size > 0
  );
}

async function serialisasiTemplate(
  template: TemplateLJK,
): Promise<TemplateTerserialisasi> {
  const { gambarContoh, ...sisa } = template;
  return {
    ...sisa,
    ...(adalahBlobValid(gambarContoh)
      ? { gambarContoh: await blobKeDataUrl(gambarContoh) }
      : {}),
  };
}

function deserialisasiTemplate(
  template: TemplateTerserialisasi,
): TemplateLJK {
  const { gambarContoh, ...sisa } = template;
  const blobGambar =
    typeof gambarContoh === 'string' && gambarContoh.trim().length > 0
      ? dataUrlKeBlob(gambarContoh)
      : undefined;
  return {
    ...sisa,
    ...(blobGambar && blobGambar.size > 0 ? { gambarContoh: blobGambar } : {}),
  };
}

export async function buatObjekCadangan(
  database: KoreksiLJKDatabase = db,
): Promise<FormatCadanganLJK> {
  const [templatesMentah, ujiansMentah, sesiScans, hasilMentah, pengaturan] =
    await Promise.all([
      database.templates.toArray(),
      database.ujians.toArray(),
      database.sesiScans.toArray(),
      database.hasilScans.toArray(),
      ambilPengaturan(database),
    ]);

  const templates = await Promise.all(templatesMentah.map(serialisasiTemplate));

  const ujians: UjianTerserialisasi[] = await Promise.all(
    ujiansMentah.map(async (ujian) => ({
      ...ujian,
      salinanTemplate: await serialisasiTemplate(ujian.salinanTemplate),
    })),
  );

  const hasilScans: HasilScanTerserialisasi[] = await Promise.all(
    hasilMentah.map(async (hasil) => {
      const { fotoLurus, ...sisa } = hasil;
      return {
        ...sisa,
        ...(adalahBlobValid(fotoLurus)
          ? { fotoLurus: await blobKeDataUrl(fotoLurus) }
          : {}),
      };
    }),
  );

  return {
    aplikasi: KODE_APLIKASI_CADANGAN,
    versiCadangan: VERSI_CADANGAN,
    tanggalDibuat: new Date().toISOString(),
    data: {
      templates,
      ujians,
      sesiScans,
      hasilScans,
      pengaturan,
    },
  };
}

export function bacaDanValidasiCadangan(teksJson: string): {
  cadangan: FormatCadanganLJK;
  ringkasan: RingkasanCadangan;
} {
  let hasilParse: unknown;
  try {
    // Hapus UTF-8 BOM jika file pernah dibuka/disimpan ulang oleh editor
    const bersih = teksJson.replace(/^\uFEFF/, '').trim();
    hasilParse = JSON.parse(bersih);
  } catch {
    throw new Error(
      'File yang dipilih bukan file cadangan yang sah (format tidak terbaca atau file terpotong).',
    );
  }

  if (!hasilParse || typeof hasilParse !== 'object') {
    throw new Error('Isi file cadangan tidak sesuai format aplikasi.');
  }

  const objek = hasilParse as Record<string, unknown>;
  if (objek.aplikasi !== KODE_APLIKASI_CADANGAN) {
    throw new Error(
      'File ini bukan file cadangan dari aplikasi Koreksi LJK.',
    );
  }

  if (objek.versiCadangan !== VERSI_CADANGAN) {
    throw new Error(
      'Versi file cadangan ini tidak didukung oleh versi aplikasi saat ini.',
    );
  }

  const data = objek.data as Record<string, unknown> | undefined;
  if (
    !data ||
    typeof data !== 'object' ||
    !Array.isArray(data.templates) ||
    !Array.isArray(data.ujians) ||
    !Array.isArray(data.hasilScans)
  ) {
    throw new Error('Struktur data di dalam file cadangan tidak lengkap.');
  }

  const cadangan = objek as unknown as FormatCadanganLJK;
  return {
    cadangan,
    ringkasan: {
      tanggalDibuat:
        typeof cadangan.tanggalDibuat === 'string'
          ? cadangan.tanggalDibuat
          : '',
      jumlahTemplate: cadangan.data.templates.length,
      jumlahUjian: cadangan.data.ujians.length,
      jumlahHasilScan: cadangan.data.hasilScans.length,
    },
  };
}

export async function pulihkanDariCadangan(
  cadangan: FormatCadanganLJK,
  database: KoreksiLJKDatabase = db,
): Promise<RingkasanCadangan> {
  // Konversi seluruh gambar sebelum transaksi IndexedDB dibuka agar transaksi tidak terputus
  const templates: TemplateLJK[] = cadangan.data.templates.map(
    deserialisasiTemplate,
  );
  const ujians: Ujian[] = cadangan.data.ujians.map((ujian) => ({
    ...ujian,
    salinanTemplate: deserialisasiTemplate(ujian.salinanTemplate),
  }));
  const hasilScans: HasilScan[] = cadangan.data.hasilScans.map((hasil) => {
    const { fotoLurus, ...sisa } = hasil;
    const blobFoto =
      typeof fotoLurus === 'string' && fotoLurus.trim().length > 0
        ? dataUrlKeBlob(fotoLurus)
        : undefined;
    return {
      ...sisa,
      ...(blobFoto && blobFoto.size > 0 ? { fotoLurus: blobFoto } : {}),
    };
  });
  const sesiScans: SesiScan[] = Array.isArray(cadangan.data.sesiScans)
    ? cadangan.data.sesiScans
    : [];
  const pengaturan = normalkanPengaturan(cadangan.data.pengaturan);

  await database.transaction(
    'rw',
    [
      database.templates,
      database.ujians,
      database.sesiScans,
      database.hasilScans,
      database.pengaturan,
    ],
    async () => {
      await database.templates.clear();
      await database.ujians.clear();
      await database.sesiScans.clear();
      await database.hasilScans.clear();
      await database.pengaturan.clear();

      if (templates.length > 0) {
        await database.templates.bulkPut(templates);
      }
      if (ujians.length > 0) {
        await database.ujians.bulkPut(ujians);
      }
      if (sesiScans.length > 0) {
        await database.sesiScans.bulkPut(sesiScans);
      }
      if (hasilScans.length > 0) {
        await database.hasilScans.bulkPut(hasilScans);
      }
      await database.pengaturan.put(pengaturan);
    },
  );

  return {
    tanggalDibuat: cadangan.tanggalDibuat,
    jumlahTemplate: templates.length,
    jumlahUjian: ujians.length,
    jumlahHasilScan: hasilScans.length,
  };
}

export function buatNamaFileCadangan(tanggal = new Date()): string {
  const tahun = tanggal.getFullYear();
  const bulan = String(tanggal.getMonth() + 1).padStart(2, '0');
  const hari = String(tanggal.getDate()).padStart(2, '0');
  return `Cadangan_KoreksiLJK_${tahun}-${bulan}-${hari}.json`;
}

export async function unduhFileCadangan(
  database: KoreksiLJKDatabase = db,
): Promise<{ namaFile: string; ringkasan: RingkasanCadangan }> {
  const waktuSekarang = new Date();
  await simpanPengaturan(
    { terakhirCadangan: waktuSekarang.toISOString() },
    database,
  );
  const cadangan = await buatObjekCadangan(database);
  const teks = JSON.stringify(cadangan, null, 2);
  const blob = new Blob([teks], { type: 'application/json' });
  const namaFile = buatNamaFileCadangan(waktuSekarang);

  const url = URL.createObjectURL(blob);
  const tautan = document.createElement('a');
  tautan.href = url;
  tautan.download = namaFile;
  document.body.appendChild(tautan);
  tautan.click();
  tautan.remove();
  // Tunda pencabutan object URL agar browser HP sempat menyelesaikan proses unduhan
  if (typeof window !== 'undefined') {
    window.setTimeout(() => URL.revokeObjectURL(url), 10_000);
  } else {
    URL.revokeObjectURL(url);
  }

  return {
    namaFile,
    ringkasan: {
      tanggalDibuat: cadangan.tanggalDibuat,
      jumlahTemplate: cadangan.data.templates.length,
      jumlahUjian: cadangan.data.ujians.length,
      jumlahHasilScan: cadangan.data.hasilScans.length,
    },
  };
}
