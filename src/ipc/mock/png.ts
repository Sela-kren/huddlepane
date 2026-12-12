/** Makes small PNG pictures for the mock backend: a landscape that differs by name. */

const CRC = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

function chunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(data.length + 12);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  let crc = 0xffffffff;
  for (const b of out.subarray(4, 8 + data.length)) {
    crc = (CRC[(crc ^ b) & 0xff] ?? 0) ^ (crc >>> 8);
  }
  view.setUint32(8 + data.length, (crc ^ 0xffffffff) >>> 0);
  return out;
}

/** zlib data that is not compressed. */
function zlib(raw: Uint8Array): Uint8Array {
  const max = 0xffff;
  const blocks = Math.ceil(raw.length / max);
  const out = new Uint8Array(2 + raw.length + blocks * 5 + 4);
  const view = new DataView(out.buffer);
  out.set([0x78, 0x01]);
  let at = 2;
  for (let i = 0; i < blocks; i++) {
    const part = raw.subarray(i * max, (i + 1) * max);
    out[at] = i === blocks - 1 ? 1 : 0;
    view.setUint16(at + 1, part.length, true);
    view.setUint16(at + 3, part.length ^ 0xffff, true);
    out.set(part, at + 5);
    at += 5 + part.length;
  }
  let a = 1;
  let b = 0;
  for (const byte of raw) {
    a = (a + byte) % 65521;
    b = (b + a) % 65521;
  }
  view.setUint32(at, ((b << 16) | a) >>> 0);
  return out;
}

const SIZES: [number, number][] = [
  [480, 300],
  [400, 400],
  [300, 420],
];

export function fakePng(name: string): ArrayBuffer {
  let seed = 7;
  for (const ch of name) seed = (seed * 31 + ch.charCodeAt(0)) >>> 0;
  const [width, height] = SIZES[seed % SIZES.length] ?? [480, 300];
  const sky = seed % 3 === 0 ? [214, 150, 110] : [110, 160, 210];
  const ground = [60 + (seed % 50), 100 + ((seed >> 4) % 60), 60];
  const wall = [150 + ((seed >> 7) % 90), 130, 100];
  const roof = [150, 60 + ((seed >> 9) % 60), 50];
  const left = 60 + ((seed >> 5) % 120);

  const colour = (x: number, y: number): number[] => {
    const horizon = height * 0.62;
    const top = horizon - 70;
    const mid = left + 70;
    if (x > left && x < left + 140 && y > top && y < horizon + 30) return wall;
    if (y > top - 60 && y <= top && Math.abs(x - mid) < (y - top + 60) * 1.4) return roof;
    if ((x - width * 0.8) ** 2 + (y - height * 0.2) ** 2 < 900) return [255, 235, 170];
    if (y > horizon) return ground.map((c) => c - ((y - horizon) / height) * 70);
    return sky.map((c) => c + (y / height) * 50);
  };

  const raw = new Uint8Array(height * (1 + width * 3));
  let at = 0;
  for (let y = 0; y < height; y++) {
    raw[at++] = 0;
    for (let x = 0; x < width; x++) for (const c of colour(x, y)) raw[at++] = Math.min(255, c);
  }
  const head = new Uint8Array(13);
  const view = new DataView(head.buffer);
  view.setUint32(0, width);
  view.setUint32(4, height);
  head.set([8, 2, 0, 0, 0], 8);
  const parts = [
    new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', head),
    chunk('IDAT', zlib(raw)),
    chunk('IEND', new Uint8Array()),
  ];
  const out = new Uint8Array(parts.reduce((sum, p) => sum + p.length, 0));
  let end = 0;
  for (const p of parts) {
    out.set(p, end);
    end += p.length;
  }
  return out.buffer;
}
