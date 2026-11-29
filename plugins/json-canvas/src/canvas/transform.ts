/**
 * Canvas viewport transform math.
 * Ported from prefix-canvas (packages/canvas/src/util/transform.ts)
 */

export interface IRect {
  left: number
  top: number
  width: number
  height: number
}

export interface Point {
  x: number
  y: number
}

export class Transform {
  constructor(
    public readonly scale: number = 1,
    public readonly translateX: number = 0,
    public readonly translateY: number = 0,
  ) {}

  static identity = new Transform(1, 0, 0)

  static scale(s: number): Transform {
    return new Transform(s, 0, 0)
  }

  translate(x: number, y: number): Transform {
    return new Transform(this.scale, x, y)
  }

  transformPoint(x: number, y: number): Point {
    return {
      x: x * this.scale + this.translateX,
      y: y * this.scale + this.translateY,
    }
  }

  inverseTransformPoint(x: number, y: number): Point {
    return {
      x: (x - this.translateX) / this.scale,
      y: (y - this.translateY) / this.scale,
    }
  }

  toCssTransform(): string {
    return `translate(${this.translateX}px, ${this.translateY}px) scale(${this.scale})`
  }
}

export function calculateNewScroll(
  oldTransform: Transform,
  mouse: Point,
  newZoom: number,
): Transform {
  const canvasPoint = oldTransform.inverseTransformPoint(mouse.x, mouse.y)
  const newScrollX = canvasPoint.x * newZoom - mouse.x
  const newScrollY = canvasPoint.y * newZoom - mouse.y
  return Transform.scale(newZoom).translate(-newScrollX, -newScrollY)
}

function roundTo(value: number, precision: number): number {
  return Math.round(value / precision) * precision
}

const SCROLL_PRECISION = 0.0001
const ZOOM_PRECISION = 0.0001
const MIN_ZOOM = 2 ** -6
const MAX_ZOOM = 2 ** 3

export function clampZoom(zoom: number): number {
  return Math.min(Math.max(zoom, MIN_ZOOM), MAX_ZOOM)
}

export function roundScroll(v: number): number {
  return roundTo(v, SCROLL_PRECISION)
}

export function roundZoom(v: number): number {
  return roundTo(v, ZOOM_PRECISION)
}
