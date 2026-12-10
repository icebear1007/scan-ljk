import fs from 'node:fs';
import path from 'node:path';
import type {
  KonstruktorTensorOrt,
  MesinAiXFeat,
  SesiOrtMinimal,
} from '../../src/omr/xfeatAligner.ts';

let janjiAiNode: Promise<MesinAiXFeat> | null = null;

/**
 * Memuat model AI XFeat ONNX di lingkungan Node.js untuk pengujian otomatis.
 */
export function muatAiXFeatDiNode(): Promise<MesinAiXFeat> {
  if (!janjiAiNode) {
    janjiAiNode = (async () => {
      const ort = await import('onnxruntime-web/wasm');
      ort.env.wasm.numThreads = 1;

      const jalurModel = path.resolve(
        process.cwd(),
        'public',
        'models',
        'xfeat.onnx',
      );
      if (!fs.existsSync(jalurModel)) {
        throw new Error(`File model AI tidak ditemukan di ${jalurModel}`);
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
      janjiAiNode = null;
      throw err;
    });
  }
  return janjiAiNode;
}
