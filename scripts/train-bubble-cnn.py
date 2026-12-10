"""
Melatih model AI offline Tiny-CNN (`LjkBubbleNet`) untuk klasifikasi bulatan LJK:
- Kelas 0: `kosong` (termasuk bulatan cetak biru/hitam kosong, derau kamera, & senggolan lingkaran tetangga)
- Kelas 1: `terisi` (dilingkari pulpen hitam/biru tipis/tebal/lonjong/geser, pensil 2B, dihitamkan, disilang X, dicentang)
- Kelas 2: `ragu` (bekas hapus samar di inti, coretan pensil sangat tipis/setengah terhapus)

Input tensor:  `patches` -> float32 [B, 3, 32, 32]
  - Channel 0: `ink_norm`  (kegelapan pada kanal tinta adaptif bebas warna cetakan formulir)
  - Channel 1: `gray_norm` (kegelapan keabuan asli sehingga bentuk bulatan cetakan tetap terlihat AI)
  - Channel 2: `row_diff`  (selisih piksel-per-piksel terhadap dasar baris: 0.5 + 0.5 * (ink_norm - dasar_baris))

Output tensor: `logits`  -> float32 [B, 3]  ([kosong, terisi, ragu])

Hasil diekspor ke `public/models/bubble-classifier.onnx` (~230 KB, 100% offline di onnxruntime-web).
"""

from __future__ import annotations

import math
import os
import random
import time
from pathlib import Path

import numpy as np
import onnx
import onnxruntime as ort
from PIL import Image, ImageDraw, ImageFilter, ImageFont
import torch
import torch.nn as nn
from torch.utils.data import DataLoader, TensorDataset

SEED = 20261210
random.seed(SEED)
np.random.seed(SEED)
torch.manual_seed(SEED)

PATCH_RENDER = 48
PATCH_OUT = 32
HURUF_PILIHAN = ["A", "B", "C", "D", "E"]


def buat_channel_tinta_numpy(rgb: np.ndarray, warna_formulir: str) -> tuple[np.ndarray, np.ndarray]:
    """Meniru persis `buatChannelTintaAdaptif` di `src/omr/cvPipeline.ts`."""
    r = rgb[..., 0].astype(np.float32)
    g = rgb[..., 1].astype(np.float32)
    b = rgb[..., 2].astype(np.float32)
    gray = 0.299 * r + 0.587 * g + 0.114 * b

    if warna_formulir == "hitam":
        return gray, gray

    min_c = np.minimum(np.minimum(r, g), b)
    if warna_formulir == "biru-cyan":
        kanal_drop = np.maximum(b, g)
        pulpen_gelap = ((min_c < 65) & (gray < 120)) | (
            (min_c < 95) & (gray < 142) & ((g < 138) | ((b - g) >= 28))
        )
    elif warna_formulir == "merah-oranye":
        kanal_drop = r
        pulpen_gelap = (min_c < 65) & (gray < 115)
    else:
        kanal_drop = g
        pulpen_gelap = (min_c < 65) & (gray < 115)

    out = np.where(pulpen_gelap, np.minimum(kanal_drop, gray * 0.92 + 8.0), kanal_drop)
    return out, gray


def warna_cetak_formulir(warna_formulir: str, rng: random.Random) -> tuple[int, int, int]:
    if warna_formulir == "biru-cyan":
        # Mencakup formulir biru muda hingga biru sedang-pekat (seperti LJK cetak/hasil auto-kontras)
        r = rng.randint(78, 152)
        g = rng.randint(max(r + 24, 130), 205)
        b = rng.randint(max(g + 8, 155), 228)
        return (r, g, b)
    if warna_formulir == "merah-oranye":
        r = rng.randint(185, 228)
        g = rng.randint(115, 165)
        b = rng.randint(105, 155)
        return (r, g, b)
    if warna_formulir == "hijau":
        g = rng.randint(165, 210)
        r = rng.randint(105, g - 25)
        b = rng.randint(110, g - 20)
        return (r, g, b)
    v = rng.randint(75, 145)
    return (v, v, v)


