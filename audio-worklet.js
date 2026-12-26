/* Stereo output sink runs on the browser's audio rendering thread. */
class HJSArcadeAudio extends AudioWorkletProcessor {
  constructor() {
    super();
    this.capacity = 32768;
    this.left = new Float32Array(this.capacity);
    this.right = new Float32Array(this.capacity);
    this.read = 0;
    this.write = 0;
    this.port.onmessage = ({ data }) => {
      if (!data || data.type !== "samples") return;
      const l = data.left, r = data.right;
      for (let i = 0; i < l.length; i++) {
        const next = (this.write + 1) % this.capacity;
        if (next === this.read) this.read = (this.read + 512) % this.capacity;
        this.left[this.write] = l[i];
        this.right[this.write] = r[i];
        this.write = next;
      }
    };
  }
  process(_inputs, outputs) {
    const out = outputs[0];
    if (!out || !out[0]) return true;
    const l = out[0], r = out[1] || out[0];
    for (let i = 0; i < l.length; i++) {
      if (this.read !== this.write) {
        l[i] = this.left[this.read]; r[i] = this.right[this.read];
        this.read = (this.read + 1) % this.capacity;
      } else { l[i] = 0; r[i] = 0; }
    }
    return true;
  }
}
registerProcessor("hjs-arcade-audio", HJSArcadeAudio);
