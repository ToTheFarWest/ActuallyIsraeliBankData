import { CompanyTypes, createScraper, type Scraper, type ScraperCredentials } from 'israeli-bank-scrapers';
import otsarHahayalModule from 'israeli-bank-scrapers/lib/scrapers/otsar-hahayal.js';
import { waitUntilElementFound } from 'israeli-bank-scrapers/lib/helpers/elements-interactions.js';
import puppeteer from 'puppeteer';
import { addExtra } from 'puppeteer-extra';
import StealthPlugin from 'puppeteer-extra-plugin-stealth';

// Isracard (and other sites) reject Puppeteer's default fingerprint with HTTP 403 before the login page
// loads. The stealth plugin hides the usual automation signals.
const stealthPuppeteer = addExtra(puppeteer as unknown as Parameters<typeof addExtra>[0]);
stealthPuppeteer.use(StealthPlugin());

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
            waitUntilElementFound(this.page, '#portal-exit-portal', true),
        ]);
        return options;
    }
}

export async function createBankScraper(companyId: CompanyTypes, startDate: Date): Promise<Scraper<ScraperCredentials>> {
    // The library closes this browser once scraping finishes.
    const browser = await stealthPuppeteer.launch({
        headless: true,
        args: [
            '--no-sandbox',
            '--disable-setuid-sandbox',
            '--disable-dev-shm-usage',
        ],
    });

    const options = {
        companyId,
        startDate,
        browser,
        verbose: true, // Set to true to include more debug info in the output
        defaultTimeout: 60000, // Set a custom timeout for navigation (default is 30000 ms)
        navigationRetryCount: 3, // Number of times to retry navigation on failure
    };

    if (companyId === CompanyTypes.otsarHahayal) {
        return new PatchedOtsarHahayalScraper(options) as unknown as Scraper<ScraperCredentials>;
    }
    return createScraper(options);
}
