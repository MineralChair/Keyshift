/*
 * Keyshift DSP core — a streaming, phase-locked frequency-domain pitch shifter.
 *
 * Algorithm: short-time Fourier transform with Hann windows (4x overlap).
 * Every spectral peak and the bins around it (its "region") are moved as a
 * block to the new frequency, and the region's phase is rotated so that the
 * moved partial stays phase-coherent from frame to frame (the peak-locked
 * pitch-shifting scheme described by Laroche & Dolson, 1999). Both stereo
 * channels share the same peaks and rotations, so the stereo image survives.
 *
 * Unlike "time-stretch then resample" designs, the hop size never changes, so
 * latency is constant (fftSize - hop samples) whatever the pitch ratio.
 *
 * Loaded three ways: as a MAIN-world content script (ScriptProcessor fallback),
 * imported by the AudioWorklet module, and required by the Node tests.
 */
(function (g) {
  'use strict';

  const TWO_PI = Math.PI * 2;

  class FFT {
    constructor(n) {
      this.n = n;
      this.rev = new Uint32Array(n);
      const bits = Math.log2(n) | 0;
      for (let i = 0; i < n; i++) {
        let r = 0;
        for (let b = 0; b < bits; b++) r |= ((i >> b) & 1) << (bits - 1 - b);
        this.rev[i] = r;
      }
      this.cos = new Float64Array(n / 2);
      this.sin = new Float64Array(n / 2);
      for (let i = 0; i < n / 2; i++) {
        this.cos[i] = Math.cos((TWO_PI * i) / n);
        this.sin[i] = Math.sin((TWO_PI * i) / n);
      }
    }

    /** In-place complex FFT. inverse=true computes the unscaled inverse. */
    transform(re, im, inverse) {
      const n = this.n, rev = this.rev;
      for (let i = 0; i < n; i++) {
        const j = rev[i];
        if (j > i) {
          let t = re[i]; re[i] = re[j]; re[j] = t;
          t = im[i]; im[i] = im[j]; im[j] = t;
        }
      }
      const sgn = inverse ? 1 : -1;
      for (let size = 2; size <= n; size <<= 1) {
        const half = size >> 1, step = n / size;
        for (let start = 0; start < n; start += size) {
          for (let k = 0, t = 0; k < half; k++, t += step) {
            const wr = this.cos[t], wi = sgn * this.sin[t];
            const a = start + k, b = a + half;
            const xr = re[b] * wr - im[b] * wi;
            const xi = re[b] * wi + im[b] * wr;
            re[b] = re[a] - xr; im[b] = im[a] - xi;
            re[a] += xr; im[a] += xi;
          }
        }
      }
    }
  }

  function wrapPhase(p) {
    p = (p + Math.PI) % TWO_PI;
    if (p < 0) p += TWO_PI;
    return p - Math.PI;
  }

  class PitchShifterCore {
    constructor(channels = 2, fftSize = 2048, overlap = 4) {
      this.channels = channels;
      this.configure(fftSize, overlap);
      this.ratio = 1;
    }

    configure(fftSize, overlap = 4) {
      const N = fftSize, H = N / overlap, C = this.channels, half = N / 2;
      this.N = N; this.H = H; this.half = half;
      this.fft = new FFT(N);
      this.win = new Float32Array(N);
      for (let i = 0; i < N; i++) this.win[i] = 0.5 - 0.5 * Math.cos((TWO_PI * i) / N);
      // Hann^2 overlap-add gain is 3*overlap/8; IFFT is unscaled (needs 1/N).
      this.olaScale = 1 / (N * ((3 * overlap) / 8));
      this.latency = N - H;
      this.inFifo = []; this.outFifo = []; this.accum = [];
      this.re = []; this.im = []; this.yRe = []; this.yIm = [];
      for (let c = 0; c < C; c++) {
        this.inFifo.push(new Float32Array(N));
        this.outFifo.push(new Float32Array(H));
        this.accum.push(new Float32Array(N));
        this.re.push(new Float64Array(N)); this.im.push(new Float64Array(N));
        this.yRe.push(new Float64Array(N)); this.yIm.push(new Float64Array(N));
      }
      this.mag = new Float64Array(half + 1);
      this.phase = new Float64Array(half + 1);
      this.prevPhase = new Float64Array(half + 1);
      this.rot = new Float64Array(half + 1);      // rotation owned by each bin's region (this frame)
      this.prevRot = new Float64Array(half + 1);  // ... previous frame
      this.peaks = new Int32Array(half + 1);
      this.bounds = new Int32Array(half + 2);
      this.rover = this.latency;
    }

    reset() {
      for (let c = 0; c < this.channels; c++) {
        this.inFifo[c].fill(0); this.outFifo[c].fill(0); this.accum[c].fill(0);
      }
      this.prevPhase.fill(0); this.prevRot.fill(0);
      this.rover = this.latency;
    }

    setRatio(r) {
      this.ratio = Math.max(1 / 32, Math.min(32, r || 1));
    }

    /** inputs/outputs: arrays of Float32Array (one per channel). Missing inputs read as silence. */
    process(inputs, outputs, frames) {
      const C = this.channels, lat = this.latency;
      let rover = this.rover;
      for (let i = 0; i < frames; i++) {
        for (let c = 0; c < C; c++) {
          const inp = inputs[c] || inputs[0];
          this.inFifo[c][rover] = inp ? inp[i] : 0;
          if (outputs[c]) outputs[c][i] = this.outFifo[c][rover - lat];
        }
        rover++;
        if (rover >= this.N) {
          rover = lat;
          this._frame();
        }
      }
      this.rover = rover;
    }

    _frame() {
      const N = this.N, H = this.H, half = this.half, C = this.channels;
      const win = this.win, fft = this.fft, alpha = this.ratio;

      // 1. Analysis
      for (let c = 0; c < C; c++) {
        const re = this.re[c], im = this.im[c], inp = this.inFifo[c];
        for (let i = 0; i < N; i++) { re[i] = inp[i] * win[i]; im[i] = 0; }
        fft.transform(re, im, false);
      }

      // 2. Shared (mid) magnitude & phase for peak picking / frequency estimation
      const mag = this.mag, phase = this.phase;
      let maxMag = 0;
      for (let k = 0; k <= half; k++) {
        let sr = 0, si = 0;
        for (let c = 0; c < C; c++) { sr += this.re[c][k]; si += this.im[c][k]; }
        let m = Math.hypot(sr, si);
        if (m < 1e-12) {
          // channels cancel (anti-phase); fall back to the first channel
          sr = this.re[0][k]; si = this.im[0][k]; m = Math.hypot(sr, si);
        }
        mag[k] = m; phase[k] = Math.atan2(si, sr);
        if (m > maxMag) maxMag = m;
      }

      // 3. Peaks
      const peaks = this.peaks;
      let np = 0;
      const thresh = Math.max(maxMag * 1e-4, 1e-9);
      for (let k = 2; k <= half - 2; k++) {
        const m = mag[k];
        if (m > thresh && m > mag[k - 1] && m >= mag[k + 1] && m > mag[k - 2] && m >= mag[k + 2]) peaks[np++] = k;
      }
      if (np === 0) {
        let best = 1;
        for (let k = 1; k < half; k++) if (mag[k] > mag[best]) best = k;
        peaks[np++] = best;
      }

      // 4. Region boundaries: the quietest bin between neighbouring peaks
      const bounds = this.bounds;
      bounds[0] = 0;
      for (let p = 1; p < np; p++) {
        let lo = peaks[p - 1], hi = peaks[p], mi = lo + 1;
        for (let k = lo + 1; k < hi; k++) if (mag[k] < mag[mi]) mi = k;
        bounds[p] = mi;
      }
      bounds[np] = half + 1;

      // 5. Clear output spectra
      for (let c = 0; c < C; c++) { this.yRe[c].fill(0); this.yIm[c].fill(0); }

      // 6. Move each region
      const prevPhase = this.prevPhase, rot = this.rot, prevRot = this.prevRot;
      const expectStep = (TWO_PI * H) / N;
      for (let p = 0; p < np; p++) {
        const pk = peaks[p];
        // true frequency of the peak in bins (phase-vocoder estimate)
        const dphi = wrapPhase(phase[pk] - prevPhase[pk] - expectStep * pk);
        const omega = pk + dphi / expectStep;
        const shiftBins = (alpha - 1) * omega;
        const s = Math.round(shiftBins);
        let r = prevRot[pk] + expectStep * shiftBins;
        r = wrapPhase(r);
        const cr = Math.cos(r), sr = Math.sin(r);
        const k0 = bounds[p], k1 = bounds[p + 1];
        for (let k = k0; k < k1; k++) {
          rot[k] = r;
          const t = k + s;
          if (t < 0 || t > half) continue;
          for (let c = 0; c < C; c++) {
            const xr = this.re[c][k], xi = this.im[c][k];
            this.yRe[c][t] += xr * cr - xi * sr;
            this.yIm[c][t] += xr * sr + xi * cr;
          }
        }
      }
      prevPhase.set(phase);
      prevRot.set(rot);

      // 7. Synthesis + overlap-add
      const scale = this.olaScale;
      for (let c = 0; c < C; c++) {
        const yr = this.yRe[c], yi = this.yIm[c];
        yi[0] = 0; yi[half] = 0;
        for (let k = 1; k < half; k++) { yr[N - k] = yr[k]; yi[N - k] = -yi[k]; }
        fft.transform(yr, yi, true);
        const acc = this.accum[c];
        for (let i = 0; i < N; i++) acc[i] += yr[i] * win[i] * scale;
        const out = this.outFifo[c];
        for (let i = 0; i < H; i++) out[i] = acc[i];
        acc.copyWithin(0, H);
        acc.fill(0, N - H);
        this.inFifo[c].copyWithin(0, H);
      }
    }
  }

  g.KeyshiftDSP = { FFT, PitchShifterCore };
  if (typeof module !== 'undefined' && module.exports) module.exports = g.KeyshiftDSP;
})(typeof globalThis !== 'undefined' ? globalThis : this);
