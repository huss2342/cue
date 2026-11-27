// Full-resolution screenshot via desktopCapturer (main process).
// The first call can trigger the system permission prompt for the app.
const { desktopCapturer, screen } = require('electron');

const MAX_CAPTURE_DIMENSION = 2200;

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
  return img.toDataURL(); // data:image/png;base64,...
}

module.exports = { captureScreenshot, fitCaptureSize, MAX_CAPTURE_DIMENSION };
