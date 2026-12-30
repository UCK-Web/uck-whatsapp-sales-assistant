# AutoCount adapter for Rev09

This local adapter is bound to TESTING COMPANY in ABC_TESTING on (local)\A2006. It does not expose HTTP routes. It does not read the previous practice project's credentials.

## Build and test

From the whatsapp-local directory, run these commands in PowerShell on the machine with AutoCount Accounting 2.2 x64 and the .NET Framework 4.8 targeting pack installed.

    .\autocount\Build.ps1
    node --test autocount/bridge.test.mjs

The build references the installed assemblies in place. Its self-test exercises synthetic local numbers, debtor ambiguity, confirmation, decimal parsing and changes to previewed terms without a database connection. The Node tests check access boundaries offline. The generated executable and runtime configuration live in autocount/bin.

## Read-only use

Call createAutoCount({ testReads: true }) or set WA_AC_TEST_READS=1 for this process. The Windows identity must already have read access. The reader checks the database and company, then uses fixed parameterized SELECT statements.

| Method | Result |
| --- | --- |
| listCategories() | One `categories` array with every nonblank group, sorted by `ItemGroup`. Each entry contains `ItemGroup` (string) and `itemCount` (integer). The count includes each active sales item code with at least one ItemUOM row once, regardless of how many selling units it has. |
| readCatalogue({ category, offset }) | One category from ItemGroup, ordered by item and UOM. The architecture specifies 50 rows per page. nextOffset is null on the last page. |
| getProducts({ keys }) | Each exact key supplies itemCode, unit and location. A record includes the current catalogue price and stock observation. |
| matchDebtor(phone) | The unique active AccNo matching Mobile, Phone1 or Phone2. Missing and ambiguous matches stop the order. |

ItemUOM.Price is a catalogue value. It cannot establish an agreed customer price, discount or tax. The onHand value sums matching ItemBatchBalQty.BalQty rows for the exact item, unit and location. A missing balance is null. The adapter leaves available null because this query has no independent available quantity. The SDK and account book retain responsibility for sales calculations.

## Confirmed orders and official PDFs

These are backend operations, never OpenAI tools. Call prepareOrder({ phone, lines }) with each itemCode, unit, location and quantity. The SDK prepares an unsaved invoice using the matched debtor. The result supplies debtorCode, currency, documentDate and lines including the SDK unitPrice, discount and taxCode. Store this result with the conversation for confirmation. Document keys and monetary values are transported as strings to preserve precision.

Require fresh confirmation after each change. Pass the same customer's accepted preview to createInvoice with the phone and confirmed set to true. The SDK reconstructs the order using current data. The bridge compares the debtor, date, currency, item, unit, location, quantity, price, discount and tax code before calling Save. It reopens the saved invoice by DocKey. Verify any unknown save outcome in AutoCount before a further attempt.

The SDK paths require sdk set to true and WA_AC_ENABLED set to 1. Supply WA_AC_BOOK_ID, WA_AC_USER and WA_AC_PASSWORD through a private process environment. The identifier follows the practice project's service_broker_guid binding. Creating an invoice also requires allowInvoice set to true, WA_AC_ALLOW_INVOICE set to 1 and a confirmed order. Do not send credentials through the chat, an agent, command arguments or a browser form.

PDF export checks the saved invoice's key, number and debtor. It invokes the account book's default Invoice Document report, returns its PDF bytes and removes the temporary file. The adapter does not transmit the PDF.

The local read-only verification covered DESKTOP and ASUS-T009 in UNIT at HQ. The SDK order preview, invoice and report paths were compiled only. No real debtor was selected and no document was created, exported or delivered during that verification.
