// Screenshot via desktopCapturer (main process).
// The first call can trigger the system permission prompt for the app.
const { desktopCapturer, screen } = require('electron');

const MAX_CAPTURE_DIMENSION = 2200;

// Vision models downscale anything larger than ~1568 px on the long edge
// anyway, and a full-screen PNG of a busy display is commonly 5-15 MB once
// base64'd. Resizing to this long edge and sending JPEG keeps requests small,
// so screenshot answers upload faster and cost fewer input tokens.
const MAX_LONG_EDGE_PX = 1568;
const JPEG_QUALITY = 70;
// Ceiling the encoded data URL is expected to stay under.
const MAX_DATA_URL_BYTES = 3 * 1024 * 1024;

/**
 * Downscale a NativeImage to the long-edge cap (never upscale) and encode it as
 * a JPEG data URL. The image is duck-typed (getSize / resize / toJPEG), so this
 * is unit-testable without a display.
 */
function encodeScreenshot(img, { maxLongEdge = MAX_LONG_EDGE_PX, quality = JPEG_QUALITY } = {}) {
  const { width, height } = img.getSize();
  let out = img;
  if (width > maxLongEdge || height > maxLongEdge) {
    out = width >= height ? img.resize({ width: maxLongEdge }) : img.resize({ height: maxLongEdge });
  }
  const jpeg = out.toJPEG(quality);
  return `data:image/jpeg;base64,${jpeg.toString('base64')}`;
}

function fitCaptureSize(width, height, scaleFactor = 1) {
  const pixelWidth = Math.max(1, Math.floor(width * scaleFactor));
  const pixelHeight = Math.max(1, Math.floor(height * scaleFactor));
  const downscale = Math.min(1, MAX_CAPTURE_DIMENSION / Math.max(pixelWidth, pixelHeight));
  return {
    width: Math.max(1, Math.floor(pixelWidth * downscale)),
    height: Math.max(1, Math.floor(pixelHeight * downscale))
  };
}

async function captureScreenshot(targetBounds) {
  const targetDisplay = targetBounds ? screen.getDisplayMatching(targetBounds) : screen.getPrimaryDisplay();
  const { width, height } = targetDisplay.size;
  const scale = targetDisplay.scaleFactor || 1;
  const thumbnailSize = fitCaptureSize(width, height, scale);
  const sources = await desktopCapturer.getSources({
    types: ['screen'],
    thumbnailSize
  });
  if (!sources.length) return null;
  // Prefer the display containing cue. This makes Assist follow the user when
  // they drag the overlay to another monitor.
  const src = sources.find((s) => String(s.display_id) === String(targetDisplay.id)) || sources[0];
  const img = src.thumbnail;
  if (!img || img.isEmpty()) return null;
  return encodeScreenshot(img); // data:image/jpeg;base64,...
}

module.exports = {
  captureScreenshot,
  encodeScreenshot,
  fitCaptureSize,
  MAX_CAPTURE_DIMENSION,
  MAX_LONG_EDGE_PX,
  JPEG_QUALITY,
  MAX_DATA_URL_BYTES
};
