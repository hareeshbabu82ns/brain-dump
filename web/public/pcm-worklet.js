// AudioWorklet for live speech to text: turns the microphone into mono 16-bit PCM at
// processorOptions.outRate (16 kHz when the device runs faster) and posts ~100 ms chunks
// (ArrayBuffers) to the page. Raw PCM avoids decoding MediaRecorder containers on the server.
// Downsampling averages each group of input samples, a crude low-pass that is enough for speech.
class PcmCapture extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const outRate = options.processorOptions?.outRate || 16000;
    this.ratio = Math.max(1, sampleRate / outRate);
    this.pos = 0;
    this.acc = 0;
    this.n = 0;
    this.size = Math.round(outRate / 10);
    this.out = new Int16Array(this.size);
    this.len = 0;
    this.port.onmessage = (e) => {
      if (e.data === "flush") this.flush();
    };
  }

  flush() {
    if (this.len > 0) {
      const chunk = this.out.slice(0, this.len);
      this.port.postMessage(chunk.buffer, [chunk.buffer]);
      this.len = 0;
    }
    this.port.postMessage("flushed");
  }

  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (!ch) return true;
    for (let i = 0; i < ch.length; i++) {
      this.acc += ch[i];
      this.n += 1;
      this.pos += 1;
      if (this.pos >= this.ratio) {
        this.pos -= this.ratio;
        const v = this.acc / this.n;
        this.acc = 0;
        this.n = 0;
        this.out[this.len++] = Math.max(-1, Math.min(1, v)) * 32767;
        if (this.len === this.size) {
          this.port.postMessage(this.out.buffer, [this.out.buffer]);
          this.out = new Int16Array(this.size);
          this.len = 0;
        }
      }
    }
    return true;
  }
}

registerProcessor("pcm-capture", PcmCapture);
