import { CompanyTypes, createScraper, type Scraper, type ScraperCredentials, type ScraperOptions } from 'israeli-bank-scrapers';
import otsarHahayalModule from 'israeli-bank-scrapers/lib/scrapers/otsar-hahayal.js';
import { waitUntilElementFound } from 'israeli-bank-scrapers/lib/helpers/elements-interactions.js';
import * as fs from 'fs';
import * as path from 'path';

// Where a screenshot of the browser is saved when a bank fails. data/ is a mounted volume in Docker.
const FAILURE_SCREENSHOT_DIR = 'data';

// Failure screenshots older than this are deleted, so they don't pile up in data/.
const FAILURE_SCREENSHOT_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

function pruneOldFailureScreenshots(): void {
    const cutoff = Date.now() - FAILURE_SCREENSHOT_MAX_AGE_MS;
    for (const name of fs.readdirSync(FAILURE_SCREENSHOT_DIR)) {
        if (!/^failure-.*\.png$/.test(name)) {
            continue;
        }
        const file = path.join(FAILURE_SCREENSHOT_DIR, name);
        try {
            if (fs.statSync(file).mtimeMs < cutoff) {
                fs.unlinkSync(file);
            }
        } catch (err) {
            console.warn(`Could not remove old failure screenshot ${file}:`, err instanceof Error ? err.message : err);
        }
    }
}

// The new portal can take a while to render after login, so give it longer than the default page timeout.
const OTSAR_POST_LOGIN_TIMEOUT_MS = 120000;

// The library ships CommonJS, so under nodenext the default import is the whole module.exports object.
const OtsarHahayalScraper = otsarHahayalModule.default;

// Otsar HaHayal's new portal lands on /PortalNG/shell/#/accountSummary but no longer renders any of the
// elements the library waits for after login (#card-header, #account_num, ...), so the login times out.
// Also accept the portal's exit button as a sign that login finished.
class PatchedOtsarHahayalScraper extends OtsarHahayalScraper {
    getLoginOptions(credentials: Parameters<InstanceType<typeof OtsarHahayalScraper>['getLoginOptions']>[0]) {
        const options = super.getLoginOptions(credentials);
        const originalPostAction = options.postAction;
        options.postAction = () => Promise.any([
            originalPostAction?.(),
            waitUntilElementFound(this.page, '#portal-exit-portal', true, OTSAR_POST_LOGIN_TIMEOUT_MS),
        ]);
        return options;
    }
}

// Isracard's bot protection answers HTTP 403 when the browser cache is disabled, which the library does
// for every page. Turning the cache back on is enough to get the login page again.
const CACHE_SENSITIVE_COMPANIES = new Set<CompanyTypes>([CompanyTypes.isracard, CompanyTypes.amex]);

export function createBankScraper(companyId: CompanyTypes, startDate: Date): Scraper<ScraperCredentials> {
    fs.mkdirSync(FAILURE_SCREENSHOT_DIR, { recursive: true });
    pruneOldFailureScreenshots();
    const timestamp = new Date().toISOString().replace(/[:.]/g, '-');

    const options: ScraperOptions = {
        companyId,
        startDate,
        showBrowser: false,
        verbose: true, // Set to true to include more debug info in the output
        defaultTimeout: 60000, // Set a custom timeout for navigation (default is 30000 ms)
        args: [
            '--no-sandbox',
            '--disable-setuid-sandbox',
            '--disable-dev-shm-usage',
        ],
        navigationRetryCount: 3, // Number of times to retry navigation on failure
        storeFailureScreenShotPath: path.join(FAILURE_SCREENSHOT_DIR, `failure-${companyId}-${timestamp}.png`),
        preparePage: CACHE_SENSITIVE_COMPANIES.has(companyId)
            ? page => page.setCacheEnabled(true)
            : undefined,
    };

    if (companyId === CompanyTypes.otsarHahayal) {
        return new PatchedOtsarHahayalScraper(options) as unknown as Scraper<ScraperCredentials>;
    }
    return createScraper(options);
}