def warna_tinta_siswa(gaya_alat: str, rng: random.Random) -> tuple[int, int, int]:
    if gaya_alat == "pulpen-hitam":
        v = rng.randint(18, 68)
        return (v, v + rng.randint(0, 6), v + rng.randint(0, 12))
    if gaya_alat == "pulpen-biru":
        # Mencakup pulpen biru tua hingga biru terang kena lampu/senter
        r = rng.randint(20, 88)
        g = rng.randint(max(r + 5, 32), 124)
        b = rng.randint(max(g + 35, 115), 215)
        return (r, g, b)
    if gaya_alat == "pensil-2b-gelap":
        v = rng.randint(62, 128)
        return (v, v + rng.randint(-2, 4), v + rng.randint(0, 8))
    # pensil-2b-silau (mengkilap kena senter/lampu)
    v = rng.randint(132, 184)
    return (v, v + rng.randint(-2, 4), v + rng.randint(0, 8))


def gambar_lingkaran_tangan(
    draw: ImageDraw.ImageDraw,
    cx: float,
    cy: float,
    rx: float,
    ry: float,
    warna: tuple[int, int, int],
    tebal: int,
    rng: random.Random,
    sudut_mulai: float = 0.0,
    busur_derajat: float = 360.0,
) -> None:
    langkah = max(18, int(busur_derajat / 10))
    wobble_amp = rng.uniform(0.4, 2.0)
    wobble_freq = rng.uniform(2.0, 4.5)
    wobble_phase = rng.uniform(0, math.tau)
    rot = rng.uniform(-0.35, 0.35)
    cos_r, sin_r = math.cos(rot), math.sin(rot)

    pts: list[tuple[float, float]] = []
    for k in range(langkah + 1):
        t = k / langkah
        theta = math.radians(sudut_mulai + t * busur_derajat)
        w = 1.0 + (wobble_amp / max(rx, 4.0)) * math.sin(theta * wobble_freq + wobble_phase)
        lx = rx * w * math.cos(theta)
        ly = ry * w * math.sin(theta)
        px = cx + lx * cos_r - ly * sin_r
        py = cy + lx * sin_r + ly * cos_r
        pts.append((px, py))

    for i in range(len(pts) - 1):
        draw.line([pts[i], pts[i + 1]], fill=warna, width=tebal)


