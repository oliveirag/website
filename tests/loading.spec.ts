import { test, expect } from './fixtures';

// What keeps the site fast to load. These check what the page asks for, not how long it takes, so they don't depend on
// the machine.

const PAGES = ['/', '/chatbot', '/top-5', '/thoughts', '/videos'];

for (const path of PAGES) {
  test(`nothing holds up the first paint of ${path}`, async ({ page }) => {
    const beforeLoad: string[] = [];
    let loaded = false;
    page.on('request', (request) => {
      if (!loaded) beforeLoad.push(request.url());
    });
    page.on('load', () => (loaded = true));
    await page.goto(path);

    // In the page as it is served: no stylesheet to wait for, and no script file in the way. Modules don't block.
    const html = await (await page.request.get(path)).text();
    const blocking = await page.evaluate((served) => {
      const head = new DOMParser().parseFromString(served, 'text/html');
      return [...head.querySelectorAll('link[rel="stylesheet"], script[src]:not([type="module"]):not([async]):not([defer])')].map((node) => node.outerHTML);
    }, html);
    expect(blocking).toEqual([]);
    // The text font comes from this site, early.
    const font = page.locator('link[rel="preload"][as="font"][href*="jetbrains-mono"]');
    await expect(font).toHaveCount(1);
    expect(await page.evaluate(async () => (await document.fonts.load('16px "JetBrains Mono"')).length)).toBe(1);
    // The Google tag waits for the page to load.
    expect(beforeLoad.filter((url) => url.includes('googletagmanager') || url.includes('googleapis'))).toEqual([]);
  });
}

test('the grass still is sized for the screen', async ({ page }) => {
  const stills: string[] = [];
  page.on('request', (request) => {
    if (request.url().includes('/grass-')) stills.push(new URL(request.url()).pathname);
  });
  for (const [viewport, size] of [[{ width: 390, height: 844 }, 'small'], [{ width: 1280, height: 800 }, 'medium']] as const) {
    stills.length = 0;
    await page.setViewportSize(viewport);
    await page.goto('/videos');
    await expect.poll(() => stills.length).toBe(2);
    // The one showing first, then the other theme's.
    expect(stills[0]).toContain(`grass-night-${size}`);
    expect(stills[1]).toContain(`grass-day-${size}`);
  }
});

test('no Top 5 poster is bigger than 60 kB', async ({ page }) => {
  await page.goto('/top-5');
  const posters = await page.locator('#sky img').evaluateAll((images) => images.map((image) => image.getAttribute('src')!));
  expect(posters).toHaveLength(15);
  for (const src of posters) expect((await (await page.request.get(src)).body()).length, src).toBeLessThan(60_000);
});
