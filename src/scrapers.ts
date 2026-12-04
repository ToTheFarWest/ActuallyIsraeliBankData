import { CompanyTypes, createScraper, type Scraper, type ScraperCredentials, type ScraperOptions } from 'israeli-bank-scrapers';
import otsarHahayalModule from 'israeli-bank-scrapers/lib/scrapers/otsar-hahayal.js';
import { waitUntilElementFound } from 'israeli-bank-scrapers/lib/helpers/elements-interactions.js';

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

// Isracard's bot protection answers HTTP 403 when the browser cache is disabled, which the library does
// for every page. Turning the cache back on is enough to get the login page again.
const CACHE_SENSITIVE_COMPANIES = new Set<CompanyTypes>([CompanyTypes.isracard, CompanyTypes.amex]);

export function createBankScraper(companyId: CompanyTypes, startDate: Date): Scraper<ScraperCredentials> {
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
        preparePage: CACHE_SENSITIVE_COMPANIES.has(companyId)
            ? page => page.setCacheEnabled(true)
            : undefined,
    };

    if (companyId === CompanyTypes.otsarHahayal) {
        return new PatchedOtsarHahayalScraper(options) as unknown as Scraper<ScraperCredentials>;
    }
    return createScraper(options);
}
