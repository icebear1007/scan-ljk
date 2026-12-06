import { useCallback, useEffect, useState } from 'react';
import {
  ambilKonfigurasiSupabase,
  ambilWaktuSinkronTerakhir,
  sinkronkanDenganCloud,
  type HasilSinkronisasiCloud,
} from '../db/cloudSync.ts';

export interface StatusCloudSync {
  terkonfigurasi: boolean;
  sedangSinkron: boolean;
  terakhirSinkron: string | null;
  galatSinkron: string | null;
  sinkronkanSekarang: () => Promise<HasilSinkronisasiCloud | null>;
  segarkanKonfigurasi: () => void;
}

export function useCloudSync(isOffline: boolean): StatusCloudSync {
  const [terkonfigurasi, setTerkonfigurasi] = useState<boolean>(() =>
    Boolean(ambilKonfigurasiSupabase()),
  );
  const [sedangSinkron, setSedangSinkron] = useState(false);
  const [terakhirSinkron, setTerakhirSinkron] = useState<string | null>(() =>
    ambilWaktuSinkronTerakhir(),
  );
  const [galatSinkron, setGalatSinkron] = useState<string | null>(null);

  const segarkanKonfigurasi = useCallback(() => {
    setTerkonfigurasi(Boolean(ambilKonfigurasiSupabase()));
    setTerakhirSinkron(ambilWaktuSinkronTerakhir());
    setGalatSinkron(null);
  }, []);

  const sinkronkanSekarang =
    useCallback(async (): Promise<HasilSinkronisasiCloud | null> => {
      if (!ambilKonfigurasiSupabase()) {
        setTerkonfigurasi(false);
        return null;
      }
      setTerkonfigurasi(true);
      setSedangSinkron(true);
      setGalatSinkron(null);
      try {
        const hasil = await sinkronkanDenganCloud();
        setTerakhirSinkron(hasil.waktuSinkron);
        return hasil;
      } catch (err) {
        setGalatSinkron(
          err instanceof Error
            ? err.message
            : 'Gagal menyinkronkan data dengan Supabase.',
        );
        return null;
      } finally {
        setSedangSinkron(false);
      }
    }, []);

  // Sinkron otomatis saat aplikasi dibuka (jika online & Supabase aktif) atau saat kembali online
  useEffect(() => {
    if (!terkonfigurasi || isOffline) return;
    void sinkronkanSekarang();
  }, [terkonfigurasi, isOffline, sinkronkanSekarang]);

  return {
    terkonfigurasi,
    sedangSinkron,
    terakhirSinkron,
    galatSinkron,
    sinkronkanSekarang,
    segarkanKonfigurasi,
  };
}