def render_satu_patch(
    huruf: str,
    kelas: int,
    warna_formulir: str,
    kertas_rgb: tuple[int, int, int],
    cetak_rgb: tuple[int, int, int],
    r_cetak: float,
    tebal_cetak: int,
    rng: random.Random,
    font: ImageFont.ImageFont,
    senggol_tetangga: bool = False,
) -> np.ndarray:
    img = Image.new("RGB", (PATCH_RENDER, PATCH_RENDER), kertas_rgb)
    draw = ImageDraw.Draw(img)

    # Sedikit variasi offset grid template (±2.5 px)
    cx = PATCH_RENDER * 0.5 + rng.uniform(-2.6, 2.6)
    cy = PATCH_RENDER * 0.5 + rng.uniform(-2.6, 2.6)

    # 1. Cetak bulatan & huruf formulir (lingkaran atau oval seperti LJK asli)
    bentuk_oval = rng.random() < 0.35
    rx_c = r_cetak * (rng.uniform(0.88, 1.12) if bentuk_oval else 1.0)
    ry_c = r_cetak * (rng.uniform(0.88, 1.12) if bentuk_oval else 1.0)
    draw.ellipse(
        [cx - rx_c, cy - ry_c, cx + rx_c, cy + ry_c],
        outline=cetak_rgb,
        width=tebal_cetak,
    )
    if rng.random() < 0.88:
        draw.text((cx - 3.5, cy - 5.5), huruf, fill=cetak_rgb, font=font)

    # 2. Terapkan tanda sesuai kelas
    if kelas == 0:
        # KOSONG — kadang ada senggolan tepi lingkaran pilihan sebelah atau bintik kecil
        if senggol_tetangga or rng.random() < 0.28:
            sisi = rng.choice(["kiri", "kanan", "atas", "bawah"])
            alat = rng.choice(["pulpen-hitam", "pulpen-biru", "pensil-2b-gelap"])
            w_tet = warna_tinta_siswa(alat, rng)
            t_tet = rng.randint(1, 3)
            r_tet = rng.uniform(11.0, 15.5)
            if sisi == "kiri":
                tx, ty = rng.uniform(-10.0, -3.5), cy + rng.uniform(-6.0, 6.0)
            elif sisi == "kanan":
                tx, ty = PATCH_RENDER + rng.uniform(3.5, 10.0), cy + rng.uniform(-6.0, 6.0)
            elif sisi == "atas":
                tx, ty = cx + rng.uniform(-6.0, 6.0), rng.uniform(-10.0, -3.5)
            else:
                tx, ty = cx + rng.uniform(-6.0, 6.0), PATCH_RENDER + rng.uniform(3.5, 10.0)
            gambar_lingkaran_tangan(draw, tx, ty, r_tet, r_tet * rng.uniform(0.85, 1.15), w_tet, t_tet, rng)
        elif rng.random() < 0.12:
            # Bintik debu/tinta sangat kecil (1-2 px)
            dx = rng.randint(4, PATCH_RENDER - 5)
            dy = rng.randint(4, PATCH_RENDER - 5)
            v = rng.randint(70, 150)
            draw.rectangle([dx, dy, dx + 1, dy + 1], fill=(v, v, v))

    elif kelas == 1:
        # TERISI — fokus kuat pada DILINGKARI (58%), DIHITAMKAN (24%), DISILANG/CENTANG (18%)
        p_gaya = rng.random()
        alat = rng.choices(
            ["pulpen-hitam", "pulpen-biru", "pensil-2b-gelap", "pensil-2b-silau"],
            weights=[0.36, 0.28, 0.22, 0.14],
        )[0]
        w_tinta = warna_tinta_siswa(alat, rng)

        if p_gaya < 0.58:
            # DILINGKARI: lingkaran tipis/sedang/tebal, lonjong, agak geser, penuh/dobel/sedikit terbuka
            ox = cx + rng.uniform(-4.5, 4.5)
            oy = cy + rng.uniform(-4.5, 4.5)
            rx = r_cetak * rng.uniform(0.95, 1.55)
            ry = r_cetak * rng.uniform(0.92, 1.50)
            tebal = rng.choices([1, 2, 3, 4], weights=[0.24, 0.42, 0.24, 0.10])[0]
            # 72% penuh/dobel (340..500 deg), 28% lingkaran agak terbuka (245..335 deg)
            busur = rng.uniform(340.0, 500.0) if rng.random() < 0.72 else rng.uniform(245.0, 335.0)
            mulai = rng.uniform(0.0, 360.0)
            gambar_lingkaran_tangan(draw, ox, oy, rx, ry, w_tinta, tebal, rng, mulai, busur)
        elif p_gaya < 0.82:
            # DIHITAMKAN: bulat penuh, coretan acak dalam bulatan, atau pensil 2B mengkilap ber-hotspot
            ox = cx + rng.uniform(-2.5, 2.5)
            oy = cy + rng.uniform(-2.5, 2.5)
            rf = r_cetak * rng.uniform(0.82, 1.12)
            draw.ellipse([ox - rf, oy - rf, ox + rf, oy + rf], fill=w_tinta)
            # Simulasi kilau/hotspot lampu di tengah pensil 2B
            if alat == "pensil-2b-silau" or rng.random() < 0.25:
                glare_v = min(230, int(w_tinta[0]) + rng.randint(25, 65))
                rg = rf * rng.uniform(0.25, 0.52)
                gx = ox + rng.uniform(-2.0, 2.0)
                gy = oy + rng.uniform(-2.0, 2.0)
                draw.ellipse(
                    [gx - rg, gy - rg, gx + rg, gy + rg],
                    fill=(glare_v, glare_v, min(235, glare_v + 4)),
                )
        else:
            # DISILANG (X), GARIS MIRING (/), ATAU CENTANG (✓)
            tebal = rng.choices([2, 3, 4], weights=[0.45, 0.40, 0.15])[0]
            span = r_cetak * rng.uniform(0.95, 1.38)
            sub = rng.random()
            if sub < 0.65:
                # Silang X
                draw.line(
                    [(cx - span, cy - span + rng.uniform(-2, 2)), (cx + span, cy + span + rng.uniform(-2, 2))],
                    fill=w_tinta,
                    width=tebal,
                )
                draw.line(
                    [(cx + span, cy - span + rng.uniform(-2, 2)), (cx - span, cy + span + rng.uniform(-2, 2))],
                    fill=w_tinta,
                    width=tebal,
                )
            elif sub < 0.85:
                # Centang ✓
                draw.line(
                    [(cx - span * 0.85, cy + span * 0.05), (cx - span * 0.15, cy + span * 0.85)],
                    fill=w_tinta,
                    width=tebal,
                )
                draw.line(
                    [(cx - span * 0.15, cy + span * 0.85), (cx + span * 1.05, cy - span * 0.85)],
                    fill=w_tinta,
                    width=tebal,
                )
            else:
                # Coret diagonal tegas
                draw.line(
                    [(cx - span, cy + span), (cx + span, cy - span)],
                    fill=w_tinta,
                    width=tebal + 1,
                )

    else:
        # RAGU (kelas 2): bekas hapus samar di dalam inti atau arsiran pensil super tipis/setengah terhapus
        sub = rng.random()
        v_samar = int(kertas_rgb[0] - rng.uniform(26, 62))
        v_samar = max(125, min(225, v_samar))
        w_samar = (v_samar, v_samar, min(230, v_samar + 3))
        if sub < 0.65:
            # Bekas hapus buram di inti
            rf = r_cetak * rng.uniform(0.55, 0.95)
            ox = cx + rng.uniform(-2.0, 2.0)
            oy = cy + rng.uniform(-2.0, 2.0)
            draw.ellipse([ox - rf, oy - rf, ox + rf, oy + rf], fill=w_samar)
            img = img.filter(ImageFilter.GaussianBlur(radius=rng.uniform(1.0, 2.0)))
        else:
            # Goresan pensil ragu / titik tebal kecil / seperempat busur samar
            gambar_lingkaran_tangan(
                draw,
                cx + rng.uniform(-3, 3),
                cy + rng.uniform(-3, 3),
                r_cetak * rng.uniform(0.8, 1.15),
                r_cetak * rng.uniform(0.8, 1.15),
                w_samar,
                rng.randint(1, 2),
                rng,
                rng.uniform(0, 360),
                rng.uniform(80, 155),
            )

    # 3. Simulasi efek kamera HP (termasuk 25% bersih/tajam seperti hasil auto-kontras dokumen)
    bersih = rng.random() < 0.25
    if not bersih and rng.random() < 0.65:
        img = img.filter(ImageFilter.GaussianBlur(radius=rng.uniform(0.3, 1.05)))

    arr = np.asarray(img, dtype=np.float32)

    # Gradien bayangan halus melintasi patch
    if not bersih and rng.random() < 0.7:
        gx = np.linspace(-1.0, 1.0, PATCH_RENDER, dtype=np.float32)
        gy = np.linspace(-1.0, 1.0, PATCH_RENDER, dtype=np.float32)
        grad = gx[None, :] * rng.uniform(-14.0, 14.0) + gy[:, None] * rng.uniform(-14.0, 14.0)
        arr = arr + grad[..., None]

    # Derau sensor kamera (0..0.8 untuk gambar bersih/auto-kontras, 1.5..6.5 untuk kamera mentah)
    noise_std = rng.uniform(0.0, 0.8) if bersih else rng.uniform(1.5, 6.5)
    if noise_std > 0.05:
        arr = arr + np.random.normal(0.0, noise_std, size=arr.shape).astype(np.float32)
    return np.clip(arr, 0.0, 255.0).astype(np.uint8)


