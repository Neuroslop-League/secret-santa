// A bounded JPEG container check. Browsers do the actual image decoding; never
// treat a claimed Content-Type as proof of format or serve active SVG/HTML.
export function validAvatarJpeg(bytes) {
  if (bytes.length < 16 || bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes.at(-2) !== 0xff || bytes.at(-1) !== 0xd9) return false;
  let pos = 2, dimensions = false;
  while (pos < bytes.length - 2) {
    if (bytes[pos++] !== 0xff) return false;
    while (bytes[pos] === 0xff) pos++;
    const marker = bytes[pos++];
    if (marker === 0xda) return dimensions && pos + 2 <= bytes.length && bytes.readUInt16BE(pos) >= 6 && pos + bytes.readUInt16BE(pos) <= bytes.length - 2;
    if (!marker || marker === 0xd8 || marker === 0xd9 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7) || pos + 2 > bytes.length) return false;
    const len = bytes.readUInt16BE(pos);
    if (len < 2 || pos + len > bytes.length - 2) return false;
    if ([0xc0, 0xc1, 0xc2].includes(marker)) {
      if (len < 8) return false;
      const height = bytes.readUInt16BE(pos + 3), width = bytes.readUInt16BE(pos + 5);
      if (!width || !height || width > 4096 || height > 4096 || width * height > 16000000) return false;
      dimensions = true;
    }
    pos += len;
  }
  return false;
}
