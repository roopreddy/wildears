/**
 * BirdNET Web Worker — Loads the TensorFlow.js model and runs inference
 * off the main thread so the UI stays responsive.
 *
 * Messages IN:
 *   { type: 'init' }                           → load model + labels
 *   { type: 'predict', audio: Float32Array }    → run inference on audio
 *
 * Messages OUT:
 *   { type: 'init_progress', progress: 0-100 }
 *   { type: 'init_done' }
 *   { type: 'init_error', error: string }
 *   { type: 'results', detections: [...] }
 *   { type: 'predict_error', error: string }
 */

const MODEL_URL = 'https://birdnet-team.github.io/real-time-pwa/models/birdnet/model.json';
const LABELS_URL = 'https://birdnet-team.github.io/real-time-pwa/models/birdnet/labels/en_us.txt';
const TF_URL = 'https://cdn.jsdelivr.net/npm/@tensorflow/tfjs@4.14.0/dist/tf.min.js';
const SAMPLE_RATE = 48000;
const WINDOW_SECONDS = 3;
const WINDOW_SAMPLES = SAMPLE_RATE * WINDOW_SECONDS; // 144,000
const DEFAULT_THRESHOLD = 0.15;

let birdModel = null;
let labelsList = [];
let isReady = false;

// ── Load dependencies and initialize ──────────────────────────────────────────

async function initialize() {
  try {
    postMessage({ type: 'init_progress', progress: 5, status: 'Loading TensorFlow.js...' });

    // Load TensorFlow.js
    importScripts(TF_URL);

    postMessage({ type: 'init_progress', progress: 15, status: 'Setting up audio processing...' });

    // Load and register the custom MelSpecLayer
    importScripts('mel-spec-layer.js');
    tf.serialization.registerClass(MelSpecLayerSimple);

    // Use CPU backend in worker (WebGL is unreliable in Web Workers)
    await tf.setBackend('cpu');
    await tf.ready();

    postMessage({ type: 'init_progress', progress: 25, status: 'Loading BirdNET model...' });

    // Load the BirdNET model
    birdModel = await tf.loadLayersModel(MODEL_URL, {
      onProgress: (fraction) => {
        const progress = 25 + Math.floor(fraction * 55);
        postMessage({ type: 'init_progress', progress, status: 'Downloading model...' });
      }
    });

    postMessage({ type: 'init_progress', progress: 85, status: 'Loading species labels...' });

    // Warmup inference
    tf.tidy(() => {
      birdModel.predict(tf.zeros([1, WINDOW_SAMPLES]));
    });

    postMessage({ type: 'init_progress', progress: 90, status: 'Loading species list...' });

    // Load labels
    const labelsText = await fetch(LABELS_URL).then(r => r.text());
    labelsList = labelsText.trim().split('\n').map(line => {
      const parts = line.split('_');
      return {
        scientificName: parts[0],
        commonName: parts.slice(1).join(' ')
      };
    });

    isReady = true;
    postMessage({ type: 'init_progress', progress: 100, status: 'Ready!' });
    postMessage({ type: 'init_done', speciesCount: labelsList.length });

  } catch (err) {
    postMessage({ type: 'init_error', error: err.message || String(err) });
  }
}

// ── Audio Preprocessing ───────────────────────────────────────────────────────

/**
 * Clean raw microphone audio before inference.
 * Removes low-frequency noise (wind, traffic, handling) that phone mics pick up
 * and that can dominate the spectrogram, masking bird calls.
 */
function preprocessAudio(raw) {
  const out = new Float32Array(raw.length);

  // 1. DC offset removal (mic bias / handling noise)
  let sum = 0;
  for (let i = 0; i < raw.length; i++) sum += raw[i];
  const dc = sum / raw.length;
  for (let i = 0; i < raw.length; i++) out[i] = raw[i] - dc;

  // 2. High-pass filter ~150 Hz to suppress wind, traffic rumble, and hum.
  //    1-pole IIR: y[n] = α·(y[n-1] + x[n] – x[n-1]), α ≈ 0.98 at 48 kHz.
  //    Bird calls are mostly above 1 kHz, so this is very conservative.
  const alpha = 0.98;
  let prevX = out[0], prevY = out[0];
  for (let i = 1; i < out.length; i++) {
    prevY = alpha * (prevY + out[i] - prevX);
    prevX = out[i];
    out[i] = prevY;
  }

  // 3. Clamp to [-1, 1]
  for (let i = 0; i < out.length; i++) {
    out[i] = Math.max(-1, Math.min(1, out[i]));
  }

  return out;
}

/**
 * Compute RMS energy of audio buffer — used to detect silence / noise-only
 * recordings before wasting time on inference.
 */
function getAudioRMS(samples) {
  let sumSq = 0;
  for (let i = 0; i < samples.length; i++) sumSq += samples[i] * samples[i];
  return Math.sqrt(sumSq / samples.length);
}

// ── Run inference ─────────────────────────────────────────────────────────────

async function predict(audioData, threshold) {
  if (!isReady || !birdModel) {
    postMessage({ type: 'predict_error', error: 'Model not loaded yet' });
    return;
  }

  try {
    const minThreshold = threshold || DEFAULT_THRESHOLD;

    // Ensure audio is the right length (pad or trim to 3 seconds)
    let samples = new Float32Array(WINDOW_SAMPLES);
    if (audioData.length >= WINDOW_SAMPLES) {
      // Take the middle 3-second chunk if longer
      const start = Math.floor((audioData.length - WINDOW_SAMPLES) / 2);
      samples.set(audioData.subarray(start, start + WINDOW_SAMPLES));
    } else {
      // Pad with zeros if shorter
      samples.set(audioData);
    }

    // Clean audio: remove DC offset + high-pass filter low-frequency noise
    samples = preprocessAudio(samples);

    // Energy gate — skip inference on silence / very quiet recordings
    const rms = getAudioRMS(samples);
    if (rms < 0.01) {
      postMessage({
        type: 'results',
        detections: [],
        warning: 'Recording is very quiet — try holding your device closer to the sound source.'
      });
      return;
    }

    // Run inference
    const inputTensor = tf.tensor2d(samples, [1, WINDOW_SAMPLES]);
    const outputTensor = birdModel.predict(inputTensor);
    const predictions = await outputTensor.array();

    // Clean up tensors
    inputTensor.dispose();
    outputTensor.dispose();

    // Extract detections above threshold
    const scores = predictions[0];
    const detections = [];

    for (let i = 0; i < scores.length; i++) {
      if (scores[i] >= minThreshold && i < labelsList.length) {
        detections.push({
          index: i,
          scientificName: labelsList[i].scientificName,
          commonName: labelsList[i].commonName,
          confidence: scores[i]
        });
      }
    }

    // Sort by confidence descending, take top 10
    detections.sort((a, b) => b.confidence - a.confidence);
    const topDetections = detections.slice(0, 10);

    // Warn if top result has low confidence (likely noise, not a clear call)
    let warning = '';
    if (topDetections.length > 0 && topDetections[0].confidence < 0.3) {
      warning = 'Low confidence — results may be unreliable. Try a clearer recording with less background noise.';
    }

    postMessage({ type: 'results', detections: topDetections, warning });

  } catch (err) {
    postMessage({ type: 'predict_error', error: err.message || String(err) });
  }
}

// ── Handle messages from main thread ──────────────────────────────────────────

self.onmessage = function(e) {
  const msg = e.data;

  switch (msg.type) {
    case 'init':
      initialize();
      break;

    case 'predict':
      predict(msg.audio, msg.threshold);
      break;

    default:
      console.warn('Worker: unknown message type', msg.type);
  }
};
