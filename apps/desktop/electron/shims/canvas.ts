type CanvasContextStub = {
  canvas: {
    width: number;
    height: number;
  };
};

type CanvasStub = {
  width: number;
  height: number;
  getContext: () => CanvasContextStub;
  toBuffer: () => Uint8Array;
};

export function createCanvas(width = 0, height = 0): CanvasStub {
  const context: CanvasContextStub = {
    canvas: {
      width,
      height
    }
  };

  return {
    width,
    height,
    getContext() {
      return context;
    },
    toBuffer() {
      return new Uint8Array();
    }
  };
}

export class Image {}

const canvasShim = {
  createCanvas,
  Image
};

export default canvasShim;
