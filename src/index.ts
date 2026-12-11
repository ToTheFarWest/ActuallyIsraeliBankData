import './shim.ts';
import { CompanyTypes, Scraper, ScraperCredentials, ScraperScrapingResult } from 'israeli-bank-scrapers';
import { createBankScraper } from './scrapers.ts';
import { type AppConfig, AppConfigSchema, type BankConfig } from './config.ts';
import { type ActualTransaction, ActualTransactionSchema } from './types.ts';
import { type TransactionsAccount } from 'israeli-bank-scrapers/lib/transactions.js';
import * as fs from 'fs'
import { createHash } from 'node:crypto';

// @actual-app/api is loaded only after all banks are scraped: with it loaded and connected in the same process,
// the click on Otsar HaHayal's login button does nothing and the login times out. Never import it statically.
type ActualApi = typeof import('@actual-app/api');

// Some banks (e.g. Otsar HaHayal) return transactions without an identifier, so Actual can only match them
// fuzzily and a repeat import may create duplicates. Build a stable ID from the transaction's content instead.
// `occurrence` tells apart identical transactions on the same day (0 for the first, 1 for the second, ...).
function generateImportedId(companyId: CompanyTypes, accountNumber: string, date: string, amount: number, description: string, occurrence: number): string {
    const hash = createHash('sha256').update(`${date}|${amount}|${description}|${occurrence}`).digest('hex').slice(0, 24);
    return `gen-${companyId}-${accountNumber}-${hash}`;
}

// Banks whose transaction identifier is a reference number that repeats across transactions (Otsar HaHayal uses the
// same reference for recurring card payments). Actual matches imports by ID first, so a reused reference would be
// matched to an old transaction and the new one would never be imported. For these banks, add the date and amount.
const NON_UNIQUE_IDENTIFIER_BANKS = new Set<CompanyTypes>([CompanyTypes.otsarHahayal]);

// Transactions imported before the composite IDs were introduced carry the bare reference as their imported_id.
// Actual skips fuzzy matching for rows that already have a different ID, so for those rows keep the bare
// reference to avoid importing them twice. Deleted rows are included, so that a transaction deleted by hand
// still matches its deleted row (see reimportDeleted below). Keyed by `${imported_id}|${date}|${amount}`.
async function getLegacyIdKeys(api: ActualApi, actualAccountId: string, dates: string[]): Promise<Set<string>> {
    if (dates.length === 0) {
        return new Set();
    }
    const sorted = [...dates].sort();
    const query = api.q('transactions')
        .filter({ account: actualAccountId, date: { $gte: sorted[0], $lte: sorted[sorted.length - 1] } })
        .select(['imported_id', 'date', 'amount'])
        .withDead();
    const { data } = await api.aqlQuery(query) as { data: { imported_id: string | null; date: string; amount: number }[] };
    return new Set(data
        .filter(t => t.imported_id)
        .map(t => `${t.imported_id}|${t.date}|${t.amount}`));
}

