/// <reference lib="webworker" />
import type {
  KonstruktorTensorOrt,
  MesinAiXFeat,
  SesiOrtMinimal,
} from './xfeatAligner.ts';

interface OrtGlobalMinimal {
  env: {
    wasm: {
      wasmPaths?: string;
      numThreads?: number;
      proxy?: boolean;
    };
  };
  InferenceSession: {
    create(
      buffer: Uint8Array,
      options?: {
        executionProviders?: string[];
        graphOptimizationLevel?: string;
      },
    ): Promise<SesiOrtMinimal>;
  };
  Tensor: KonstruktorTensorOrt;
}

let janjiAiXFeat: Promise<MesinAiXFeat | null> | null = null;
let gagalPermanen = false;

/**
 * Memuat runtime ONNX Web (WASM 1-thread agar tidak butuh header COOP/COEP)
 * dan model neural `xfeat.onnx` secara offline-first di dalam Web Worker.
 * Jika perangkat tidak mendukung WASM/AI, mengembalikan `null` agar jatuh mulus ke OpenCV.
 */
export function muatAiXFeatDiWorker(): Promise<MesinAiXFeat | null> {
  if (gagalPermanen) return Promise.resolve(null);
  if (janjiAiXFeat) return janjiAiXFeat;

  janjiAiXFeat = (async () => {
    try {
      const ruangGlobal = globalThis as unknown as {
        ort?: OrtGlobalMinimal;
      };

      if (!ruangGlobal.ort) {
        importScripts('/vendor/ort.wasm.min.js');
      }

      const ort = ruangGlobal.ort;
      if (!ort || !ort.InferenceSession || !ort.Tensor) {
        throw new Error('Runtime AI ONNX tidak tersedia.');
      }

      ort.env.wasm.wasmPaths = '/vendor/';
      ort.env.wasm.numThreads = 1;
      ort.env.wasm.proxy = false;

      const respons = await fetch('/models/xfeat.onnx');
      if (!respons.ok) {
        throw new Error(`Gagal memuat model AI (${respons.status}).`);
      }

      const bufferModel = new Uint8Array(await respons.arrayBuffer());
      const sesi = await ort.InferenceSession.create(bufferModel, {
        executionProviders: ['wasm'],
        graphOptimizationLevel: 'all',
      });

      return {
        sesi,
        Tensor: ort.Tensor,
      };
    } catch {
      // Jangan rusak alur scan jika browser lawas gagal memuat AI; biarkan fallback ke OpenCV
      gagalPermanen = true;
      return null;
    }
  })();

  return janjiAiXFeat;
}
