/// <reference lib="webworker" />
import type { MesinAiBulatan } from './bubbleClassifier.ts';
import type { KonstruktorTensorOrt, SesiOrtMinimal } from './xfeatAligner.ts';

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

let janjiAiBulatan: Promise<MesinAiBulatan | null> | null = null;
let gagalPermanen = false;

/**
 * Memuat model AI Tiny-CNN offline (`public/models/bubble-classifier.onnx`, ~230 KB)
 * di dalam Web Worker menggunakan runtime ONNX Web yang sama dengan XFeat.
 */
export function muatAiBulatanDiWorker(): Promise<MesinAiBulatan | null> {
  if (gagalPermanen) return Promise.resolve(null);
  if (janjiAiBulatan) return janjiAiBulatan;

  janjiAiBulatan = (async () => {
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

      const respons = await fetch('/models/bubble-classifier.onnx');
      if (!respons.ok) {
        throw new Error(`Gagal memuat model AI bulatan (${respons.status}).`);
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
      gagalPermanen = true;
      return null;
    }
  })();

  return janjiAiBulatan;
}
