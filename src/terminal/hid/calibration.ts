export interface CalibrationPoint {
  absolute: { x: number; y: number };
  observed: { x: number; y: number };
}

export interface CalibrationFit {
  absoluteWidth: number;
  absoluteHeight: number;
  meanErrorPx: number;
  maxErrorPx: number;
  points: Array<CalibrationPoint & {
    predicted: { x: number; y: number };
    errorPx: number;
  }>;
}

export const DEFAULT_HID_CALIBRATION_POINTS = [
  { x: 480, y: 360 },
  { x: 1920, y: 1080 },
  { x: 3360, y: 1800 },
  { x: 3360, y: 360 },
  { x: 480, y: 1800 },
];

export function fitMouseAbsoluteDimensions(
  points: CalibrationPoint[],
  screen: { width: number; height: number },
): CalibrationFit {
  if (points.length < 2) {
    throw new Error('at least two calibration points are required');
  }

  const slopeX = fitSlope(points.map((point) => ({ input: point.absolute.x, output: point.observed.x })));
  const slopeY = fitSlope(points.map((point) => ({ input: point.absolute.y, output: point.observed.y })));
  if (slopeX <= 0 || slopeY <= 0) {
    throw new Error('calibration produced invalid pointer slopes');
  }

  const absoluteWidth = clampAbsoluteDimension(Math.round(screen.width / slopeX));
  const absoluteHeight = clampAbsoluteDimension(Math.round(screen.height / slopeY));
  const enrichedPoints = points.map((point) => {
    const predicted = {
      x: (point.absolute.x * screen.width) / absoluteWidth,
      y: (point.absolute.y * screen.height) / absoluteHeight,
    };
    const errorPx = Math.hypot(predicted.x - point.observed.x, predicted.y - point.observed.y);
    return { ...point, predicted, errorPx };
  });
  const errors = enrichedPoints.map((point) => point.errorPx);

  return {
    absoluteWidth,
    absoluteHeight,
    meanErrorPx: errors.reduce((sum, error) => sum + error, 0) / errors.length,
    maxErrorPx: Math.max(...errors),
    points: enrichedPoints,
  };
}

function fitSlope(points: Array<{ input: number; output: number }>): number {
  const meanInput = points.reduce((sum, point) => sum + point.input, 0) / points.length;
  const meanOutput = points.reduce((sum, point) => sum + point.output, 0) / points.length;
  let numerator = 0;
  let denominator = 0;

  for (const point of points) {
    numerator += (point.input - meanInput) * (point.output - meanOutput);
    denominator += (point.input - meanInput) ** 2;
  }

  if (denominator === 0) {
    throw new Error('calibration points do not span enough absolute coordinates');
  }
  return numerator / denominator;
}

function clampAbsoluteDimension(value: number): number {
  return Math.max(1, Math.min(4096, value));
}
