import { useEffect, useState } from 'react';
import { read, subscribe } from '../scripts/preferences';
import { scenePalettes } from '../scripts/scene-palette';

type GrassModule = typeof import('../designely/Grass');
type Artboard = GrassModule['grassArtboard'];

// A custom property set on :root in Field.astro.
function fieldSetting(name: string) {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
}

// The share of the viewport the grass fills comes from CSS (--field-share), so the band the page lays out
// around and the horizon the scene draws always agree.
function fieldShare() {
  const share = parseFloat(fieldSetting('--field-share'));
  return Number.isFinite(share) ? share : 0.2;
}

// Phones draw at the scene's lighter quality, also set in CSS (--field-quality) next to the share.
function fieldQuality(): 'high' | 'fast' {
  return fieldSetting('--field-quality') === 'fast' ? 'fast' : 'high';
}

// The scene's horizon setting that puts the grass line at the top of the Field band.
// The scene scales its artboard to cover the stage, centred, so on a stage wider than the artboard the
// artboard is taller than the stage and its top and bottom are cropped off. The horizon is measured on
// the artboard, so the crop below the stage has to be added back.
function horizonFor(artboard: Artboard, stageWidth: number, stageHeight: number, share: number) {
  if (stageWidth <= 0 || stageHeight <= 0) return 1 - share;
  const artboardHeight = Math.max(stageHeight, (stageWidth * artboard.height) / artboard.width);
  const croppedBelow = (artboardHeight - stageHeight) / 2;
  const grassOnArtboard = (share * stageHeight + croppedBelow) / artboardHeight;
  return Math.min(1, Math.max(0.5, 1 - grassOnArtboard));
}

function currentHorizon(artboard: Artboard) {
  const stage = document.querySelector<HTMLElement>('.field-stage');
  return horizonFor(artboard, stage?.clientWidth ?? window.innerWidth, stage?.clientHeight ?? window.innerHeight, fieldShare());
}

// Runs once the page has painted and the browser has a moment to spare, so the scene's code never holds up
// the first paint or the page's other scripts starting. A frame callback runs just before a paint, and a task
// queued from it runs just after. Browsers without idle callbacks wait a little instead.
function afterPaint(run: () => void) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let idle = 0;
  const frame = requestAnimationFrame(() => {
    timer = setTimeout(() => {
      if (typeof requestIdleCallback === 'function') idle = requestIdleCallback(run, { timeout: 1000 });
      else timer = setTimeout(run, 100);
    });
  });
  return () => {
    cancelAnimationFrame(frame);
    clearTimeout(timer);
    if (idle) cancelIdleCallback(idle);
  };
}

// Renderers that draw WebGL on the CPU: Chrome's SwiftShader, Windows' Basic Render Driver (no graphics driver,
// common in virtual machines and remote sessions) and Mesa's on Linux. Each frame of the scene takes them
// hundreds of milliseconds, which holds up every scroll, click and animation on the page.
const SOFTWARE_RENDERER = /swiftshader|basic render|llvmpipe|softpipe|software/i;

// Whether this browser can draw the scene: not at all (no WebGL2), only on the CPU, or on a graphics card.
// The test context is let go at once, so it never counts against the browser's limit on live WebGL contexts.
function webGL2Renderer(): 'none' | 'software' | 'hardware' {
  const context = document.createElement('canvas').getContext('webgl2');
  if (!context) return 'none';
  const info = context.getExtension('WEBGL_debug_renderer_info');
  const renderer = String(context.getParameter(info ? info.UNMASKED_RENDERER_WEBGL : context.RENDERER) ?? '');
  context.getExtension('WEBGL_lose_context')?.loseContext();
  return SOFTWARE_RENDERER.test(renderer) ? 'software' : 'hardware';
}

// How much the scene is lightened on this machine. Where frames come slowly (a weak or busy graphics card, a
// high-resolution screen on a laptop) it steps down, one level at a time, until the page keeps up:
// 0 draws the full scene, 1 at one device pixel per CSS pixel, 2 at its fast quality (as on phones) and 3 shows
// the still picture instead. It never steps back up, and the level holds for the rest of the browser session,
// so the next page load starts where this one settled.
type Lightening = 0 | 1 | 2 | 3;
const LIGHTENING_KEY = 'notgui:field-lightening';
// Turns the stepping down off, so the full scene always runs: `localStorage['notgui:full-scene'] = 'true'`.
// For tests, whose headless browser draws in software, and for checking the scene on a slow machine.
const FULL_SCENE_KEY = 'notgui:full-scene';

