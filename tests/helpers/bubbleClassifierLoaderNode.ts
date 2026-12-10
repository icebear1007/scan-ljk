import fs from 'node:fs';
import path from 'node:path';
import type { MesinAiBulatan } from '../../src/omr/bubbleClassifier.ts';
import type {
  KonstruktorTensorOrt,
  SesiOrtMinimal,
} from '../../src/omr/xfeatAligner.ts';

let janjiAiBulatanNode: Promise<MesinAiBulatan> | null = null;

/**
 * Memuat model AI Tiny-CNN bulatan (`public/models/bubble-classifier.onnx`) di Node.js untuk pengujian.
 */
export function muatAiBulatanDiNode(): Promise<MesinAiBulatan> {
  if (!janjiAiBulatanNode) {
    janjiAiBulatanNode = (async () => {
      const ort = await import('onnxruntime-web/wasm');
      ort.env.wasm.numThreads = 1;

      const jalurModel = path.resolve(
        process.cwd(),
        'public',
        'models',
        'bubble-classifier.onnx',
      );
      if (!fs.existsSync(jalurModel)) {
        throw new Error(`File model AI bulatan tidak ditemukan di ${jalurModel}`);
      }

      const buffer = new Uint8Array(fs.readFileSync(jalurModel));
      const sesi = (await ort.InferenceSession.create(buffer, {
        executionProviders: ['wasm'],
        graphOptimizationLevel: 'all',
      })) as unknown as SesiOrtMinimal;

      return {
        sesi,
        Tensor: ort.Tensor as unknown as KonstruktorTensorOrt,
      };
    })().catch((err) => {
      janjiAiBulatanNode = null;
      throw err;
    });
  }
  return janjiAiBulatanNode;
}
