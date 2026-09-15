/**
 * Minimal force-directed layout.
 *
 * Node counts here are bounded (<= ~90), so plain O(n^2) repulsion is cheaper
 * than a quadtree and keeps the whole thing dependency-free. The simulation runs
 * on requestAnimationFrame with a cooling alpha and stops when it settles.
 */

export function forceLayout({
  nodes,
  links,
  width,
  height,
  charge = -500,
  linkDistance = 95,
  linkStrength = 1,
  centerStrength = 0.03,
  collidePadding = 6,
  warmup = 220,
  onTick,
  onEnd,
}) {
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const edges = links
    .map((link) => ({ ...link, s: byId.get(link.source), t: byId.get(link.target) }))
    .filter((link) => link.s && link.t && link.s !== link.t);

  // Degree-normalise spring strength. Without this a wallet with 40 edges drags
  // the whole network into a single knot and the map stops being readable.
  const degree = new Map();
  for (const edge of edges) {
    degree.set(edge.s, (degree.get(edge.s) || 0) + 1);
    degree.set(edge.t, (degree.get(edge.t) || 0) + 1);
  }
  for (const edge of edges) {
    const min = Math.min(degree.get(edge.s) || 1, degree.get(edge.t) || 1);
    edge.strength = (edge.strength || 1) / min;
  }

  const cx = width / 2;
  const cy = height / 2;
  const aspect = width / height;

  // Seed on a phyllotaxis spiral: no two nodes start coincident, so the first
  // repulsion step is stable instead of exploding.
  const golden = Math.PI * (3 - Math.sqrt(5));
  nodes.forEach((node, index) => {
    const radius = Math.sqrt(index + 0.5) * (Math.min(width, height) / (2.2 * Math.sqrt(nodes.length || 1)));
    const angle = index * golden;
    node.x = node.x ?? cx + Math.cos(angle) * radius;
    node.y = node.y ?? cy + Math.sin(angle) * radius;
    node.vx = 0;
    node.vy = 0;
  });

  let alpha = 1;
  const alphaDecay = 0.017;
  const alphaMin = 0.008;
  const velocityDecay = 0.62;
  // A spring stiffer than the damping can absorb oscillates instead of settling,
  // and a few hundred warmup steps turn that into an overflow. Both guards below
  // keep any caller's charge/gravity combination inside a stable integrator.
  const maxPull = 0.28;
  const maxVelocity = Math.max(width, height) / 6;
  let frame = null;
  let stopped = false;

  function step() {
    // Repulsion between every pair.
    for (let i = 0; i < nodes.length; i++) {
      const a = nodes[i];
      for (let j = i + 1; j < nodes.length; j++) {
        const b = nodes[j];
        let dx = b.x - a.x;
        let dy = b.y - a.y;
        let distSq = dx * dx + dy * dy;
        if (distSq < 1) {
          dx = (Math.random() - 0.5) * 2;
          dy = (Math.random() - 0.5) * 2;
          distSq = dx * dx + dy * dy;
        }
        // Inverse-square repulsion applied along the offset vector.
        const force = (charge * alpha) / distSq;
        const fx = dx * force;
        const fy = dy * force;
        a.vx += fx;
        a.vy += fy;
        b.vx -= fx;
        b.vy -= fy;
      }
    }

    // Link springs.
    for (const edge of edges) {
      const dx = edge.t.x - edge.s.x;
      const dy = edge.t.y - edge.s.y;
      const dist = Math.max(1, Math.hypot(dx, dy));
      const target = edge.distance || linkDistance;
      const force = ((dist - target) / dist) * linkStrength * alpha * (edge.strength || 1);
      const fx = dx * force;
      const fy = dy * force;
      edge.s.vx += fx;
      edge.s.vy += fy;
      edge.t.vx -= fx;
      edge.t.vy -= fy;
    }

    // Gravity toward the centre keeps disconnected components on screen. It is
    // anisotropic: pulling harder vertically settles the network into the
    // frame's own wide aspect instead of a square blob that has to be shrunk.
    // A node may name its own centre (node.cx/cy), which is how grouped bubble
    // packs hold each group together without any edges to do it.
    for (const node of nodes) {
      const pull = Math.min(maxPull, centerStrength * alpha * (node.gravity ?? 1));
      node.vx += ((node.cx ?? cx) - node.x) * pull;
      node.vy += ((node.cy ?? cy) - node.y) * Math.min(maxPull, pull * aspect);
    }

    // Collision so bubbles never overlap - radius carries meaning here.
    for (let i = 0; i < nodes.length; i++) {
      const a = nodes[i];
      for (let j = i + 1; j < nodes.length; j++) {
        const b = nodes[j];
        const min = (a.r || 6) + (b.r || 6) + collidePadding;
        const dx = b.x - a.x;
        const dy = b.y - a.y;
        const dist = Math.hypot(dx, dy) || 0.01;
        if (dist < min) {
          const push = ((min - dist) / dist) * 0.5;
          const ox = dx * push;
          const oy = dy * push;
          a.x -= ox;
          a.y -= oy;
          b.x += ox;
          b.y += oy;
        }
      }
    }

    for (const node of nodes) {
      if (node.fixed) {
        node.x = node.fx ?? node.x;
        node.y = node.fy ?? node.y;
        node.vx = 0;
        node.vy = 0;
        continue;
      }
      node.vx = clamp(node.vx * velocityDecay, maxVelocity);
      node.vy = clamp(node.vy * velocityDecay, maxVelocity);
      node.x += node.vx;
      node.y += node.vy;
      // Nothing should ever produce a non-finite coordinate, but one would put
      // the whole SVG into an unrecoverable state, so re-seed instead.
      if (!Number.isFinite(node.x) || !Number.isFinite(node.y)) {
        node.x = cx + (Math.random() - 0.5) * width * 0.4;
        node.y = cy + (Math.random() - 0.5) * height * 0.4;
        node.vx = 0;
        node.vy = 0;
      }
    }

    alpha -= alpha * alphaDecay;
  }

  function clamp(value, limit) {
    if (!Number.isFinite(value)) return 0;
    return Math.max(-limit, Math.min(limit, value));
  }

  function loop() {
    if (stopped) return;
    // Several integration steps per frame: settles fast without a visible crawl.
    for (let i = 0; i < 3 && alpha > alphaMin; i++) step();
    onTick?.();
    if (alpha <= alphaMin) {
      stopped = true;
      onEnd?.();
      return;
    }
    frame = requestAnimationFrame(loop);
  }

  // Warm the layout up synchronously before the first paint. rAF is suspended
  // in a background or hidden tab, so a purely animated layout can freeze as an
  // unreadable knot; this guarantees a usable arrangement either way, and the
  // rAF loop below only polishes it.
  for (let i = 0; i < warmup && alpha > alphaMin; i++) step();

  if (alpha <= alphaMin) {
    stopped = true;
  } else {
    frame = requestAnimationFrame(loop);
  }

  return {
    stop() {
      stopped = true;
      if (frame) cancelAnimationFrame(frame);
    },
    reheat(value = 0.7) {
      alpha = value;
      if (stopped) {
        stopped = false;
        frame = requestAnimationFrame(loop);
      }
    },
    get alpha() {
      return alpha;
    },
    edges,
  };
}
