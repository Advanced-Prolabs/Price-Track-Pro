import { randomInt } from "node:crypto";

/**
 * Humanisation.
 *
 * Retailers block obvious automation, so the browser is configured to look like
 * a normal desktop session: a current Chrome user agent, an Australian locale
 * and timezone, a plausible viewport, real language headers, and small random
 * pauses between actions. This is not about evading a paywall or a CAPTCHA for
 * a logged-in user; it is about not tripping naive bot filters on public pages.
 * When a site still refuses access the engine reports ACCESS_RESTRICTED and
 * never pretends to have a price.
 */

export interface BrowserProfile {
  userAgent: string;
  viewport: { width: number; height: number };
  screen: { width: number; height: number };
  deviceScaleFactor: number;
  locale: string;
  timezoneId: string;
  languages: string[];
  platform: string;
  colorScheme: "light" | "dark";
  hardwareConcurrency: number;
  deviceMemory: number;
  webglVendor: string;
  webglRenderer: string;
}

/** Current stable Chrome releases on desktop platforms. */
const USER_AGENTS: string[] = [
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36",
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36",
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36",
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36",
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36",
];

const VIEWPORTS: Array<{ width: number; height: number }> = [
  { width: 1920, height: 1080 },
  { width: 1536, height: 864 },
  { width: 1440, height: 900 },
  { width: 1366, height: 768 },
  { width: 1600, height: 900 },
];

const WEBGL_VENDORS = ["Google Inc. (Intel)", "Google Inc. (NVIDIA Corporation)", "Google Inc. (Apple)"];

function pick<T>(items: T[]): T {
  return items[randomInt(0, items.length)]!;
}

/** Builds a fresh, internally consistent browser profile. */
export function createBrowserProfile(options: { locale?: string; timezoneId?: string } = {}): BrowserProfile {
  const viewport = pick(VIEWPORTS);
  const userAgent = pick(USER_AGENTS);
  const isMac = userAgent.includes("Macintosh");
  const isLinux = userAgent.includes("Linux");
  return {
    userAgent,
    viewport,
    screen: { width: viewport.width, height: viewport.height + randomInt(0, 120) },
    deviceScaleFactor: pick([1, 1, 1, 2]),
    locale: options.locale ?? "en-AU",
    timezoneId: options.timezoneId ?? "Australia/Sydney",
    languages: ["en-AU", "en-GB", "en"],
    platform: isMac ? "MacIntel" : isLinux ? "Linux x86_64" : "Win32",
    colorScheme: pick(["light", "light", "dark"]),
    hardwareConcurrency: pick([4, 8, 8, 12, 16]),
    deviceMemory: pick([8, 8, 16]),
    webglVendor: pick(WEBGL_VENDORS),
    webglRenderer: "ANGLE (Intel, Intel(R) Iris(R) Xe Graphics, OpenGL 4.6)",
  };
}

/**
 * A tiny init script that patches the most common headless tells:
 * navigator.webdriver, missing plugins, wrong language list, and a WebGL
 * renderer that reports "SwiftShader".
 */
export function buildInitScript(profile: BrowserProfile): string {
  return `
    Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
    Object.defineProperty(navigator, 'languages', { get: () => ${JSON.stringify(profile.languages)} });
    Object.defineProperty(navigator, 'language', { get: () => ${JSON.stringify(profile.locale)} });
    Object.defineProperty(navigator, 'platform', { get: () => ${JSON.stringify(profile.platform)} });
    Object.defineProperty(navigator, 'hardwareConcurrency', { get: () => ${profile.hardwareConcurrency} });
    Object.defineProperty(navigator, 'deviceMemory', { get: () => ${profile.deviceMemory} });
    Object.defineProperty(navigator, 'plugins', {
      get: () => {
        const plugins = [
          { name: 'Chrome PDF Plugin', filename: 'internal-pdf-viewer', description: 'Portable Document Format' },
          { name: 'Chrome PDF Viewer', filename: 'mhjfbmdgcfjbbpaeojofohoefgiehjai', description: '' },
          { name: 'Native Client', filename: 'internal-nacl-plugin', description: '' },
        ];
        plugins.item = (i) => plugins[i] || null;
        plugins.namedItem = (n) => plugins.find((p) => p.name === n) || null;
        plugins.refresh = () => {};
        return plugins;
      },
    });
    if (navigator.permissions && navigator.permissions.query) {
      const originalQuery = navigator.permissions.query.bind(navigator.permissions);
      navigator.permissions.query = (params) => (
        params && params.name === 'notifications'
          ? Promise.resolve({ state: Notification.permission, onchange: null })
          : originalQuery(params)
      );
    }
    const getParameter = WebGLRenderingContext.prototype.getParameter;
    WebGLRenderingContext.prototype.getParameter = function (parameter) {
      if (parameter === 37445) return ${JSON.stringify(profile.webglVendor)};
      if (parameter === 37446) return ${JSON.stringify(profile.webglRenderer)};
      return getParameter.apply(this, [parameter]);
    };
    window.chrome = window.chrome || { runtime: {} };
  `;
}

/** A small, human-like pause. Bounded so total run time stays predictable. */
export function humanPauseMs(base = 350, jitter = 550): number {
  return base + randomInt(0, jitter);
}

/** Types a value into a field character by character, like a person would. */
export async function humanType(
  type: (text: string, options?: { delay?: number }) => Promise<void>,
  text: string,
): Promise<void> {
  await type(text, { delay: randomInt(35, 110) });
}

/** A gentle, natural-looking scroll so lazy-loaded price blocks render. */
export async function humanScroll(steps: number): Promise<Array<{ x: number; y: number }>> {
  const offsets: Array<{ x: number; y: number }> = [];
  for (let index = 1; index <= steps; index += 1) {
    offsets.push({ x: randomInt(0, 24), y: randomInt(180, 520) * index });
  }
  return offsets;
}
