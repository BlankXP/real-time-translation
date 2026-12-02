/* global AudioWorkletProcessor, registerProcessor, currentFrame, sampleRate */
'use strict';

class PcmCapture extends AudioWorkletProcessor {
  constructor() {
    super();
    this.pcm = new Float32Array(sampleRate * 5);
    this.used = 0;
    this.beganFrame = 0;
  }

  process(inputs) {
    const samples = inputs[0][0];
    if (!samples) return true;

    let offset = 0;
    while (offset < samples.length) {
      if (!this.used) this.beganFrame = currentFrame + offset;
      const count = Math.min(samples.length - offset, this.pcm.length - this.used);
      this.pcm.set(samples.subarray(offset, offset + count), this.used);
      this.used += count;
      offset += count;
      if (this.used === this.pcm.length) {
        this.port.postMessage({ pcm: this.pcm, beganFrame: this.beganFrame }, [this.pcm.buffer]);
        this.pcm = new Float32Array(sampleRate * 5);
        this.used = 0;
      }
    }
    return true;
  }
}

registerProcessor('bpflow-pcm', PcmCapture);
