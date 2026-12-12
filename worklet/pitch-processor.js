// AudioWorklet module: runs the shared pitch-shifter core on the audio thread.
import '../content/dsp-core.js';

const { PitchShifterCore } = globalThis.KeyshiftDSP;

class KeyshiftPitchProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const o = (options && options.processorOptions) || {};
    this.core = new PitchShifterCore(2, o.fftSize || 2048);
    this.core.setRatio(o.ratio || 1);
    this.active = o.active !== false;
    this.silent = [new Float32Array(128), new Float32Array(128)];
    this.port.onmessage = (e) => {
      const m = e.data || {};
      if (m.fftSize && m.fftSize !== this.core.N) this.core.configure(m.fftSize);
      if (typeof m.ratio === 'number') this.core.setRatio(m.ratio);
      if (m.reset) this.core.reset();
      if (typeof m.active === 'boolean') {
        if (m.active && !this.active) this.core.reset();
        this.active = m.active;
      }
    };
  }

  process(inputs, outputs) {
    const out = outputs[0];
    if (!this.active) {
      for (const ch of out) ch.fill(0);
      return true;
    }
    const inp = inputs[0] && inputs[0].length ? inputs[0] : this.silent;
    const frames = out[0].length;
    if (this.silent[0].length !== frames) this.silent = [new Float32Array(frames), new Float32Array(frames)];
    this.core.process(inp, out, frames);
    return true;
  }
}

registerProcessor('keyshift-pitch', KeyshiftPitchProcessor);
