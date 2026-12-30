// ========= Copyright 2026 @ Strukto.AI All Rights Reserved. =========
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//     http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.
// ========= Copyright 2026 @ Strukto.AI All Rights Reserved. =========

import { arr, obj, str } from '../../engine/index.ts'
import type { JsonValue } from '../../engine/index.ts'

// What a query compares a property as.
export type Value = 'text' | 'number' | 'date' | 'time' | 'flag' | 'choice'

export interface Kind {
  // The fields a caller may set.
  fields: ReadonlySet<string>
  // Fields the API has that a caller's value for is ignored: QuickBooks works
  // them out itself.
  ignored: ReadonlySet<string>
  // The longest text a field takes.
  limits: Readonly<Record<string, number>>
  // The properties a query may filter and sort on.
  query: Readonly<Record<string, Value>>
  // The field holding a list entry's own name; a transaction has none.
  name?: 'DisplayName' | 'Name'
  // The counter new ids come from, and undefined for a kind the sim serves
  // but does not write.
  ids?: string
}

const COMMON = 'Id SyncToken MetaData domain sparse status'

// A table looked up by words a caller sends, where "constructor" is no entry.
function table<T>(rows: Record<string, T>): Readonly<Record<string, T>> {
  return Object.assign(Object.create(null) as Record<string, T>, rows)
}

function words(list: string): ReadonlySet<string> {
  return new Set(list.split(/\s+/).filter((word) => word !== ''))
}

function kind(
  fields: string,
  ignored: string,
  query: Record<string, Value>,
  more: Pick<Kind, 'name' | 'ids'> & { limits?: Record<string, number> } = {},
): Kind {
  return {
    fields: words(fields),
    ignored: words(`${COMMON} ${ignored}`),
    query: table({
      Id: 'text',
      'MetaData.CreateTime': 'time',
      'MetaData.LastUpdatedTime': 'time',
      ...query,
    }),
    ...more,
    limits: table(more.limits ?? {}),
  }
}

const PERSON = {
  Active: 'flag',
  Balance: 'number',
  CompanyName: 'text',
  DisplayName: 'text',
  FamilyName: 'text',
  GivenName: 'text',
  MiddleName: 'text',
  PrimaryEmailAddr: 'text',
  PrintOnCheckName: 'text',
} as const

const PERSON_LIMITS = {
  DisplayName: 500,
  CompanyName: 100,
  GivenName: 100,
  MiddleName: 100,
  FamilyName: 100,
  Title: 16,
  Suffix: 16,
}

const TXN_LIMITS = { DocNumber: 21, PrivateNote: 4000 }

