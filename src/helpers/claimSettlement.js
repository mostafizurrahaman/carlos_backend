// src/helpers/claimSettlement.js
//
// Money split of a claim decision. The dashboard preview, the resolve step and
// the execute step all go through computeClaimSettlement, so the admin sees
// exactly what will move.
//
// The original Transaction is symmetric for both kinds of job:
//   move (service claim): payer = customer (User),  receiver = Partner
//   sell (sales claim):   payer = buyer (Partner),  receiver = seller (User)
//   amount        = what the payer paid (USD)
//   partnerAmount = what the receiver is paid out (USD)
//   commission    = amount - partnerAmount (platform share)
//
// Outcomes (client workflow "XM Claim Dobs and work Flow"):
//   REFUND            full refund: payer gets everything back, platform keeps nothing
//   NO_ACTION/DISMISSED  receiver gets the full payout, platform keeps its commission
//   PENALTY_APPLIED   deduction D (0 < D <= payout) comes off the receiver's payout
//                     and is refunded to the payer. The reason decides the commission:
//                       "full"    platform keeps its full commission
//                       "reduced" commission is cut by the same % (D / payout) and that
//                                 part is refunded to the payer too, so the payer gets
//                                 back the same % of everything they paid.

const ApiError = require("../errors/ApiError");
const VariableCount = require("../app/modules/variable/variable.count");

const RESOLUTION_TYPES = ["REFUND", "PENALTY_APPLIED", "NO_ACTION", "DISMISSED"];
const MONEY_RESOLUTIONS = ["REFUND", "PENALTY_APPLIED"];
const AMOUNT_CURRENCIES = ["USD", "MXN"];

// Penalty reasons per kind of job, with the platform commission policy each one carries.
// "Other" exists in both groups; the admin must describe it.
const CLAIM_REASONS = {
  move: [
    { code: "MERCHANDISE_DAMAGE", label: "Damage to merchandise during transport", commission: "full" },
    { code: "PARTNER_DELAY", label: "Penalty for a delay attributable to the partner", commission: "full" },
    { code: "TERMS_NOT_MET", label: "Failure to meet agreed-upon terms, subject to a penalty", commission: "full" },
    { code: "NOT_PERFORMED_CANCELLED", label: "Service not performed and fully cancelled", commission: "full" },
    { code: "UNJUSTIFIED_CLAIM", label: "Invalid or unjustified claim", commission: "full" },
    { code: "OTHER_FULL", label: "Other reason (platform keeps full commission)", commission: "full", other: true },
    { code: "PARTIALLY_PERFORMED", label: "Service only partially performed", commission: "reduced" },
    { code: "OVERCHARGING", label: "Overcharging", commission: "reduced" },
    { code: "LOWER_QUANTITY_QUALITY", label: "Product quantity or quality lower than agreed", commission: "reduced" },
    { code: "OTHER_REDUCED", label: "Other reason (commission reduced proportionally)", commission: "reduced", other: true },
  ],
  sell: [
    { code: "TERMS_NOT_MET", label: "Failure to meet agreed-upon terms", commission: "full" },
    { code: "DAMAGE_OR_LOSS", label: "Damage or loss", commission: "full" },
    { code: "TRANSACTION_FAILED", label: "Complete failure to carry out the transaction", commission: "full" },
    { code: "NOT_PERFORMED_CANCELLED", label: "Service not performed and fully cancelled", commission: "full" },
    { code: "UNJUSTIFIED_CLAIM", label: "Unjustified claim", commission: "full" },
    { code: "OTHER_FULL", label: "Other reason (platform keeps full commission)", commission: "full", other: true },
    { code: "QUANTITY_SCOPE_DISCREPANCY", label: "Discrepancies in quantity or scope", commission: "reduced" },
    { code: "QUALITY_SPEC_DISCREPANCY", label: "Discrepancies in quality or specifications", commission: "reduced" },
    { code: "OTHER_REDUCED", label: "Other reason (commission reduced proportionally)", commission: "reduced", other: true },
  ],
};

const round2 = (n) => Math.round(Number(n) * 100) / 100;

const getClaimReasons = (mainService) => CLAIM_REASONS[mainService === "sell" ? "sell" : "move"];

const findReason = (mainService, code) =>
  getClaimReasons(mainService).find((r) => r.code === code) || null;

/**
 * Converts the amount the admin typed into USD (the unit of every Transaction).
 * MXN uses the exchange rate of the original charge when it was charged in MXN,
 * so a refund of N MXN returns exactly N MXN; otherwise the current variable rate.
 */
const amountToUsd = async (amount, currency, transaction) => {
  const value = Number(amount);
  if (!(value > 0)) return 0;
  if (currency !== "MXN") return round2(value);

  const paidUsd = Number(transaction?.amount);
  const chargedAmount = Number(transaction?.paymentDetails?.chargedAmount);
  const chargedCurrency = String(transaction?.paymentDetails?.chargedCurrency || "").toUpperCase();
  if (chargedCurrency === "MXN" && paidUsd > 0 && chargedAmount > 0) {
    return round2((value * paidUsd) / chargedAmount);
  }
  const { dollarCost } = await VariableCount.convertPesoToDollar(value);
  return round2(dollarCost);
};

