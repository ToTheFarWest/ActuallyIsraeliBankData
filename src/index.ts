import './shim.ts';
import { CompanyTypes, Scraper, ScraperCredentials, ScraperScrapingResult } from 'israeli-bank-scrapers';
import { createBankScraper } from './scrapers.ts';
import { type AppConfig, AppConfigSchema, type BankConfig } from './config.ts';
import { type ActualTransaction, ActualTransactionSchema } from './types.ts';
import { type TransactionsAccount } from 'israeli-bank-scrapers/lib/transactions.js';
import api from '@actual-app/api'
import * as fs from 'fs'
import { createHash } from 'node:crypto';

// Some banks (e.g. Otsar HaHayal) return transactions without an identifier, so Actual can only match them
// fuzzily and a repeat import may create duplicates. Build a stable ID from the transaction's content instead.
// `occurrence` tells apart identical transactions on the same day (0 for the first, 1 for the second, ...).
function generateImportedId(companyId: CompanyTypes, accountNumber: string, date: string, amount: number, description: string, occurrence: number): string {
    const hash = createHash('sha256').update(`${date}|${amount}|${description}|${occurrence}`).digest('hex').slice(0, 24);
    return `gen-${companyId}-${accountNumber}-${hash}`;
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
async function addTransactionsToActual(companyId: CompanyTypes, actualAccountId: string, accounts: TransactionsAccount[]): Promise<boolean> {
    let allImported = true;
    for (const account of accounts) {
        console.log(`Adding transactions for account ${account.accountNumber} to Actual account ${actualAccountId}...`);

        const transactions: ActualTransaction[] = [];
        const occurrences = new Map<string, number>();

        for (const txn of account.txns) {
            const date = txn.date.split('T')[0];
            let importedId = txn.identifier?.toString();
            if (!importedId) {
                const key = `${date}|${txn.chargedAmount}|${txn.description}`;
                const occurrence = occurrences.get(key) ?? 0;
                occurrences.set(key, occurrence + 1);
                importedId = generateImportedId(companyId, account.accountNumber, date, txn.chargedAmount, txn.description, occurrence);
            }

            const actualTransaction: ActualTransaction = {
                imported_id: importedId,
                date,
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
            allImported = false;
        }
    }
    return allImported;
}

async function main(): Promise<void> {
    try {
        const rawJSON = JSON.parse(fs.readFileSync('config.json', 'utf-8'));
        const configData = AppConfigSchema.parse(rawJSON);

        console.log('Initializing Actual API with provided configuration...');
        const { init, budget } = configData.actual;
        await api.init(init);
        await api.downloadBudget(budget.syncId, { password: budget.password });

        // Scrape one bank at a time. With all the browsers running at once, Otsar HaHayal's login timed out.
        const failedBanks: string[] = [];
        for (const [companyIdStr, bankConfig] of Object.entries(configData.banks)) {
            const companyId = companyIdStr as CompanyTypes;
            try {
                const transactionsAccounts = await getTransactionsAccountsFromBank(companyId, bankConfig.credentials);
                const mappedAccounts = await mapAccountsToTargets(transactionsAccounts, bankConfig.targets);

                let allImported = true;
                for (const [actualAccountId, accounts] of Object.entries(mappedAccounts)) {
                    allImported = (await addTransactionsToActual(companyId, actualAccountId, accounts)) && allImported;
                }
                if (!allImported) {
                    failedBanks.push(companyId);
                }
            } catch (err: unknown) {
                console.error(`Bank ${companyId} failed:`, err);
                failedBanks.push(companyId);
            }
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
        console.log('Shutting down Actual API...');
        await api.shutdown();
    }
}
main();