export const KINDS = table<Kind>({
  Customer: kind(
    `Active AlternatePhone BillAddr BillWithParent CompanyName CustomerTypeRef DefaultTaxCodeRef
     DisplayName FamilyName Fax GivenName Job MiddleName Mobile Notes OpenBalanceDate ParentRef
     PaymentMethodRef PreferredDeliveryMethod PrimaryEmailAddr PrimaryPhone PrimaryTaxIdentifier
     PrintOnCheckName ResaleNum SalesTermRef SecondaryTaxIdentifier ShipAddr Source Suffix
     TaxExemptionReasonId Taxable Title WebAddr CustomField ClientEntityId`,
    'Balance BalanceWithJobs CurrencyRef FullyQualifiedName IsProject Level',
    { ...PERSON, BalanceWithJobs: 'number', FullyQualifiedName: 'text', Job: 'flag' },
    {
      name: 'DisplayName',
      ids: 'name',
      limits: { ...PERSON_LIMITS, Notes: 4000, PrintOnCheckName: 110 },
    },
  ),
  Vendor: kind(
    `AcctNum Active AlternatePhone BillAddr BillRate CompanyName CostRate DisplayName FamilyName Fax
     GivenName HasTPAR MiddleName Mobile OtherContactInfo PrimaryEmailAddr PrimaryPhone
     PrintOnCheckName Source Suffix T4AEligible T5018Eligible TaxIdentifier TermRef Title Vendor1099
     VendorPaymentBankDetail WebAddr`,
    'Balance CurrencyRef Notes',
    { ...PERSON, Suffix: 'text' },
    { name: 'DisplayName', ids: 'name', limits: { ...PERSON_LIMITS, PrintOnCheckName: 100 } },
  ),
  Item: kind(
    `Active ClassRef CustomExtensions DeferredRevenue Description ExpenseAccountRef IncomeAccountRef Name ParentRef
     PrefVendorRef PurchaseCost PurchaseDesc PurchaseTaxCodeRef PurchaseTaxIncluded
     SalesTaxCodeRef SalesTaxIncluded Sku Source SubItem TaxClassificationRef Taxable
     TrackQtyOnHand Type UnitPrice`,
    'AssetAccountRef FullyQualifiedName InvStartDate Level QtyOnHand ReorderPoint',
    { Active: 'flag', FullyQualifiedName: 'text', Name: 'text', Sku: 'text', Type: 'choice' },
    {
      name: 'Name',
      ids: 'item',
      limits: { Name: 100, Sku: 100, Description: 4000, PurchaseDesc: 1000 },
    },
  ),
  Account: kind(
    'AccountSubType AccountType AcctNum Active Description Name ParentRef TaxCodeRef',
    `Classification CurrencyRef CurrentBalance CurrentBalanceWithSubAccounts FullyQualifiedName
     SubAccount`,
    {
      AccountSubType: 'text',
      AccountType: 'text',
      AcctNum: 'text',
      Active: 'flag',
      Classification: 'text',
      CurrentBalance: 'number',
      Description: 'text',
      FullyQualifiedName: 'text',
      Name: 'text',
      ParentRef: 'text',
      SubAccount: 'flag',
    },
    { name: 'Name', ids: 'account', limits: { Name: 100, Description: 100 } },
  ),
  Term: kind(
    `Active DayOfMonthDue DiscountDayOfMonth DiscountDays DiscountPercent DueDays DueNextMonthDays
     Name Type`,
    '',
    { Active: 'flag', Name: 'text' },
    { name: 'Name' },
  ),
  Invoice: kind(
    `AllowIPNPayment AllowOnlineACHPayment AllowOnlineAffirmPayment AllowOnlineCreditCardPayment
     AllowOnlinePayPalPayment AllowOnlinePayment ApplyTaxAfterDiscount BillAddr BillEmail
     BillEmailBcc BillEmailCc ClassRef CurrencyRef CustomField CustomerMemo CustomerRef DepartmentRef
     Deposit DepositToAccountRef DocNumber DueDate EmailStatus ExchangeRate FreeFormAddress
     GlobalTaxCalculation Line PrintStatus PrivateNote ProjectRef SalesTermRef ShipAddr ShipDate
     ShipFromAddr ShipMethodRef TrackingNum TransactionLocationType TxnDate TxnTaxDetail`,
    `Balance DeliveryInfo HomeBalance HomeTotalAmt InvoiceLink LinkedTxn RecurDataRef TaxExemptionRef
     TotalAmt TxnSource`,
    {
      Balance: 'number',
      CustomerRef: 'text',
      DocNumber: 'text',
      DueDate: 'date',
      SalesTermRef: 'text',
      TotalAmt: 'number',
      TxnDate: 'date',
    },
    { ids: 'txn', limits: TXN_LIMITS },
  ),
  Bill: kind(
    `APAccountRef CurrencyRef DepartmentRef DocNumber DueDate ExchangeRate GlobalTaxCalculation
     IncludeInAnnualTPAR Line PrivateNote SalesTermRef TransactionLocationType TxnDate TxnTaxDetail
     VendorRef`,
    'Balance HomeBalance LinkedTxn RecurDataRef TotalAmt',
    {
      APAccountRef: 'text',
      Balance: 'number',
      DocNumber: 'text',
      DueDate: 'date',
      PrivateNote: 'text',
      SalesTermRef: 'text',
      TotalAmt: 'number',
      TxnDate: 'date',
      VendorRef: 'text',
    },
    { ids: 'txn', limits: TXN_LIMITS },
  ),
  Payment: kind(
    `CreditCardPayment CurrencyRef CustomerRef DepositToAccountRef ExchangeRate Line PaymentMethodRef
     PaymentRefNum PrivateNote ProcessPayment ProjectRef TotalAmt TransactionLocationType TxnDate`,
    'LinkedTxn TaxExemptionRef TxnSource UnappliedAmt',
    { CustomerRef: 'text', PaymentRefNum: 'text', TotalAmt: 'number', TxnDate: 'date' },
    { ids: 'txn', limits: { PrivateNote: 4000 } },
  ),
  BillPayment: kind(
    `APAccountRef CheckPayment CreditCardPayment CurrencyRef DepartmentRef DocNumber ExchangeRate Line
     PayType PrivateNote ProcessBillPayment TotalAmt TransactionLocationType TxnDate VendorRef`,
    '',
    { DocNumber: 'text', TotalAmt: 'number', TxnDate: 'date', VendorRef: 'text' },
    { ids: 'txn', limits: TXN_LIMITS },
  ),
  Purchase: kind('', '', {
    DocNumber: 'text',
    PaymentType: 'choice',
    TotalAmt: 'number',
    TxnDate: 'date',
  }),
  JournalEntry: kind('', '', { DocNumber: 'text', TxnDate: 'date' }),
  CompanyInfo: kind('', '', {}),
  Preferences: kind('', '', {}),
})

