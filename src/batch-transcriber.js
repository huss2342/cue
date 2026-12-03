// Batch transcription for providers without a streaming API (Gemini, OpenAI or Groq Whisper).
//
// Audio is cut at natural pauses (one voice-activity utterance per request), never at a
// fixed interval: a fixed 0.9 s cut split words in half and sent ~60 requests a minute per
// speaker, which garbled the transcript and ran into provider rate limits. Each channel is
// transcribed in order. settle() lets a feature wait for the words just spoken before it
// builds its prompt, so "what should I say?" pressed right after a question still sees it.
const { UtteranceSegmenter } = require('./utterance-segmenter');

const CHANNELS = Object.freeze(['you', 'them']);

// Longer than the speaking-indicator VAD: a 0.5 s breath inside a sentence should not
// split it into two requests. 25 frames of 30 ms = 750 ms of silence ends an utterance.
const DEFAULT_SEGMENTER_OPTIONS = Object.freeze({
  you: { vadOptions: { onsetThreshold: 220, offsetThreshold: 130, silenceFrames: 25 } },
  them: { vadOptions: { onsetThreshold: 200, offsetThreshold: 120, silenceFrames: 25 } },
});
// A long monologue still reaches the transcript every 15 s instead of all at once.
const DEFAULT_MAX_UTTERANCE_MS = 15000;

class BatchTranscriber {
  constructor({
    transcribe,
    onTranscript = () => {},
    onError = () => {},
    segmenterFactory = (options) => new UtteranceSegmenter(options),
    segmenterOptions = DEFAULT_SEGMENTER_OPTIONS,
    maxUtteranceMs = DEFAULT_MAX_UTTERANCE_MS,
  }) {
    if (typeof transcribe !== 'function') throw new Error('BatchTranscriber requires a transcribe function.');
    this.transcribe = transcribe;
    this.onTranscript = onTranscript;
    this.onError = onError;
    this.stopped = false;
    this.pending = 0;
    this.idleWaiters = [];
    this.queues = {};
    this.segmenters = {};
    for (const channel of CHANNELS) {
      this.queues[channel] = Promise.resolve();
      this.segmenters[channel] = segmenterFactory({
        channel,
        maxUtteranceMs,
        ...(segmenterOptions[channel] || {}),
        onUtterance: (ch, pcm) => this._enqueue(ch, pcm),
      });
    }
  }

  push(channel, pcm) {
    if (this.stopped || !this.segmenters[channel]) return;
    this.segmenters[channel].push(pcm);
  }

  /** True while speech is being collected or a transcription is still running. */
  hasPending() {
    return this.pending > 0 || CHANNELS.some((channel) => this.segmenters[channel].collecting);
  }

  /**
   * Sends any speech collected so far, then waits (up to timeoutMs) for every queued
   * transcription to finish. Resolves true when everything finished in time.
   */
  async settle(timeoutMs) {
    if (this.stopped) return true;
    for (const channel of CHANNELS) {
      const segmenter = this.segmenters[channel];
      if (typeof segmenter.flush === 'function') segmenter.flush();
    }
    if (!this.pending) return true;
    let timer = null;
    const idle = new Promise((resolve) => this.idleWaiters.push(() => resolve(true)));
    const timeout = new Promise((resolve) => { timer = setTimeout(() => resolve(false), timeoutMs); });
    try {
      return await Promise.race([idle, timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  stop() {
    this.stopped = true;
    for (const channel of CHANNELS) this.segmenters[channel].reset();
    this._notifyIdle();
  }

  _enqueue(channel, pcm) {
    if (this.stopped) return;
    const endedAt = Date.now();
    this.pending += 1;
    this.queues[channel] = this.queues[channel].then(async () => {
      try {
        if (this.stopped) return;
        const result = await this.transcribe(channel, pcm);
        if (this.stopped || !result) return;
        if (result.error) this.onError(channel, result.error);
        else if (result.text) this.onTranscript(channel, result.text, endedAt);
      } catch (error) {
        if (!this.stopped) this.onError(channel, error);
      } finally {
        this.pending -= 1;
        if (!this.pending) this._notifyIdle();
      }
    });
  }

  _notifyIdle() {
    const waiters = this.idleWaiters;
    this.idleWaiters = [];
    for (const resolve of waiters) resolve();
  }
}

module.exports = { BatchTranscriber, DEFAULT_SEGMENTER_OPTIONS, DEFAULT_MAX_UTTERANCE_MS };
