const { AdaptiveVAD, AudioRingBuffer } = require('./vad');

// Send a short lead-in once speech is confirmed, then stream through the pause
// that ends the turn. Idle PCM stays local.
class StreamingAudioGate {
  constructor(vadOptions = {}) {
    this.vad = new AdaptiveVAD(vadOptions);
    this.preRoll = new AudioRingBuffer(300, this.vad.sampleRate);
    this.reset();
  }

  push(pcm, stream) {
    const input = this.carry.length ? Buffer.concat([this.carry, pcm]) : pcm;
    const frameBytes = this.vad.frameSize * 2;
    const chunks = [];
    const flush = () => {
      if (chunks.length) stream.sendAudio(Buffer.concat(chunks.splice(0)));
    };

    let offset = 0;
    for (; offset + frameBytes <= input.length; offset += frameBytes) {
      const frame = input.subarray(offset, offset + frameBytes);
      this.vad.processChunk(frame);

      if (this.sending) {
        chunks.push(frame);
        if (this.vad.state === 'silence') {
          flush();
          stream.finishAudio();
          this.sending = false;
        }
      } else {
        this.preRoll.write(frame);
        if (this.vad.speechFrameCount >= this.vad.minSpeechFrames) {
          chunks.push(Buffer.from(this.preRoll.read()));
          this.preRoll.clear();
          this.sending = true;
        }
      }
    }
    this.carry = Buffer.from(input.subarray(offset));
    flush();
  }

  reset() {
    this.vad.reset();
    this.preRoll.clear();
    this.carry = Buffer.alloc(0);
    this.sending = false;
  }
}

module.exports = { StreamingAudioGate };
