import puppeteer, { type Browser, type LaunchOptions, type Page } from 'puppeteer';
import { SCREENSHOT_ANTIDETECT, type ScreenshotAntidetect } from '../constants';
import * as log from '../log';

function delay(time: number) {
    return new Promise(function (resolve) {
        setTimeout(resolve, time);
    });
}

/** Keep a native import() so tsc's CommonJS emit does not rewrite it to require(). rebrowser-puppeteer is ESM-only. */
const importEsm = new Function('specifier', 'return import(specifier)') as <T>(
    specifier: string,
) => Promise<T>;

let stealthReady = false;

function missingChrome(err: unknown): boolean {
    return err instanceof Error && /Could not find Chrome/i.test(err.message);
}

async function launchBrowser(
    executablePath: string | undefined,
    mode: ScreenshotAntidetect,
): Promise<Browser> {
    const hideAutomation = mode !== 'off';
    const options: LaunchOptions = {
        ...(executablePath ? { executablePath } : {}),
        args: [
            '--no-sandbox',
            '--window-size=1920,1080',
            '--ignore-certificate-errors',
            '--ignore-certificate-errors-spki-list',
            '--disable-dev-shm-usage',
            ...(hideAutomation ? ['--disable-blink-features=AutomationControlled'] : []),
        ],
        ...(hideAutomation ? { ignoreDefaultArgs: ['--enable-automation'] } : {}),
        defaultViewport: {
            width: 1600,
            height: 800,
        },
        timeout: 0,
        headless: true,
    };

    if (mode === 'rebrowser') {
        log.info('Screenshot browser: rebrowser-puppeteer');
        const rebrowser = await importEsm<typeof import('rebrowser-puppeteer')>('rebrowser-puppeteer');
        try {
            return (await rebrowser.default.launch(options as never)) as unknown as Browser;
        } catch (err) {
            if (executablePath || !missingChrome(err)) throw err;
            const fallback = await puppeteer.executablePath();
            log.warn(`rebrowser's Chrome is not installed; using Puppeteer's Chrome at ${fallback}`);
            return (await rebrowser.default.launch({
                ...options,
                executablePath: fallback,
            } as never)) as unknown as Browser;
        }
    }

    if (mode === 'stealth') {
        log.info('Screenshot browser: puppeteer-extra stealth');
        const extraMod = await import('puppeteer-extra');
        const extra = extraMod.default;
        if (!stealthReady) {
            const stealthMod = await import('puppeteer-extra-plugin-stealth');
            // The plugin's UA evasion still claims an old Chrome build, which Cloudflare treats as a mismatch.
            const stealth = stealthMod.default();
            stealth.enabledEvasions.delete('user-agent-override');
            extra.use(stealth);
            stealthReady = true;
        }
        return extra.launch(options);
    }

    return puppeteer.launch(options);
}

/** Drop the HeadlessChrome token without inventing a different browser version. */
async function useHeadedUserAgent(page: Page): Promise<void> {
    const current = await page.evaluate(() => navigator.userAgent);
    const cleaned = current.replace('HeadlessChrome/', 'Chrome/');
    if (cleaned !== current) {
        await page.setUserAgent({ userAgent: cleaned });
    }
}

/** Title or a short label when the document is a Cloudflare interstitial; null when it is the map. */
async function cloudflareChallenge(page: Page): Promise<string | null> {
    return page.evaluate(() => {
        const title = document.title ?? '';
        const challenged =
            /just a moment/i.test(title) ||
            /attention required/i.test(title) ||
            document.querySelector(
                '#challenge-running, #cf-challenge-running, #challenge-form, .cf-turnstile',
            ) != null ||
            [...document.querySelectorAll('iframe')].some((frame) =>
                (frame.getAttribute('src') ?? '').includes('challenges.cloudflare.com'),
            );
        return challenged ? title || 'Cloudflare challenge' : null;
    });
}

export async function captureScreenshot(hex: string, url: string): Promise<Uint8Array> {
    const executablePath = process.env.PUPPETEER_EXECUTABLE_PATH || undefined;
    const mode = SCREENSHOT_ANTIDETECT;
    let browser: Browser;
    try {
        browser = await launchBrowser(executablePath, mode);
    } catch (launchErr: unknown) {
        log.warn(
            `Screenshot skipped (Chrome not available): ${launchErr instanceof Error ? launchErr.message : launchErr}`,
        );
        return new Uint8Array(0);
    }

    try {
        const page = await browser.newPage();
        if (mode !== 'off') await useHeadedUserAgent(page);

        page.setDefaultNavigationTimeout(0);
        await page.goto(url, { waitUntil: 'networkidle2' });

        let challenge = await cloudflareChallenge(page);
        const deadline = Date.now() + 20000;
        while (challenge && Date.now() < deadline) {
            await delay(1000);
            challenge = await cloudflareChallenge(page);
        }
        if (challenge) {
            log.warn(
                `Screenshot blocked by a Cloudflare challenge (${challenge}); not saving the captcha page`,
            );
            return new Uint8Array(0);
        }

        await delay(4000);

        await page.evaluate(() => {
            let attribution = document.querySelector('div.ol-attribution');
            attribution?.parentNode?.removeChild(attribution);
        });

        await page.evaluate(() => {
            let sidebar = document.querySelector('#selected_infoblock');
            sidebar?.parentNode?.removeChild(sidebar);
        });

        await page.evaluate(() => {
            document.getElementById('altitude_chart')?.remove();
            document.querySelectorAll('.ol-scale-line, .ol-scale-bar').forEach((el) => el.remove());
        });

        let screenshotData = await page.screenshot({
            clip: {
                x: 200,
                y: 0,
                width: 1200,
                height: 800,
            },
            quality: 100,
            type: 'jpeg',
        });

        return screenshotData;
    } catch (err: unknown) {
        log.warn(`Screenshot failed: ${err instanceof Error ? err.message : err}`);
        return new Uint8Array(0);
    } finally {
        await browser.close();
    }
}
