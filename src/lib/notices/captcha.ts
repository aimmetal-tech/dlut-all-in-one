import { gunzipSync } from "node:zlib";
import sharp from "sharp";
import { captchaModel } from "./captcha-model.ts";

const WIDTH = 60;
const HEIGHT = 20;
const CHANNELS = 3;
const DIMENSIONS = WIDTH * HEIGHT * CHANNELS;
const POSITIONS = 4;
const DIGITS = 10;
const CLASSES = POSITIONS * DIGITS;
const HEADER = 16;

type Model = { weights: Float32Array; biases: Float32Array };
let model: Model | undefined;

function loadModel(): Model {
  if (model) return model;
  const bytes = gunzipSync(Buffer.from(captchaModel, "base64"));
  if (bytes.subarray(0, 8).toString("ascii") !== "DLUTOCR1" ||
      bytes.readUInt32LE(8) !== DIMENSIONS || bytes.readUInt32LE(12) !== CLASSES ||
      bytes.length !== HEADER + CLASSES * 8 + CLASSES * DIMENSIONS) {
    throw new Error("验证码模型无效");
  }
  const scales = new Float32Array(CLASSES);
  const biases = new Float32Array(CLASSES);
  for (let i = 0; i < CLASSES; i++) {
    scales[i] = bytes.readFloatLE(HEADER + i * 4);
    biases[i] = bytes.readFloatLE(HEADER + CLASSES * 4 + i * 4);
  }
  const weights = new Float32Array(CLASSES * DIMENSIONS);
  const quantized = HEADER + CLASSES * 8;
  for (let item = 0; item < CLASSES; item++) {
    const scale = scales[item];
    for (let i = 0; i < DIMENSIONS; i++) {
      weights[item * DIMENSIONS + i] = bytes.readInt8(quantized + item * DIMENSIONS + i) * scale;
    }
  }
  model = { weights, biases };
  return model;
}

export async function recognizeCaptcha(image: Uint8Array): Promise<string> {
  const { data, info } = await sharp(image)
    .removeAlpha()
    .toColourspace("srgb")
    .raw()
    .toBuffer({ resolveWithObject: true });
  if (info.width !== WIDTH || info.height !== HEIGHT || info.channels !== CHANNELS) {
    throw new Error("验证码图片尺寸不符");
  }

  // 深色笔画按通道保留，既去掉彩色底纹，也保留每个数字自身的随机颜色。
  const features = new Float32Array(DIMENSIONS);
  let index = 0;
  for (let channel = 0; channel < CHANNELS; channel++) {
    for (let pixel = 0; pixel < WIDTH * HEIGHT; pixel++) {
      const value = 0.86 - data[pixel * CHANNELS + channel] / 255;
      features[index++] = Math.max(0, Math.min(1.5, value * 3));
    }
  }

  const { weights, biases } = loadModel();
  let code = "";
  for (let position = 0; position < POSITIONS; position++) {
    let bestScore = -Infinity, bestDigit = 0;
    for (let digit = 0; digit < DIGITS; digit++) {
      const item = position * DIGITS + digit;
      const offset = item * DIMENSIONS;
      let score = biases[item];
      for (let i = 0; i < DIMENSIONS; i++) score += features[i] * weights[offset + i];
      if (score > bestScore) {
        bestScore = score;
        bestDigit = digit;
      }
    }
    code += bestDigit;
  }
  return code;
}
