-- Skema Database Online Supabase untuk Aplikasi Scan Koreksi LJK
-- Hanya menyimpan Template LJK (termasuk gambar contoh ringkas) dan Data Ujian.
-- Hasil scan per kelas & foto LJK siswa TIDAK disimpan di server (100% lokal di perangkat).
--
-- Cara pakai:
-- 1. Buka Supabase Dashboard -> SQL Editor -> New query
-- 2. Tempel seluruh isi file ini lalu klik Run

create table if not exists public.ljk_templates (
  id text primary key,
  nama text not null,
  jumlah_soal integer not null,
  jumlah_pilihan integer not null,
  ukuran_standar jsonb not null,
  jenis_penanda text not null,
  blok_jawaban jsonb not null,
  blok_nama jsonb,
  blok_identitas jsonb,
  gambar_contoh_base64 text,
  tanggal_dibuat timestamptz not null,
  tanggal_diubah timestamptz not null,
  dihapus_pada timestamptz
);

create index if not exists idx_ljk_templates_tanggal_diubah
  on public.ljk_templates (tanggal_diubah desc);

create table if not exists public.ljk_ujians (
  id text primary key,
  nama text not null,
  kelas text not null,
  id_template text not null,
  salinan_template jsonb not null,
  kunci_jawaban jsonb not null,
  tanggal_dibuat timestamptz not null,
  tanggal_diubah timestamptz not null,
  dihapus_pada timestamptz
);

create index if not exists idx_ljk_ujians_tanggal_dibuat
  on public.ljk_ujians (tanggal_dibuat desc);

-- Aktifkan RLS dengan kebijakan terbuka untuk mode tanpa login (ruang data bersama)
alter table public.ljk_templates enable row level security;
alter table public.ljk_ujians enable row level security;

drop policy if exists "akses_publik_ljk_templates" on public.ljk_templates;
create policy "akses_publik_ljk_templates"
  on public.ljk_templates
  for all
  to anon, authenticated
  using (true)
  with check (true);

drop policy if exists "akses_publik_ljk_ujians" on public.ljk_ujians;
create policy "akses_publik_ljk_ujians"
  on public.ljk_ujians
  for all
  to anon, authenticated
  using (true)
  with check (true);
