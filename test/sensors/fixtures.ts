/** Bytes that pass the JPEG signature check; not a decodable image. */
export function fakeJpeg(size = 64): Uint8Array {
  const bytes = new Uint8Array(size);
  bytes.set([0xff, 0xd8, 0xff, 0xe0]);
  return bytes;
}