function storedLightening(): Lightening {
  try {
    const level = Number(sessionStorage.getItem(LIGHTENING_KEY));
    return level === 1 || level === 2 || level === 3 ? level : 0;
  } catch {
    return 0;
  }
}

function storeLightening(level: Lightening) {
  try {
    sessionStorage.setItem(LIGHTENING_KEY, String(level));
  } catch {
    // Storage is blocked: the level holds for this page only.
  }
}

function fullSceneAsked() {
  try {
    return localStorage.getItem(FULL_SCENE_KEY) === 'true';
  } catch {
    return false;
  }
}

// A frame slower than this, at the median, means the page is falling behind: below about 45 frames a second.
const SLOW_FRAME_MS = 22;
// Far slower than this, the level in between is skipped: below 20 frames a second it wouldn't be enough.
const VERY_SLOW_FRAME_MS = 50;
// Frames after the scene starts or changes that don't count, while it compiles and settles.
const SETTLING_FRAMES = 10;
// How long a stretch of frames is judged over.
const JUDGED_MS = 1000;

// The next level for a median frame time, or null while the page keeps up.
function lighter(level: Lightening, medianMs: number): Lightening | null {
  if (medianMs <= SLOW_FRAME_MS || level === 3) return null;
  // At one device pixel per CSS pixel already, capping the resolution changes nothing.
  let next = (level === 0 && window.devicePixelRatio <= 1 ? 2 : level + 1) as Lightening;
  if (medianMs > VERY_SLOW_FRAME_MS && next < 3) next = (next + 1) as Lightening;
  return next;
}

// Watches how fast frames come while the scene runs, and calls `slow` with the median frame time of a stretch
// that fell behind. A hidden tab pauses the watch, since its frames stop altogether.
function watchFrames(slow: (medianMs: number) => void) {
  let frame = 0;
  let last = 0;
  let seen = 0;
  let intervals: number[] = [];
  let judgedFrom = 0;
  const restart = () => {
    last = 0;
    seen = 0;
    intervals = [];
  };
  const tick = (now: number) => {
    frame = requestAnimationFrame(tick);
    seen++;
    if (last && seen > SETTLING_FRAMES) {
      if (!intervals.length) judgedFrom = last;
      intervals.push(now - last);
      if (now - judgedFrom >= JUDGED_MS && intervals.length >= 8) {
        const sorted = intervals.sort((a, b) => a - b);
        const median = sorted[Math.floor(sorted.length / 2)]!;
        intervals = [];
        if (median > SLOW_FRAME_MS) {
          cancelAnimationFrame(frame);
          slow(median);
          return;
        }
      }
    }
    last = now;
  };
  frame = requestAnimationFrame(tick);
  document.addEventListener('visibilitychange', restart);
  return () => {
    cancelAnimationFrame(frame);
    document.removeEventListener('visibilitychange', restart);
  };
}

