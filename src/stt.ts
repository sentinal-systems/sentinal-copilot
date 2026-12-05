// Offline STT — Whisper via transformers.js (ONNX runtime, pure Node).
// Browser records audio, decodes to 16kHz mono Float32 PCM and POSTs raw
// bytes to /stt. Model downloads once from HF, then runs fully local.

import { pipeline } from '@xenova/transformers'

const MODEL = process.env.COPILOT_STT_MODEL || 'Xenova/whisper-base.en'

let _pipe: any = null
let _loading: Promise<any> | null = null
let _error: string | null = null

async function getPipe() {
  if (_pipe) return _pipe
  if (!_loading) {
    _loading = pipeline('automatic-speech-recognition', MODEL, { dtype: 'q8' })
      .then((p: any) => { _pipe = p; return p })
      .catch((e: any) => { _error = String(e).slice(0, 300); _loading = null; throw e })
  }
  return _loading
}

export function sttStatus() {
  return { model: MODEL, loaded: !!_pipe, loading: !!_loading && !_pipe, error: _error }
}

export async function transcribe(pcm: Float32Array): Promise<{ text: string; latency_ms: number }> {
  const t0 = Date.now()
  if (pcm.length < 1600) return { text: '', latency_ms: 0 } // <0.1s of audio
  const pipe = await getPipe()
  const out: any = await pipe(pcm, {
    chunk_length_s: 30,
    stride_length_s: 5,
    return_timestamps: false,
  })
  return { text: String(out?.text || '').trim(), latency_ms: Date.now() - t0 }
}
