"use strict";

// The shape a photo or video will be SHOWN in, from what Cloudinary reports about an upload. The apps use it to give a video
// a box of the right proportions before it has loaded (a phone's portrait clip is tall, not a wide box with bars).
// Phones record portrait video as a landscape frame plus a "rotated 90 degrees" note. If Cloudinary reports such a frame
// together with a quarter-turn rotation, the displayed shape is the swapped one. A size that is already portrait is left alone,
// so the rule is safe whether or not Cloudinary has applied the rotation itself.
function displaySize(result) {
  const width = Number(result && result.width);
  const height = Number(result && result.height);
  if (!(width > 0) || !(height > 0) || !Number.isFinite(width) || !Number.isFinite(height)) return { width: null, height: null };
  const turn = Math.abs(Number(result.rotation) || 0) % 360;
  if ((turn === 90 || turn === 270) && width > height) return { width: height, height: width };
  return { width, height };
}

module.exports = { displaySize };