// The Grass scene behind the whole viewport: its sky fills the screen and its grass fills the Field band.
// The scene's code loads only after the page has first painted, and only where WebGL2 can draw it on a graphics
// card. Until it draws the Field's CSS sky shows; without WebGL2, or with WebGL2 drawn in software, a still
// picture of the grass fills the band instead. Where frames come slowly the scene lightens itself (see
// Lightening above), down to the still picture.
// A theme change sends the new palette to the running scene, which updates in place.
// The scene holds still while the band is off screen (under the Intro, the Field waits below the screen).
// The scene itself also holds still in a hidden tab and under reduced motion.
export default function FieldScene() {
  const [theme, setTheme] = useState(() => read('theme'));
  const [grassModule, setGrassModule] = useState<GrassModule | null>(null);
  const [unavailable, setUnavailable] = useState(false);
  const [horizon, setHorizon] = useState(() => 1 - fieldShare());
  const [quality, setQuality] = useState(fieldQuality);
  const [bandShown, setBandShown] = useState(true);
  const [lightening, setLightening] = useState<Lightening>(() => (fullSceneAsked() ? 0 : storedLightening()));

  useEffect(() => subscribe('theme', setTheme), []);

  useEffect(() => {
    let cancelled = false;
    const cancel = afterPaint(() => {
      // Without WebGL2 the scene's code would download only to find it can't start, and drawn in software it
      // would hold up the whole page. A session that already settled on the still picture doesn't load it either.
      const renderer = webGL2Renderer();
      const fullScene = fullSceneAsked();
      if (renderer === 'none' || (!fullScene && (renderer === 'software' || storedLightening() === 3))) return setUnavailable(true);
      import('../designely/Grass').then(
        (loaded) => {
          if (cancelled) return;
          // The stage will fill the window, so the horizon is right from the scene's first frame.
          setHorizon(currentHorizon(loaded.grassArtboard));
          setGrassModule(loaded);
        },
        () => !cancelled && setUnavailable(true),
      );
    });
    return () => {
      cancelled = true;
      cancel();
    };
  }, []);

  useEffect(() => {
    const update = () => {
      if (grassModule) setHorizon(currentHorizon(grassModule.grassArtboard));
      setQuality(fieldQuality());
    };
    update();
    window.addEventListener('resize', update);
    return () => window.removeEventListener('resize', update);
  }, [grassModule]);

  useEffect(() => {
    const band = document.getElementById('field');
    if (!band || typeof IntersectionObserver === 'undefined') return;
    // Below the screen the band's top edge touches the screen's bottom edge, which counts as intersecting, so
    // only some of the band showing counts as shown. The second threshold makes that change report itself.
    const observer = new IntersectionObserver((entries) => setBandShown(entries[entries.length - 1]!.intersectionRatio > 0), {
      threshold: [0, 0.01],
    });
    observer.observe(band);
    return () => observer.disconnect();
  }, []);

  // Judges the frames only while the scene is moving: held still (under the Intro, or under reduced motion) it
  // draws next to nothing, and a frame's time says nothing about it.
  const running = Boolean(grassModule) && !unavailable && bandShown && lightening < 3;
  useEffect(() => {
    if (!running || fullSceneAsked() || matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    return watchFrames((medianMs) => {
      const next = lighter(lightening, medianMs);
      if (next === null) return;
      storeLightening(next);
      setLightening(next);
    });
  }, [running, lightening]);

  const still = unavailable || lightening === 3;
  // The other theme's still joins once the page has loaded and the browser is idle, or as soon as it's asked for.
  const [bothStills, setBothStills] = useState(false);
  useEffect(() => {
    if (!still || bothStills) return;
    let cancel: (() => void) | undefined;
    const add = () => {
      cancel = afterPaint(() => setBothStills(true));
    };
    if (document.readyState === 'complete') add();
    else window.addEventListener('load', add, { once: true });
    return () => {
      window.removeEventListener('load', add);
      cancel?.();
    };
  }, [still, bothStills]);

  const palette = scenePalettes[theme].field;
  const Grass = grassModule?.default;
  const shownQuality = lightening >= 2 ? 'fast' : quality;
  // data-palette and data-quality say which palette and quality the scene was last given, for anyone checking
  // from outside.
  return (
    <div data-palette={theme} data-quality={shownQuality} data-lightening={lightening}>
      {Grass && !still && (
        <Grass
          className="field-stage"
          style={{ position: 'absolute', left: 0, right: 0, bottom: 0, width: '100%', height: '100vh', aspectRatio: 'auto' }}
          horizon={horizon}
          baseColour={palette.grassBase}
          tipColour={palette.grassTip}
          dryColour={palette.dry}
          flowerColour={palette.flower}
          flowers={palette.flowers}
          skyTop={palette.skyTop}
          horizonColour={palette.horizonColour}
          quality={shownQuality}
          pixelRatioMax={lightening >= 1 ? 1 : undefined}
          pointerPush
          paused={!bandShown}
          onUnavailable={() => setUnavailable(true)}
        />
      )}
      {still && (
        <>
          {(theme === 'night' || bothStills) && <div className="field-still field-still-night" />}
          {(theme === 'day' || bothStills) && <div className="field-still field-still-day" />}
        </>
      )}
    </div>
  );
}