// The one of `names` a caller means, who may write it in any case.
export function spelled(names: Iterable<string>, said: string): string | undefined {
  return [...names].find((name) => name.toLowerCase() === said.toLowerCase())
}

export function kindNamed(name: string): string | undefined {
  return spelled(Object.keys(KINDS), name)
}

// What a reference field names. One that is not here is kept as it was sent.
export const REFERENCES = table({
  APAccountRef: 'Account',
  AccountRef: 'Account',
  BankAccountRef: 'Account',
  CCAccountRef: 'Account',
  CustomerRef: 'Customer',
  DepositToAccountRef: 'Account',
  ExpenseAccountRef: 'Account',
  IncomeAccountRef: 'Account',
  ItemAccountRef: 'Account',
  ItemRef: 'Item',
  PrefVendorRef: 'Vendor',
  SalesTermRef: 'Term',
  TermRef: 'Term',
  VendorRef: 'Vendor',
})

const LISTS = words('CustomExtensions CustomField Line LinkedTxn OtherContactInfo TaxLine')
const OBJECTS =
  /(Ref|Addr|Phone|Detail|Info)$|^(Mobile|Fax|BillEmail.*|CustomerMemo|CheckPayment|CreditCardPayment)$/
const NUMBERS = words(
  'Amount BillRate CostRate Deposit ExchangeRate LineNum PurchaseCost Qty TotalAmt TotalTax UnitPrice',
)
const FLAGS = words(
  `Active ApplyTaxAfterDiscount BillWithParent DeferredRevenue FreeFormAddress HasTPAR IncludeInAnnualTPAR Job
   ProcessBillPayment ProcessPayment PurchaseTaxIncluded SalesTaxIncluded SubItem T4AEligible
   T5018Eligible Taxable TrackQtyOnHand Vendor1099`,
)

const TEXTS = words(
  `Address BillableStatus City Country CountrySubDivisionCode Description DetailType FreeFormNumber
   Id Lat Line1 Line2 Line3 Line4 Line5 Long PostalCode PostingType ServiceDate TxnId TxnType URI
   name value`,
)

// The fields a line has besides its detail.
export const LINE_FIELDS = words(
  'Amount CustomExtensions CustomField Description DetailType Id LineEx LineNum LinkedTxn',
)