def buat_dataset(jumlah_baris: int, seed_offset: int) -> tuple[np.ndarray, np.ndarray]:
    rng = random.Random(SEED + seed_offset)
    font = ImageFont.load_default()

    daftar_x: list[np.ndarray] = []
    daftar_y: list[int] = []

    for _ in range(jumlah_baris):
        n_pil = rng.choice([4, 4, 4, 5])
        # Fokus tinggi pada LJK biru (68%) sesuai kebutuhan pengguna, tetap latih B&W/merah/hijau
        warna_formulir = rng.choices(
            ["biru-cyan", "hitam", "merah-oranye", "hijau"],
            weights=[0.68, 0.20, 0.08, 0.04],
        )[0]
        base_kertas = rng.randint(196, 250)
        kertas_rgb = (
            max(175, min(255, base_kertas + rng.randint(-6, 6))),
            max(175, min(255, base_kertas + rng.randint(-5, 6))),
            max(175, min(255, base_kertas + rng.randint(-6, 8))),
        )
        cetak_rgb = warna_cetak_formulir(warna_formulir, rng)
        r_cetak = rng.uniform(7.5, 14.2)
        tebal_cetak = rng.choices([1, 2, 3], weights=[0.30, 0.45, 0.25])[0]

        # Pola baris: 62% 1 jawaban, 14% semua kosong, 12% 1 jawaban + 1 ragu, 7% 1 ragu saja, 5% 2 jawaban (ganda)
        p_pola = rng.random()
        kelas_baris = [0] * n_pil
        if p_pola < 0.62:
            kelas_baris[rng.randrange(n_pil)] = 1
        elif p_pola < 0.76:
            pass  # semua kosong
        elif p_pola < 0.88:
            i1, i2 = rng.sample(range(n_pil), 2)
            kelas_baris[i1] = 1
            kelas_baris[i2] = 2
        elif p_pola < 0.95:
            kelas_baris[rng.randrange(n_pil)] = 2
        else:
            i1, i2 = rng.sample(range(n_pil), 2)
            kelas_baris[i1] = 1
            kelas_baris[i2] = 1

        # Render semua patch di baris ini pada ukuran 32x32
        ink_list: list[np.ndarray] = []
        gray_list: list[np.ndarray] = []

        for idx_p in range(n_pil):
            senggol = (
                kelas_baris[idx_p] == 0
                and ((idx_p > 0 and kelas_baris[idx_p - 1] == 1) or (idx_p + 1 < n_pil and kelas_baris[idx_p + 1] == 1))
                and rng.random() < 0.35
            )
            rgb48 = render_satu_patch(
                HURUF_PILIHAN[idx_p],
                kelas_baris[idx_p],
                warna_formulir,
                kertas_rgb,
                cetak_rgb,
                r_cetak,
                tebal_cetak,
                rng,
                font,
                senggol_tetangga=senggol,
            )
            # Resize bilinear ke 32x32 (persis seperti runtime TypeScript)
            rgb32 = np.asarray(
                Image.fromarray(rgb48).resize((PATCH_OUT, PATCH_OUT), Image.Resampling.BILINEAR),
                dtype=np.float32,
            )
            ch_tinta, ch_gray = buat_channel_tinta_numpy(rgb32, warna_formulir)

            latar_tinta = float(np.percentile(ch_tinta, 85))
            rentang_tinta = max(48.0, latar_tinta * 0.65)
            sel_tinta = latar_tinta - ch_tinta
            ink_norm = np.where(sel_tinta > 12.0, np.clip(sel_tinta / rentang_tinta, 0.0, 1.0), 0.0).astype(np.float32)

            latar_gray = float(np.percentile(ch_gray, 85))
            rentang_gray = max(48.0, latar_gray * 0.65)
            sel_gray = latar_gray - ch_gray
            gray_norm = np.where(sel_gray > 12.0, np.clip(sel_gray / rentang_gray, 0.0, 1.0), 0.0).astype(np.float32)

            ink_list.append(ink_norm)
            gray_list.append(gray_norm)

        # Channel 2: kelebihan gelap positif terhadap dasar baris (0.00 pada bulatan kosong,
        # menyala tajam 0.4..1.0 HANYA pada coretan/lingkaran asli siswa tanpa terpengaruh tebal cetakan)
        ink_stack = np.stack(ink_list, axis=0)  # [n_pil, 32, 32]
        ink_sorted = np.sort(ink_stack, axis=0)
        dasar_baris_px = ink_sorted[1] if n_pil >= 2 else ink_sorted[0]

        for idx_p in range(n_pil):
            ch0 = ink_list[idx_p]
            ch1 = gray_list[idx_p]
            ch2 = np.clip((ch0 - dasar_baris_px) * 1.35, 0.0, 1.0).astype(np.float32)
            patch3 = np.stack([ch0, ch1, ch2], axis=0)  # [3, 32, 32]
            daftar_x.append(patch3)
            daftar_y.append(kelas_baris[idx_p])

    return np.stack(daftar_x, axis=0), np.array(daftar_y, dtype=np.int64)


