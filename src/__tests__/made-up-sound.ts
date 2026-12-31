/** `MadeUpSound` of the Swift tests (PressRecorderFixtures.swift), sample for sample the same noise: 16 kHz, levels in dB. */
export class MadeUpSound {
  private readonly samples: number[] = [];
  private seed = 7;
  /** A low hum of this level, beside the room's noise. */
  hum = -200;
  constructor(private readonly room: number) {}
  get ms() { return this.samples.length / 16; }
  private noise() {
    this.seed = (Math.imul(this.seed, 1_664_525) + 1_013_904_223) >>> 0;
    return (this.seed >>> 8) / (1 << 24) * 2 - 1;
  }
  add(ms: number, level?: number) {
    const amplitude = (db: number) => 10 ** (db / 20) * Math.sqrt(3);
    const quiet = amplitude(this.room), loud = level === undefined ? 0 : amplitude(level);
    const low = 10 ** (this.hum / 20) * Math.SQRT2;
    for (let i = 0; i < ms * 16; i++) {
      const value = this.noise() * loud;
      this.samples.push(this.noise() * quiet + value + low * Math.sin(this.samples.length * 2 * Math.PI * 100 / 16_000));
    }
    return this;
  }
  /** The key: gone after 15 ms. */
  click(level: number) {
    for (let i = 0; i < 320; i++) this.samples.push(this.noise() * 10 ** (level / 20) * Math.exp(-i / 40));
    return this;
  }
  pcm(ms = this.ms): Buffer {
    const data = Buffer.alloc(ms * 32);
    for (let i = 0; i < ms * 16; i++) data.writeInt16LE(Math.trunc(Math.max(-1, Math.min(1, this.samples[i]!)) * 32_767), i * 2);
    return data;
  }
}

/** w175's signal: a sound before the release, one at it and, with `hum`, his voice again after it. Release at 1500 ms. */
export function speechAroundTheRelease(hum: boolean): Buffer {
  const sound = new MadeUpSound(-50).add(200).add(1000, -18).add(210).add(20, -28).add(70).add(40, -28).add(10);
  if (hum) sound.hum = -40;
  sound.add(140);
  sound.hum = -200;
  return sound.add(200).pcm(1500 + (hum ? 250 : 240));
}
