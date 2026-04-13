export function createCanvas(): never {
  throw new Error("Canvas is not available in this Electron runtime.");
}

export class Image {}

const canvasShim = {
  createCanvas,
  Image
};

export default canvasShim;
