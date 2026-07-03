import './shim.ts';
import { CompanyTypes, createScraper, Scraper, ScraperCredentials, ScraperOptions, ScraperScrapingResult } from 'israeli-bank-scrapers';
import { type AppConfig, AppConfigSchema, type BankConfig } from './config.ts';
import { type ActualTransaction, ActualTransactionSchema } from './types.ts';
import { type TransactionsAccount } from 'israeli-bank-scrapers/lib/transactions.js';
import api from '@actual-app/api'
import * as fs from 'fs'


async function getTransactionsAccountsFromBank(companyId: CompanyTypes, credentials: ScraperCredentials): Promise<TransactionsAccount[]> {

    // Scrape only the last month of transactions to speed up the scraping process.
    const oneMonthAgo = new Date();
    oneMonthAgo.setMonth(oneMonthAgo.getMonth() - 1);

    const options: ScraperOptions = {
        companyId: companyId,
        startDate: oneMonthAgo,
        showBrowser: false,
        verbose: true, // Set to true to include more debug info in the output
        defaultTimeout: 60000, // Set a custom timeout for navigation (default is 30000 ms)
        args: [
            '--no-sandbox',
            '--disable-setuid-sandbox',
            '--disable-dev-shm-usage',
        ],
        navigationRetryCount: 3, // Number of times to retry navigation on failure
    };

    const scraper: Scraper<ScraperCredentials> = createScraper(options);

    const scrapeResult: ScraperScrapingResult = await scraper.scrape(credentials);

    if (!scrapeResult.success) {
        throw new Error(`Scraping failed for bank ${companyId}: ${scrapeResult.errorType} - ${scrapeResult.errorMessage}`);
    }

    if (!scrapeResult.accounts || scrapeResult.accounts.length === 0) {
        console.warn(`Scraping succeeded for bank ${companyId} but no accounts were found.`);
        return [];
    }

    return scrapeResult.accounts;
}

async function mapAccountsToTargets(accounts: TransactionsAccount[], targets: BankConfig['targets']): Promise<{ [actualAccountId: string]: TransactionsAccount[] }> {
    const mappedAccounts: { [actualAccountId: string]: TransactionsAccount[] } = {};

    for (const target of targets) {
        const matchingAccounts = target.accounts === "all"
            ? accounts
            : (() => {
                const allowedSet = new Set(target.accounts);
                return accounts.filter(acc => allowedSet.has(acc.accountNumber));
            })();
        if (matchingAccounts.length === 0) {
            console.warn(`No matching accounts found for target with actualAccountId ${target.actualAccountId}`);
            continue;
        }
        mappedAccounts[target.actualAccountId] = matchingAccounts;
    }

    return mappedAccounts
}

async function addTransactionsToActual(actualAccountId: string, accounts: TransactionsAccount[]): Promise<void> {
    for (const account of accounts) {
        console.log(`Adding transactions for account ${account.accountNumber} to Actual account ${actualAccountId}...`);

        const transactions: ActualTransaction[] = [];

        for (const txn of account.txns) {
            const actualTransaction: ActualTransaction = {
                imported_id: txn.identifier?.toString(),
                date: txn.date.split('T')[0],
                amount: api.utils.amountToInteger(txn.chargedAmount),
                payee_name: txn.description,
                account: actualAccountId
            };
            ActualTransactionSchema.parse(actualTransaction);
            transactions.push(actualTransaction);
        }

        try {
            await api.importTransactions(actualAccountId, transactions);
            console.log(`Successfully imported transactions for account ${account.accountNumber} to Actual account ${actualAccountId}`);
        } catch (err) {
            if (err instanceof Error) {
                console.error(`Failed to import transactions for account ${account.accountNumber} to Actual account ${actualAccountId}:`, err.message);
            } else {
                console.error(`Failed to import transactions for account ${account.accountNumber} to Actual account ${actualAccountId}:`, err);
            }
        }
    }
}

async function main(): Promise<void> {
    try {
        const rawJSON = JSON.parse(fs.readFileSync('config.json', 'utf-8'));
        const configData = AppConfigSchema.parse(rawJSON);

        console.log('Initializing Actual API with provided configuration...');
        const { init, budget } = configData.actual;
        await api.init(init);
        await api.downloadBudget(budget.syncId, { password: budget.password });

        const results = await Promise.allSettled(
            Object.entries(configData.banks).map(async ([companyIdStr, bankConfig]) => {
                const companyId = companyIdStr as CompanyTypes;
                const transactionsAccounts = await getTransactionsAccountsFromBank(companyId, bankConfig.credentials);
                const mappedAccounts = await mapAccountsToTargets(transactionsAccounts, bankConfig.targets);

                for (const [actualAccountId, accounts] of Object.entries(mappedAccounts)) {
                    await addTransactionsToActual(actualAccountId, accounts);
                }
            })
        );

        results.forEach((result, i) => {
            if (result.status === 'rejected') {
                const companyId = Object.keys(configData.banks)[i];
                console.error(`Bank ${companyId} failed:`, result.reason);
            }
        });
    } catch (err: unknown) {
        console.error('Unexpected error:', err instanceof Error ? err.message : err);
    } finally {
        // Always shut down, even if something above failed.
        console.log('Shutting down Actual API...');
        await api.shutdown();
    }
}
main();