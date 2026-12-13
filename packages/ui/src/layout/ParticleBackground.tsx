import React from "react";

const REDUCED_MOTION_QUERY = "(prefers-reduced-motion: reduce)";

/**
 * Ambient firefly-like particle background using canvas.
 * Lightweight alternative to tsParticles for the initial build.
 * Renders warm green organic dots that drift slowly.
 */
export function ParticleBackground() {
  const canvasRef = React.useRef<HTMLCanvasElement>(null);
  const [reduced, setReduced] = React.useState(() => {
    try {
      return typeof window.matchMedia === "function" && window.matchMedia(REDUCED_MOTION_QUERY).matches;
    } catch {
      return false;
    }
  });

  React.useEffect(() => {
    let query: MediaQueryList;
    try {
      if (typeof window.matchMedia !== "function") return;
      query = window.matchMedia(REDUCED_MOTION_QUERY);
    } catch {
      return;
    }
    const onChange = () => setReduced(query.matches);
    onChange();
    if (typeof query.addEventListener !== "function") return;
    query.addEventListener("change", onChange);
    return () => query.removeEventListener("change", onChange);
  }, []);

  React.useEffect(() => {
    if (reduced) return;
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    let animationId: number | null = null;
    let particles: Array<{
      x: number;
      y: number;
      vx: number;
      vy: number;
      r: number;
      alpha: number;
      alphaDir: number;
    }> = [];

    function resize() {
      if (!canvas) return;
      canvas.width = window.innerWidth;
      canvas.height = window.innerHeight;
    }

    function init() {
      resize();
      const count = Math.floor((canvas!.width * canvas!.height) / 25000);
      particles = Array.from({ length: Math.min(count, 60) }, () => ({
        x: Math.random() * canvas!.width,
        y: Math.random() * canvas!.height,
        vx: (Math.random() - 0.5) * 0.3,
        vy: (Math.random() - 0.5) * 0.3,
        r: Math.random() * 2 + 1,
        alpha: Math.random() * 0.3 + 0.05,
        alphaDir: (Math.random() - 0.5) * 0.005,
      }));
    }

    function animate() {
      animationId = null;
      if (document.visibilityState === "hidden") return;
      if (!ctx || !canvas) return;
      ctx.clearRect(0, 0, canvas.width, canvas.height);

      for (const p of particles) {
        p.x += p.vx;
        p.y += p.vy;
        p.alpha += p.alphaDir;

        if (p.alpha <= 0.03 || p.alpha >= 0.35) p.alphaDir *= -1;
        if (p.x < -10) p.x = canvas.width + 10;
        if (p.x > canvas.width + 10) p.x = -10;
        if (p.y < -10) p.y = canvas.height + 10;
        if (p.y > canvas.height + 10) p.y = -10;

        ctx.beginPath();
        ctx.arc(p.x, p.y, p.r, 0, Math.PI * 2);
        ctx.fillStyle = `rgba(124, 179, 66, ${p.alpha})`;
        ctx.fill();

        // Glow
        ctx.beginPath();
        ctx.arc(p.x, p.y, p.r * 3, 0, Math.PI * 2);
        ctx.fillStyle = `rgba(124, 179, 66, ${p.alpha * 0.15})`;
        ctx.fill();
      }

      animationId = requestAnimationFrame(animate);
    }

    init();
    function onVisibilityChange() {
      if (document.visibilityState === "hidden") {
        if (animationId !== null) cancelAnimationFrame(animationId);
        animationId = null;
      } else if (animationId === null) {
        animationId = requestAnimationFrame(animate);
      }
    }

    onVisibilityChange();
    window.addEventListener("resize", resize);
    document.addEventListener("visibilitychange", onVisibilityChange);

    return () => {
      if (animationId !== null) cancelAnimationFrame(animationId);
      window.removeEventListener("resize", resize);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [reduced]);

  if (reduced) return null;
  return (
    <canvas
      ref={canvasRef}
      className="fixed inset-0 pointer-events-none"
      style={{ zIndex: 0 }}
      aria-hidden="true"
    />
  );
}