// The words a field takes, where it takes no others.
export const CHOICES = table<ReadonlySet<string>>({
  DetailType: words(
    `AccountBasedExpenseLineDetail DepositLineDetail DescriptionOnly DiscountLineDetail
     GroupLineDetail ItemBasedExpenseLineDetail JournalEntryLineDetail PaymentLineDetail
     SalesItemLineDetail SubTotalLineDetail TaxLineDetail`,
  ),
  PayType: words('Check CreditCard'),
  Type: words('Category Group Inventory NonInventory Service'),
})

// What a payment's line may link, of which the sim serves an invoice or a bill.
export const LINKABLE = words(
  `Bill BillPaymentCheck BillPaymentCreditCard Charge Check CreditCardCredit CreditMemo Deposit
   Estimate Expense Invoice JournalEntry Payment Purchase PurchaseOrder RefundReceipt
   ReimburseCharge SalesReceipt StatementCharge TimeActivity Transfer VendorCredit`,
)

// What a field holds, by its name, or undefined for a name not listed here.
export function shapeOf(field: string): 'list' | 'object' | 'number' | 'flag' | 'text' | undefined {
  if (LISTS.has(field)) return 'list'
  if (NUMBERS.has(field)) return 'number'
  if (FLAGS.has(field) || field.startsWith('Allow')) return 'flag'
  if (TEXTS.has(field)) return 'text'
  return OBJECTS.test(field) ? 'object' : undefined
}

const PURCHASES = table<string>({
  1: 'Credit Card Expense',
  3: 'Check',
  11: 'Credit Card Credit',
  31: 'Cash Expense',
  54: 'Expense',
})

// What a purchase says it is, in PurchaseEx.
export function statedType(data: Record<string, JsonValue>): string | undefined {
  const pairs = arr(obj(data.PurchaseEx).any).map((one) => obj(obj(one).value))
  return PURCHASES[str(pairs.find(({ Name }) => Name === 'TxnType')?.Value)]
}

interface AccountType {
  classification: 'Asset' | 'Liability' | 'Equity' | 'Revenue' | 'Expense'
  // Whether its balance is stated as debits less credits.
  debit: boolean
}

// Every account type the API has, in the order reports list accounts.
export const ACCOUNT_TYPES = table<AccountType>({
  Bank: { classification: 'Asset', debit: true },
  'Accounts Receivable': { classification: 'Asset', debit: true },
  'Other Current Asset': { classification: 'Asset', debit: true },
  'Fixed Asset': { classification: 'Asset', debit: true },
  'Other Asset': { classification: 'Asset', debit: true },
  'Accounts Payable': { classification: 'Liability', debit: false },
  'Credit Card': { classification: 'Liability', debit: false },
  'Other Current Liability': { classification: 'Liability', debit: false },
  'Long Term Liability': { classification: 'Liability', debit: false },
  Equity: { classification: 'Equity', debit: false },
  Income: { classification: 'Revenue', debit: false },
  'Cost of Goods Sold': { classification: 'Expense', debit: true },
  Expense: { classification: 'Expense', debit: true },
  'Other Income': { classification: 'Revenue', debit: false },
  'Other Expense': { classification: 'Expense', debit: true },
})

