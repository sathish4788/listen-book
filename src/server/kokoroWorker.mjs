import fs from 'node:fs/promises';
import path from 'node:path';
import { parentPort } from 'node:worker_threads';
import { KokoroTTS } from 'kokoro-js';

const MODEL_ID = 'onnx-community/Kokoro-82M-v1.0-ONNX';
const CACHE_MODEL_DIR = path.resolve(
  process.cwd(),
  'node_modules/@huggingface/transformers/.cache/onnx-community/Kokoro-82M-v1.0-ONNX'
);

let modelPromise = null;
let queue = Promise.resolve();

async function cleanCorruptedModelIfNeeded(forceClean = false) {
  try {
    if (forceClean) {
      await fs.rm(CACHE_MODEL_DIR, { recursive: true, force: true });
      return;
    }
    const onnxPath = path.join(CACHE_MODEL_DIR, 'onnx', 'model_quantized.onnx');
    const stat = await fs.stat(onnxPath).catch(() => null);
    // Valid Kokoro-82M quantized ONNX is ~80-95 MB; anything < 1 MB is a truncated download
    if (stat && stat.size < 1024 * 1024) {
      await fs.rm(CACHE_MODEL_DIR, { recursive: true, force: true });
    }
  } catch {
    // Ignore cleanup errors
  }
}

async function loadModelWithRecovery() {
  await cleanCorruptedModelIfNeeded(false);
  try {
    return await KokoroTTS.from_pretrained(MODEL_ID, {
      dtype: 'q8',
      device: 'cpu',
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (/protobuf|invalid|corrupt|failed:.*onnx|unexpected end/i.test(msg)) {
      await cleanCorruptedModelIfNeeded(true);
      return await KokoroTTS.from_pretrained(MODEL_ID, {
        dtype: 'q8',
        device: 'cpu',
      });
    }
    throw err;
  }
}

function getModel() {
  if (!modelPromise) {
    modelPromise = loadModelWithRecovery().catch((err) => {
      modelPromise = null;
      throw err;
    });
  }
  return modelPromise;
}

if (parentPort) {
  parentPort.on('message', (msg) => {
    const { id, type, text, voice } = msg;
    const task = async () => {
      try {
        const tts = await getModel();
        if (type === 'warmUp') {
          parentPort.postMessage({ id, ok: true });
          return;
        }
        const audio = await tts.generate(text, { voice });
        const wavBuf = audio.toWav();
        const bytes = new Uint8Array(wavBuf);
        if (bytes.byteLength < 128) {
          throw new Error('Kokoro TTS returned an empty audio buffer.');
        }
        parentPort.postMessage(
          { id, ok: true, wav: bytes.buffer },
          [bytes.buffer]
        );
      } catch (err) {
        parentPort.postMessage({
          id,
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    };

    queue = queue.then(task, task);
  });
}
