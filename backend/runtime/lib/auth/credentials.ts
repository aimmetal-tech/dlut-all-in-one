import { createCipheriv } from "node:crypto";

function blocks(value: string) {
  const bytes = Buffer.alloc(Math.ceil(value.length / 4) * 8);
  bytes.write(value, "utf16le");
  return bytes.swap16();
}

// The campus strEnc routine reads the second half of PC-1 in column order.
// Map those bits to standard DES positions before handing a block to OpenSSL.
const rightPC1 = [
  62, 54, 46, 38, 30, 22, 14, 6, 61, 53, 45, 37, 29, 21, 13, 5,
  60, 52, 44, 36, 28, 20, 12, 4, 27, 19, 11, 3,
];

export function strEnc(text: string, ...keys: string[]) {
  let data = blocks(text);
  for (const word of keys) {
    const bytes = blocks(word);
    for (let offset = 0; offset < bytes.length; offset += 8) {
      const key = Buffer.alloc(8);
      for (let i = 0; i < 56; i++) {
        const src = 8 * (7 - i % 8) + Math.floor(i / 8);
        const dst = i < 28 ? src : rightPC1[i - 28];
        const bit = (bytes[offset + (src >> 3)] >> (7 - src % 8)) & 1;
        key[dst >> 3] |= bit << (7 - dst % 8);
      }
      // Equal EDE keys implement one legacy DES pass. Only for CAS wire compatibility.
      const cipher = createCipheriv("des-ede3", Buffer.concat([key, key, key]), null);
      cipher.setAutoPadding(false);
      data = Buffer.concat([cipher.update(data), cipher.final()]);
    }
  }
  return data.toString("hex").toUpperCase();
}