// The detail types of each account type, the one it gets unasked first, from
// https://static.developer.intuit.com/JSONObjects/accounttypes.html
export const ACCOUNT_SUBTYPES = table<ReadonlySet<string>>({
  Bank: words(
    `CashOnHand CashAndCashEquivalents Checking MoneyMarket OtherEarMarkedBankAccounts
     RentsHeldInTrust Savings TrustAccounts`,
  ),
  'Accounts Receivable': words('AccountsReceivable'),
  'Other Current Asset': words(
    `EmployeeCashAdvances AllowanceForBadDebts AssetsAvailableForSale BalWithGovtAuthorities
     CalledUpShareCapitalNotPaid DevelopmentCosts
     ExpenditureAuthorisationsAndLettersOfCredit GlobalTaxDeferred GlobalTaxRefund
     InternalTransfers Inventory Investment_MortgageRealEstateLoans Investment_Other
     Investment_TaxExemptSecurities Investment_USGovernmentObligations LoansToOfficers
     LoansToOthers LoansToStockholders OtherConsumables OtherCurrentAssets
     PrepaidExpenses ProvisionsCurrentAssets Retainage
     ShortTermInvestmentsInRelatedParties ShortTermLoansAndAdvancesToRelatedParties
     TradeAndOtherReceivables UndepositedFunds`,
  ),
  'Fixed Asset': words(
    `FurnitureAndFixtures AccumulatedAmortization AccumulatedDepletion
     AccumulatedDepreciation AssetsInCourseOfConstruction Buildings CapitalWip
     CumulativeDepreciationOnIntangibleAssets DepletableAssets FixedAssetComputers
     FixedAssetCopiers FixedAssetFurniture FixedAssetOtherToolsEquipment FixedAssetPhone
     FixedAssetPhotoVideo FixedAssetSoftware IntangibleAssets
     IntangibleAssetsUnderDevelopment Land LandAsset LeaseholdImprovements
     MachineryAndEquipment NonCurrentAssets OtherFixedAssets ParticipatingInterests
     ProvisionsFixedAssets Vehicles`,
  ),
  'Other Asset': words(
    `Licenses AccumulatedAmortizationOfOtherAssets AssetsHeldForSale
     AvailableForSaleFinancialAssets DeferredTax Goodwill Investments LeaseBuyout
     LongTermInvestments LongTermLoansAndAdvancesToRelatedParties OrganizationalCosts
     OtherIntangibleAssets OtherLongTermAssets OtherLongTermInvestments
     OtherLongTermLoansAndAdvances PrepaymentsAndAccruedIncome
     ProvisionsNonCurrentAssets SecurityDeposits`,
  ),
  'Accounts Payable': words(
    `AccountsPayable OutstandingDuesMicroSmallEnterprise
     OutstandingDuesOtherThanMicroSmallEnterprise`,
  ),
  'Credit Card': words('CreditCard'),
  'Other Current Liability': words(
    `OtherCurrentLiabilities AccruedLiabilities CurrentLiabilities
     CurrentPortionEmployeeBenefitsObligations
     CurrentPortionOfObligationsUnderFinanceLeases CurrentTaxLiability
     DirectDepositPayable DividendsPayable DutiesAndTaxes FederalIncomeTaxPayable
     GlobalTaxPayable GlobalTaxSuspense InsurancePayable InterestPayables LineOfCredit
     LoanPayable PayrollClearing PayrollTaxPayable PrepaidExpensesPayable
     ProvisionForWarrantyObligations ProvisionsCurrentLiabilities RentsInTrustLiability
     SalesTaxPayable ShortTermBorrowings SocialSecurityAgencies
     StaffAndRelatedLiabilityAccounts StateLocalIncomeTaxPayable
     SundryDebtorsAndCreditors TradeAndOtherPayables TrustAccountsLiabilities`,
  ),
  'Long Term Liability': words(
    `NotesPayable AccrualsAndDeferredIncome AccruedLongLermLiabilities AccruedVacationPayable
     BankLoans DebtsRelatedToParticipatingInterests DeferredTaxLiabilities
     GovernmentAndOtherPublicAuthorities GroupAndAssociates
     LiabilitiesRelatedToAssetsHeldForSale LongTermBorrowings LongTermDebit
     LongTermEmployeeBenefitObligations ObligationsUnderFinanceLeases
     OtherLongTermLiabilities OtherLongTermProvisions ProvisionForLiabilities
     ProvisionsNonCurrentLiabilities ShareholderNotesPayable
     StaffAndRelatedLongTermLiabilityAccounts`,
  ),
  Equity: words(
    `OpeningBalanceEquity AccumulatedAdjustment AccumulatedOtherComprehensiveIncome
     CalledUpShareCapital CapitalReserves CommonStock DividendDisbursed
     EquityInEarningsOfSubsiduaries EstimatedTaxes Funds Healthcare InvestmentGrants
     MoneyReceivedAgainstShareWarrants OtherFreeReserves OwnersEquity
     PaidInCapitalOrSurplus PartnerContributions PartnerDistributions PartnersEquity
     PersonalExpense PersonalIncome PreferredStock RetainedEarnings
     ShareApplicationMoneyPendingAllotment ShareCapital TreasuryStock`,
  ),
  Income: words(
    `OtherPrimaryIncome CashReceiptIncome DiscountsRefundsGiven NonProfitIncome
     OperatingGrants OtherCurrentOperatingIncome OwnWorkCapitalized RevenueGeneral
     SalesOfProductIncome SalesRetail SalesWholesale SavingsByTaxScheme ServiceFeeIncome
     UnappliedCashPaymentIncome`,
  ),
  'Cost of Goods Sold': words(
    `CostOfLaborCos CostOfSales EquipmentRentalCos FreightAndDeliveryCost
     OtherCostsOfServiceCos ShippingFreightDeliveryCos SuppliesMaterialsCogs`,
  ),
  Expense: words(
    `Travel AdvertisingPromotional AmortizationExpense AppropriationsToDepreciation Auto
     BadDebts BankCharges BorrowingCost CharitableContributions CommissionsAndFees
     CostOfLabor DistributionCosts DuesSubscriptions Entertainment EntertainmentMeals
     EquipmentRental ExternalServices ExtraordinaryCharges FinanceCosts GlobalTaxExpense
     IncomeTaxExpense Insurance InterestPaid LegalProfessionalFees
     LossOnDiscontinuedOperationsNetOfTax ManagementCompensation OfficeExpenses
     OfficeGeneralAdministrativeExpenses OtherBusinessExpenses
     OtherCurrentOperatingCharges OtherExternalServices OtherMiscellaneousServiceCost
     OtherRentalCosts OtherSellingExpenses PayrollExpenses
     ProjectStudiesSurveysAssessments PromotionalMeals PurchasesRebates
     RentOrLeaseOfBuildings RepairMaintenance ShippingAndDeliveryExpense
     ShippingFreightDelivery StaffCosts Sundry SuppliesMaterials TaxesPaid
     TravelExpensesGeneralAndAdminExpenses TravelExpensesSellingExpense TravelMeals
     UnappliedCashBillPaymentExpense Utilities`,
  ),
  'Other Income': words(
    `OtherInvestmentIncome DividendIncome GainLossOnSaleOfFixedAssets
     GainLossOnSaleOfInvestments InterestEarned LossOnDisposalOfAssets
     OtherMiscellaneousIncome OtherOperatingIncome TaxExemptInterest
     UnrealisedLossOnSecuritiesNetOfTax`,
  ),
  'Other Expense': words(
    `Depreciation Amortization DeferredTaxExpense Depletion ExceptionalItems
     ExchangeGainOrLoss ExtraordinaryItems GasAndFuel HomeOffice
     HomeOwnerRentalInsurance IncomeTaxOtherExpense MatCredit MortgageInterest
     OtherHomeOfficeExpenses OtherMiscellaneousExpense OtherVehicleExpenses
     ParkingAndTolls PenaltiesSettlements PriorPeriodItems RentAndLease
     RepairsAndMaintenance TaxRoundoffGainOrLoss Utilities Vehicle VehicleInsurance
     VehicleLease VehicleLoan VehicleLoanInterest VehicleRegistration VehicleRepairs
     WashAndRoadServices`,
  ),
})

// Whether an account's balance is carried from one year into the next, as an
// asset's is and a sale's is not.
export function carried(accountType: string): boolean {
  const found = ACCOUNT_TYPES[accountType]?.classification
  return found === 'Asset' || found === 'Liability' || found === 'Equity'
}