/**
 * Pure split of the money for one decision. All values USD.
 * @returns {{paidUsd, payoutUsd, commissionUsd, deductionUsd, commissionRefundUsd,
 *            payerRefundUsd, receiverPayoutUsd, platformKeepsUsd, commissionPolicy}}
 */
const computeClaimSettlement = ({ resolutionType, paidUsd, payoutUsd, deductionUsd = 0, commissionPolicy = "full" }) => {
  const paid = round2(paidUsd);
  const payout = round2(payoutUsd);
  const commission = round2(Math.max(paid - payout, 0));

  const base = { paidUsd: paid, payoutUsd: payout, commissionUsd: commission };

  if (resolutionType === "REFUND") {
    return {
      ...base,
      deductionUsd: payout,
      commissionRefundUsd: commission,
      payerRefundUsd: paid,
      receiverPayoutUsd: 0,
      platformKeepsUsd: 0,
      commissionPolicy: "reduced",
    };
  }

  if (resolutionType === "PENALTY_APPLIED") {
    const d = round2(deductionUsd);
    if (!(d > 0)) {
      throw new ApiError(400, "The penalty/deduction amount must be greater than zero");
    }
    // Client rule: rejected if it exceeds the payment minus the platform commission
    if (d > payout + 0.005) {
      throw new ApiError(
        400,
        `The deduction (${d.toFixed(2)} USD) exceeds the payout available after the platform commission (${payout.toFixed(2)} USD)`,
      );
    }
    const share = payout > 0 ? d / payout : 0;
    const commissionRefund = commissionPolicy === "reduced" ? round2(commission * share) : 0;
    const payerRefund = round2(Math.min(d + commissionRefund, paid));
    return {
      ...base,
      deductionUsd: d,
      commissionRefundUsd: commissionRefund,
      payerRefundUsd: payerRefund,
      receiverPayoutUsd: round2(payout - d),
      platformKeepsUsd: round2(commission - commissionRefund),
      commissionPolicy: commissionPolicy === "reduced" ? "reduced" : "full",
    };
  }

  // NO_ACTION / DISMISSED: no money moves
  return {
    ...base,
    deductionUsd: 0,
    commissionRefundUsd: 0,
    payerRefundUsd: 0,
    receiverPayoutUsd: payout,
    platformKeepsUsd: commission,
    commissionPolicy: "full",
  };
};

/**
 * Validates an admin decision against the service's payment and returns what to
 * store on claim.finalDecision. Throws ApiError with a readable message.
 */
const buildClaimDecision = async ({
  service,
  transaction,
  resolutionType,
  amount,
  amountCurrency = "USD",
  reasonCode,
  reasonText,
}) => {
  if (!RESOLUTION_TYPES.includes(resolutionType)) {
    throw new ApiError(400, `Valid resolutionType (${RESOLUTION_TYPES.join(", ")}) is required`);
  }
  const currency = String(amountCurrency || "USD").toUpperCase();
  if (!AMOUNT_CURRENCIES.includes(currency)) {
    throw new ApiError(400, "amountCurrency must be USD or MXN");
  }

  const mainService = service?.mainService === "sell" ? "sell" : "move";
  const reason = reasonCode ? findReason(mainService, reasonCode) : null;
  if (reasonCode && !reason) {
    throw new ApiError(400, `Unknown reason "${reasonCode}" for a ${mainService} claim`);
  }

  const movesMoney = MONEY_RESOLUTIONS.includes(resolutionType);
  const hasPayment = !!transaction && transaction.paymentStatus === "Completed";

  if (movesMoney && !hasPayment) {
    throw new ApiError(400, "There is no completed payment on this service, so no money can be refunded");
  }

  if (resolutionType === "PENALTY_APPLIED") {
    if (!reason) {
      throw new ApiError(400, "Select the reason for the penalty/deduction");
    }
    if (reason.other && !String(reasonText || "").trim()) {
      throw new ApiError(400, "Describe the reason when 'Other' is selected");
    }
  }

  const deductionUsd =
    resolutionType === "PENALTY_APPLIED" ? await amountToUsd(amount, currency, transaction) : 0;

  const settlement = hasPayment
    ? computeClaimSettlement({
        resolutionType,
        paidUsd: transaction.amount,
        payoutUsd: transaction.partnerAmount,
        deductionUsd,
        commissionPolicy: reason?.commission || "full",
      })
    : null;

  return {
    resolutionType,
    // USD amount the decision moves: the deduction for a penalty, the whole payment for a full refund
    penaltyOrRefundAmount:
      resolutionType === "PENALTY_APPLIED"
        ? deductionUsd
        : resolutionType === "REFUND" && settlement
          ? settlement.payerRefundUsd
          : 0,
    amountEntered: resolutionType === "PENALTY_APPLIED" ? Number(amount) || 0 : 0,
    amountCurrency: currency,
    reasonCode: reason?.code || null,
    reasonLabel: reason?.label || null,
    reasonText: String(reasonText || "").trim() || null,
    commissionPolicy: settlement?.commissionPolicy || null,
    settlement,
    payoutAlreadySent: !!transaction?.isFinish,
    mainService,
  };
};

module.exports = {
  RESOLUTION_TYPES,
  MONEY_RESOLUTIONS,
  AMOUNT_CURRENCIES,
  CLAIM_REASONS,
  getClaimReasons,
  amountToUsd,
  computeClaimSettlement,
  buildClaimDecision,
  round2,
};
