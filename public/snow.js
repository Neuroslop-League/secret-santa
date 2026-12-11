'use strict';
// Snowfall background: two parallax layers of drifting flakes plus a periodic
// gust ("метель") that tilts the wind and speeds everything up for a moment.
// Pure canvas, no dependencies, disabled for users who prefer reduced motion.
(function snow() {
  const canvas = document.getElementById('snow');
  if (!canvas || !canvas.getContext) return;
  const field = canvas.getContext('2d');
  const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)');
  const layers = [
    { count: 90, radius: [0.6, 1.6], speed: [0.25, 0.7], drift: 0.25, alpha: 0.55 },
    { count: 45, radius: [1.4, 2.8], speed: [0.55, 1.3], drift: 0.5, alpha: 0.9 },
  ];
  let width = 0;
  let height = 0;
  let flakes = [];
  let gust = { until: 0, strength: 0 };
  let frame = 0;
  let running = true;

  const random = (min, max) => min + Math.random() * (max - min);

  function resize() {
    const ratio = Math.min(window.devicePixelRatio || 1, 2);
    width = window.innerWidth;
    height = window.innerHeight;
    canvas.width = Math.round(width * ratio);
    canvas.height = Math.round(height * ratio);
    canvas.style.width = `${width}px`;
    canvas.style.height = `${height}px`;
    field.setTransform(ratio, 0, 0, ratio, 0, 0);
    build();
  }

  function build() {
    flakes = layers.flatMap((layer, index) => Array.from({ length: layer.count }, () => spawn(layer, index, true)));
  }

  function spawn(layer, layerIndex, anywhere) {
    return {
      layer: layerIndex,
      x: random(0, width),
      // Negative y starts a new flake just above the viewport.
      y: anywhere ? random(0, height) : random(-40, -5),
      r: random(layer.radius[0], layer.radius[1]),
      vy: random(layer.speed[0], layer.speed[1]),
      vx: random(-layer.drift, layer.drift),
      phase: random(0, Math.PI * 2),
      wobble: random(0.006, 0.02),
      alpha: layer.alpha * random(0.6, 1),
    };
  }

  function scheduleGust(now) {
    // A gust every 6–14 seconds, lasting 1.2–2.4 seconds.
    if (now < gust.until) return;
    if (gust.until && now - gust.until < 4000) return;
    if (Math.random() < 0.985) return;
    gust = { until: now + random(1200, 2400), strength: random(1.6, 3.4) };
  }

  function tick(now) {
    if (!running) return;
    frame = requestAnimationFrame(tick);
    scheduleGust(now);
    const blowing = now < gust.until;
    const wind = blowing ? gust.strength : 0.35;
    const color = document.documentElement?.dataset.theme === 'light' ? '86,119,98' : '255,255,255';

    field.clearRect(0, 0, width, height);
    for (let index = 0; index < flakes.length; index += 1) {
      const flake = flakes[index];
      const layer = layers[flake.layer];
      const speedUp = blowing ? 2.2 : 1;
      // Curved drift: a sine wave across the life of the flake plus the wind.
      flake.phase += flake.wobble;
      const sway = Math.sin(flake.phase) * (blowing ? 2.6 : 1.4);
      flake.x += flake.vx * speedUp + wind + sway * 0.35;
      flake.y += flake.vy * speedUp;

      if (flake.y - flake.r > height + 10 || flake.x - flake.r > width + 40 || flake.x + flake.r < -40) {
        flakes[index] = spawn(layer, flake.layer, false);
        continue;
      }

      field.beginPath();
      field.arc(flake.x, flake.y, flake.r, 0, Math.PI * 2);
      field.fillStyle = `rgba(${color},${flake.alpha})`;
      field.fill();
      if (flake.r > 1.9) {
        // Larger flakes get a soft halo so the blizzard reads as depth.
        field.beginPath();
        field.arc(flake.x, flake.y, flake.r * 2.4, 0, Math.PI * 2);
        field.fillStyle = `rgba(${color},${flake.alpha * 0.08})`;
        field.fill();
      }
    }
  }

  function start() {
    if (running && frame) return;
    running = true;
    frame = requestAnimationFrame(tick);
  }
  function stop() {
    running = false;
    if (frame) cancelAnimationFrame(frame);
    frame = 0;
    field.clearRect(0, 0, width, height);
  }

  window.addEventListener('resize', resize, { passive: true });
  document.addEventListener('visibilitychange', () => {
    if (document.hidden || reduced?.matches) stop(); else start();
  });
  if (reduced) {
    const applyPreference = () => (reduced.matches ? stop() : start());
    reduced.addEventListener?.('change', applyPreference);
    resize();
    applyPreference();
  } else {
    resize();
    start();
  }
})();