class LjkBubbleNet(nn.Module):
    def __init__(self) -> None:
        super().__init__()
        self.features = nn.Sequential(
            nn.Conv2d(3, 16, kernel_size=3, stride=2, padding=1, bias=False),
            nn.BatchNorm2d(16),
            nn.ReLU(inplace=True),
            nn.Conv2d(16, 32, kernel_size=3, stride=2, padding=1, bias=False),
            nn.BatchNorm2d(32),
            nn.ReLU(inplace=True),
            nn.Conv2d(32, 48, kernel_size=3, stride=2, padding=1, bias=False),
            nn.BatchNorm2d(48),
            nn.ReLU(inplace=True),
            nn.Conv2d(48, 64, kernel_size=3, stride=1, padding=1, bias=False),
            nn.BatchNorm2d(64),
            nn.ReLU(inplace=True),
        )
        self.head = nn.Sequential(
            nn.Dropout(0.15),
            nn.Linear(128, 48),
            nn.ReLU(inplace=True),
            nn.Linear(48, 3),
        )

    def forward(self, x: torch.Tensor) -> torch.Tensor:
        f = self.features(x)  # [B, 64, 4, 4]
        avg_p = f.mean(dim=(2, 3))
        max_p = f.amax(dim=(2, 3))
        feat = torch.cat([avg_p, max_p], dim=1)  # [B, 128]
        return self.head(feat)