async function getTransactionsAccountsFromBank(companyId: CompanyTypes, credentials: ScraperCredentials): Promise<TransactionsAccount[]> {

    // Scrape only the last month of transactions to speed up the scraping process.
    const oneMonthAgo = new Date();
    oneMonthAgo.setMonth(oneMonthAgo.getMonth() - 1);

    const scraper: Scraper<ScraperCredentials> = createBankScraper(companyId, oneMonthAgo);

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

// Returns false if importing any of the accounts failed.
async function addTransactionsToActual(api: ActualApi, companyId: CompanyTypes, actualAccountId: string, accounts: TransactionsAccount[]): Promise<boolean> {
    let allImported = true;
    for (const account of accounts) {
        console.log(`Adding transactions for account ${account.accountNumber} to Actual account ${actualAccountId}...`);

        const transactions: ActualTransaction[] = [];
        const occurrences = new Map<string, number>();
        const referenceOccurrences = new Map<string, number>();
        const nonUniqueIds = NON_UNIQUE_IDENTIFIER_BANKS.has(companyId);
        let legacyIdKeys = new Set<string>();
        if (nonUniqueIds) {
            try {
                legacyIdKeys = await getLegacyIdKeys(api, actualAccountId, account.txns.map(txn => txn.date.split('T')[0]));
            } catch (err) {
                // Without the legacy IDs, already-imported transactions would be imported again, so skip this account.
                console.error(`Failed to read existing transactions of Actual account ${actualAccountId}:`, err instanceof Error ? err.message : err);
                allImported = false;
                continue;
            }
        }

        for (const txn of account.txns) {
            const date = txn.date.split('T')[0];
            const amount = api.utils.amountToInteger(txn.chargedAmount);
            let importedId: string | undefined;
            if ((txn.status as string) === 'pending') {
                // A pending transaction's date, amount or description may change when it posts, which would give it
                // a different ID. Without an ID, Actual's fuzzy matching (date ±7 days, same amount) can still match
                // the posted version to this row instead of adding it a second time.
                importedId = undefined;
            } else if (txn.identifier && nonUniqueIds) {
                const reference = txn.identifier.toString();
                const key = `${reference}|${date}|${amount}`;
                const occurrence = referenceOccurrences.get(key) ?? 0;
                referenceOccurrences.set(key, occurrence + 1);
                if (occurrence === 0 && legacyIdKeys.has(key)) {
                    importedId = reference;
                } else {
                    // The first occurrence gets no suffix, so IDs of already-imported rows stay the same.
                    importedId = `${reference}-${date}-${amount}${occurrence > 0 ? `-${occurrence}` : ''}`;
                }
            } else if (txn.identifier) {
                importedId = txn.identifier.toString();
            } else {
                const key = `${date}|${txn.chargedAmount}|${txn.description}`;
                const occurrence = occurrences.get(key) ?? 0;
                occurrences.set(key, occurrence + 1);
                importedId = generateImportedId(companyId, account.accountNumber, date, txn.chargedAmount, txn.description, occurrence);
            }

            const actualTransaction: ActualTransaction = {
                imported_id: importedId,
                date,
                amount,
                payee_name: txn.description,
                account: actualAccountId
            };
            transactions.push(actualTransaction);
        }

        try {
            for (const transaction of transactions) {
                ActualTransactionSchema.parse(transaction);
            }
            // Don't bring back transactions that were deleted by hand in Actual (its default is to re-import them).
            await api.importTransactions(actualAccountId, transactions, { reimportDeleted: false });
            console.log(`Successfully imported transactions for account ${account.accountNumber} to Actual account ${actualAccountId}`);
        } catch (err) {
            if (err instanceof Error) {
                console.error(`Failed to import transactions for account ${account.accountNumber} to Actual account ${actualAccountId}:`, err.message);
            } else {
                console.error(`Failed to import transactions for account ${account.accountNumber} to Actual account ${actualAccountId}:`, err);
            }
            allImported = false;
        }
    }
    return allImported;
}

type ScrapedBank = {
    companyId: CompanyTypes;
    mappedAccounts: { [actualAccountId: string]: TransactionsAccount[] };
};

async function main(): Promise<void> {
    const failedBanks: string[] = [];
    let api: ActualApi | undefined;
    try {
        const rawJSON = JSON.parse(fs.readFileSync('config.json', 'utf-8'));
        const configData = AppConfigSchema.parse(rawJSON);

        // Phase 1: scrape every bank, one at a time, before Actual is loaded.
        const scrapedBanks: ScrapedBank[] = [];
        for (const [companyIdStr, bankConfig] of Object.entries(configData.banks)) {
            const companyId = companyIdStr as CompanyTypes;
            try {
                const transactionsAccounts = await getTransactionsAccountsFromBank(companyId, bankConfig.credentials);
                const mappedAccounts = await mapAccountsToTargets(transactionsAccounts, bankConfig.targets);
                scrapedBanks.push({ companyId, mappedAccounts });
            } catch (err: unknown) {
                console.error(`Bank ${companyId} failed:`, err);
                failedBanks.push(companyId);
            }
        }

        // Phase 2: connect to Actual and import what was scraped.
        if (scrapedBanks.length > 0) {
            console.log('Initializing Actual API with provided configuration...');
            // The package is CommonJS, so under ESM its exports arrive on .default.
            const actualModule = await import('@actual-app/api') as ActualApi & { default?: ActualApi };
            api = actualModule.default ?? actualModule;
            const { init, budget } = configData.actual;
            await api.init(init);
            await api.downloadBudget(budget.syncId, { password: budget.password });

            for (const { companyId, mappedAccounts } of scrapedBanks) {
                // One bank's bad data must not stop the import of the others.
                try {
                    let allImported = true;
                    for (const [actualAccountId, accounts] of Object.entries(mappedAccounts)) {
                        allImported = (await addTransactionsToActual(api, companyId, actualAccountId, accounts)) && allImported;
                    }
                    if (!allImported) {
                        failedBanks.push(companyId);
                    }
                } catch (err: unknown) {
                    console.error(`Importing bank ${companyId} into Actual failed:`, err);
                    failedBanks.push(companyId);
                }
            }
        } else {
            console.error('No bank was scraped successfully; not connecting to Actual.');
        }

        if (failedBanks.length > 0) {
            console.error(`Finished with failures in: ${failedBanks.join(', ')}`);
            process.exitCode = 1;
        }
    } catch (err: unknown) {
        console.error('Unexpected error:', err instanceof Error ? err.message : err);
        process.exitCode = 1;
    } finally {
        // Always shut down, even if something above failed.
        if (api) {
            console.log('Shutting down Actual API...');
            try {
                await api.shutdown();
            } catch (err: unknown) {
                console.error('Failed to shut down the Actual API:', err instanceof Error ? err.message : err);
                process.exitCode = 1;
            }
        }
    }
}

main().catch((err: unknown) => {
    console.error('Fatal error:', err);
    process.exitCode = 1;
});