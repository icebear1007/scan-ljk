import fs from 'node:fs';
import path from 'node:path';
import { build } from 'vite';

const akar = process.cwd();
const tujuanVendorDir = path.join(akar, 'public', 'vendor');
fs.mkdirSync(tujuanVendorDir, { recursive: true });

const daftarSalinVendor = [
  {
    sumber: path.join(akar, 'node_modules', '@techstark', 'opencv-js', 'dist', 'opencv.js'),
    tujuan: path.join(tujuanVendorDir, 'opencv.js'),
    label: 'OpenCV.js',
  },
  {
    sumber: path.join(akar, 'node_modules', 'onnxruntime-web', 'dist', 'ort.wasm.min.js'),
    tujuan: path.join(tujuanVendorDir, 'ort.wasm.min.js'),
    label: 'ONNX Runtime Web (ort.wasm.min.js)',
  },
  {
    sumber: path.join(akar, 'node_modules', 'onnxruntime-web', 'dist', 'ort-wasm-simd-threaded.mjs'),
    tujuan: path.join(tujuanVendorDir, 'ort-wasm-simd-threaded.mjs'),
    label: 'ONNX Runtime WASM loader',
  },
  {
    sumber: path.join(akar, 'node_modules', 'onnxruntime-web', 'dist', 'ort-wasm-simd-threaded.wasm'),
    tujuan: path.join(tujuanVendorDir, 'ort-wasm-simd-threaded.wasm'),
    label: 'ONNX Runtime WASM binary',
  },
];

for (const item of daftarSalinVendor) {
  if (!fs.existsSync(item.sumber)) {
    throw new Error(
      `File ${item.label} tidak ditemukan di ${item.sumber}. Jalankan pnpm install terlebih dulu.`,
    );
  }
  const statSumber = fs.statSync(item.sumber);
  const perluSalin =
    !fs.existsSync(item.tujuan) ||
    fs.statSync(item.tujuan).size !== statSumber.size;

  if (perluSalin) {
    fs.copyFileSync(item.sumber, item.tujuan);
    console.log(`Menyalin ${item.label} ke ${path.relative(akar, item.tujuan)}`);
  }
}

await build({
  configFile: false,
  logLevel: 'warn',
  build: {
    outDir: 'public',
    emptyOutDir: false,
    copyPublicDir: false,
    sourcemap: false,
    minify: true,
    lib: {
      entry: 'src/omr/omr.worker.ts',
      name: 'KoreksiLjkOmrWorker',
      formats: ['iife'],
      fileName: () => 'omr-worker.js',
    },
  },
});

console.log('Worker OMR berhasil dibuild ke public/omr-worker.js');