def main() -> None:
    t0 = time.time()
    print("Membuat dataset sintetis realistis LJK (latih: 7.500 baris ~32k patch, validasi: 1.500 baris ~6.4k patch)...")
    x_train, y_train = buat_dataset(7500, seed_offset=0)
    x_val, y_val = buat_dataset(1500, seed_offset=99999)

    counts = np.bincount(y_train, minlength=3)
    print(f"Dataset selesai dalam {time.time() - t0:.1f}s | Train={len(y_train)} (kosong={counts[0]}, terisi={counts[1]}, ragu={counts[2]}), Val={len(y_val)}")

    # Bobot akar kuadrat agar kelas `terisi` & `ragu` seimbang tanpa membuat bulatan kosong
    # bocor ke probabilitas `ragu` yang terlalu tinggi.
    total = float(counts.sum())
    weights = torch.tensor([math.sqrt(total / (3.0 * max(1, c))) for c in counts], dtype=torch.float32)

    train_loader = DataLoader(
        TensorDataset(torch.from_numpy(x_train), torch.from_numpy(y_train)),
        batch_size=128,
        shuffle=True,
    )
    val_loader = DataLoader(
        TensorDataset(torch.from_numpy(x_val), torch.from_numpy(y_val)),
        batch_size=256,
        shuffle=False,
    )

    model = LjkBubbleNet()
    criterion = nn.CrossEntropyLoss(weight=weights, label_smoothing=0.03)
    optimizer = torch.optim.AdamW(model.parameters(), lr=2.5e-3, weight_decay=1e-4)
    epochs = 14
    scheduler = torch.optim.lr_scheduler.CosineAnnealingLR(optimizer, T_max=epochs)

    best_acc = 0.0
    best_state = None

    for ep in range(1, epochs + 1):
        model.train()
        loss_sum = 0.0
        for bx, by in train_loader:
            optimizer.zero_grad(set_to_none=True)
            out = model(bx)
            loss = criterion(out, by)
            loss.backward()
            optimizer.step()
            loss_sum += loss.item() * len(by)
        scheduler.step()

        model.eval()
        benar = 0
        per_kelas_benar = [0, 0, 0]
        per_kelas_total = [0, 0, 0]
        with torch.no_grad():
            for bx, by in val_loader:
                pred = model(bx).argmax(dim=1)
                benar += int((pred == by).sum().item())
                for k in range(3):
                    mask = by == k
                    per_kelas_total[k] += int(mask.sum().item())
                    per_kelas_benar[k] += int(((pred == by) & mask).sum().item())

        acc = benar / len(y_val)
        acc_k = [per_kelas_benar[k] / max(1, per_kelas_total[k]) for k in range(3)]
        print(
            f"Epoch {ep:02d}/{epochs} | loss={loss_sum/len(y_train):.4f} | val_acc={acc*100:.2f}% "
            f"(kosong={acc_k[0]*100:.1f}%, terisi={acc_k[1]*100:.1f}%, ragu={acc_k[2]*100:.1f}%)"
        )
        if acc > best_acc:
            best_acc = acc
            best_state = {k: v.detach().cpu().clone() for k, v in model.state_dict().items()}

    assert best_state is not None
    model.load_state_dict(best_state)
    model.eval()

    out_path = Path("public/models/bubble-classifier.onnx")
    out_path.parent.mkdir(parents=True, exist_ok=True)
    dummy = torch.randn(4, 3, PATCH_OUT, PATCH_OUT, dtype=torch.float32)

    torch.onnx.export(
        model,
        dummy,
        str(out_path),
        input_names=["patches"],
        output_names=["logits"],
        dynamic_axes={"patches": {0: "batch"}, "logits": {0: "batch"}},
        opset_version=17,
        do_constant_folding=True,
        dynamo=False,
    )

    # Pastikan semua tensor tersimpan inline dalam 1 berkas .onnx (tanpa external data)
    proto = onnx.load(str(out_path))
    onnx.checker.check_model(proto)
    onnx.save(proto, str(out_path))

    # Verifikasi inferensi dengan onnxruntime pada seluruh set validasi
    sess = ort.InferenceSession(str(out_path), providers=["CPUExecutionProvider"])
    t_inf = time.time()
    ort_logits = sess.run(["logits"], {"patches": x_val})[0]
    ort_ms_160 = (time.time() - t_inf) * 1000.0 * (160.0 / len(x_val))
    ort_acc = float((ort_logits.argmax(axis=1) == y_val).mean())
    size_kb = os.path.getsize(out_path) / 1024.0
    print(
        f"Selesai! Model diekspor ke {out_path} ({size_kb:.1f} KB) | "
        f"ORT val_acc={ort_acc*100:.2f}% | estimasi 160 bulatan (40 soal): {ort_ms_160:.1f} ms"
    )


if __name__ == "__main__":
    main()
