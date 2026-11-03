import type { RgbImage } from "../../src/vision/image.js";

/** A smooth synthetic gradient, so JPEG round trips stay close to the source. */
export function gradientImage(width: number, height: number): RgbImage {
  const data = new Uint8Array(width * height * 3);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const p = (y * width + x) * 3;
      data[p] = Math.round((x / Math.max(1, width - 1)) * 255);
      data[p + 1] = Math.round((y / Math.max(1, height - 1)) * 255);
      data[p + 2] = 128;
    }
  }
  return { width, height, data };
}

/** A face embedding: person `who`, with a little of `noise` mixed in. */
export function faceOf(who: number, noise = 0): number[] {
  const vector = new Array<number>(128).fill(0);
  vector[who] = 1;
  vector[(who + 64) % 128] = noise;
  return vector;
}

export function solidImage(width: number, height: number, rgb: [number, number, number]): RgbImage {
  const data = new Uint8Array(width * height * 3);
  for (let i = 0; i < width * height; i++) data.set(rgb, i * 3);
  return { width, height, data };
}

// Minimal protobuf writer for building tiny ONNX graphs in tests.
function varint(value: number): number[] {
  const bytes: number[] = [];
  let v = value;
  while (v > 0x7f) {
    bytes.push((v & 0x7f) | 0x80);
    v = Math.floor(v / 128);
  }
  bytes.push(v);
  return bytes;
}

function intField(field: number, value: number): number[] {
  return [...varint(field << 3), ...varint(value)];
}

function bytesField(field: number, payload: number[] | string): number[] {
  const body = typeof payload === "string" ? [...new TextEncoder().encode(payload)] : payload;
  return [...varint((field << 3) | 2), ...varint(body.length), ...body];
}

function floatTensorInfo(name: string, dims: readonly number[]): number[] {
  const shape = dims.flatMap((d) => bytesField(1, intField(1, d)));
  const tensorType = [...intField(1, 1), ...bytesField(2, shape)];
  return [...bytesField(1, name), ...bytesField(2, bytesField(1, tensorType))];
}

export interface TinyNode {
  op: string;
  inputs: string[];
  output: string;
}

/** Encodes an ONNX model (opset 13) whose inputs and output are float tensors of one shape. */
export function tinyOnnxModel(options: {
  inputs: string[];
  nodes: TinyNode[];
  output: string;
  dims: readonly number[];
}): Uint8Array {
  const nodes = options.nodes.flatMap((node) =>
    bytesField(1, [
      ...node.inputs.flatMap((input) => bytesField(1, input)),
      ...bytesField(2, node.output),
      ...bytesField(4, node.op),
    ]),
  );
  const graph = [
    ...nodes,
    ...bytesField(2, "test"),
    ...options.inputs.flatMap((input) => bytesField(11, floatTensorInfo(input, options.dims))),
    ...bytesField(12, floatTensorInfo(options.output, options.dims)),
  ];
  return new Uint8Array([
    ...intField(1, 8),
    ...bytesField(7, graph),
    ...bytesField(8, [...bytesField(1, ""), ...intField(2, 13)]),
  ]);
}
