const mongoose = require("mongoose");
const { Schema, model } = mongoose;

// 1. Bids Schema
const bidsSchema = new Schema(
  {
    service: {
      type: mongoose.Schema.ObjectId,
      ref: "Services",
    },
    partner: {
      type: mongoose.Schema.ObjectId,
      ref: "Partner",
    },
    serviceType: {
      type: String,
      enum: ["Goods", "Waste", "Second-hand items", "Recyclable materials"],
    },
    price: {
      type: Number,
    },
    status: {
      type: String,
      enum: ["Win", "Outbid", "Pending"],
      default: "Pending",
    },
  },
  {
    timestamps: true,
  },
);

// 2. Review Schema
const reviewSchema = new Schema(
  {
    serviceId: {
      type: mongoose.Schema.ObjectId,
      ref: "Services",
    },
    partnerId: {
      type: mongoose.Schema.ObjectId,
      ref: "Partner",
    },
    userId: {
      type: mongoose.Schema.ObjectId,
      ref: "User",
    },
    rating: {
      type: Number,
      default: 0,
    },
    comment: {
      type: String,
      required: true,
    },
  },
  {
    timestamps: true,
  },
);

// 3. Enhanced File Claim Schema (Features 10 & 11)
const fileClaimSchema = new Schema(
  {
    serviceId: {
      type: mongoose.Schema.ObjectId,
      ref: "Services",
      required: true,
    },
    user: {
      type: mongoose.Schema.ObjectId,
      refPath: "userType",
      required: true,
    },
    userType: {
      type: String,
      enum: ["User", "Partner"],
      required: true,
    },
    name: {
      type: String,
      required: true,
    },
    orderId: {
      type: String,
      required: true,
    },
    // Specific claim types (damages, cancellations, price disputes, etc.)
    claimType: {
      type: String,
      enum: [
        "SERVICE_NON_COMPLIANCE",
        "DAMAGES",
        "CANCELLATION_ISSUE",
        "PRICE_DISCREPANCY",
        "LOCATION_PROBLEM",
        "LACK_OF_RESPONSE",
        "DELIVERY_PROBLEM",
        "OTHER",
      ],
      required: true,
      default: "OTHER",
    },
    // Flag to indicate if the claim was filed during an active service
    isDuringActiveService: {
      type: Boolean,
      default: true,
    },
    description: {
      type: String,
      required: true,
    },
    fileClaimImage: {
      type: [String],
      default: [],
    },
    status: {
      type: String,
      enum: ["pending", "in-progress", "resolved", "rejected"],
      default: "pending",
    },
    // Who filed the claim. Older claims lack it; derive from userType.
    filedByRole: {
      type: String,
      enum: ["USER", "PARTNER", "ADMIN"],
    },
    // Contest by the party who did NOT file the claim (once per claim)
    contest: {
      type: new Schema(
        {
          reason: { type: String, required: true },
          createdAt: { type: Date, default: Date.now },
          by: { type: mongoose.Schema.ObjectId, required: true },
          byRole: { type: String, enum: ["USER", "PARTNER"], required: true },
        },
        { _id: false },
      ),
      default: null,
    },
    // Legacy partner response (kept for old records; new contests use `contest`)
    partnerResponse: {
      responseNotes: String,
      contestImages: [String],
      respondedAt: Date,
      partnerId: { type: mongoose.Schema.ObjectId, ref: "Partner" },
    },
    // Internal admin review notes
    adminNotes: [
      {
        adminId: { type: mongoose.Schema.ObjectId, ref: "Admin" },
        note: { type: String, required: true },
        createdAt: { type: Date, default: Date.now },
      },
    ],
    // Final claim decision & resolution outcome
    finalDecision: {
      resolutionType: {
        type: String,
        enum: ["REFUND", "PENALTY_APPLIED", "NO_ACTION", "DISMISSED"],
      },
      decisionNotes: String,
      // USD amount the decision moves (deduction for a penalty, whole payment for a full refund)
      penaltyOrRefundAmount: Number,
      // What the admin typed, before conversion to USD
      amountEntered: Number,
      amountCurrency: { type: String, enum: ["USD", "MXN"], default: "USD" },
      // Penalty reason (helpers/claimSettlement CLAIM_REASONS) and its commission policy
      reasonCode: String,
      reasonLabel: String,
      reasonText: String,
      commissionPolicy: { type: String, enum: ["full", "reduced", null] },
      // Money split computed by helpers/claimSettlement (all USD)
      settlement: {
        paidUsd: Number,
        payoutUsd: Number,
        commissionUsd: Number,
        deductionUsd: Number,
        commissionRefundUsd: Number,
        payerRefundUsd: Number,
        receiverPayoutUsd: Number,
        platformKeepsUsd: Number,
      },
      // Stripe refund actually issued, in the charge currency
      refundCharged: {
        amount: Number,
        currency: String,
        refundId: String,
      },
      executionError: String,
      // What happened to the receiver's payout after the decision (released / held: reason)
      payoutStatus: String,
      resolvedAt: Date,
      resolvedBy: { type: mongoose.Schema.ObjectId, ref: "Admin" },
      // Money execution (refund / penalty) is run only after explicit admin confirmation
      executed: { type: Boolean, default: false },
      executedAt: Date,
      executedBy: { type: mongoose.Schema.ObjectId, ref: "Admin" },
      executionRef: String,
    },
  },
  {
    timestamps: true,
  },
);

const FileClaim = model("FileClaim", fileClaimSchema);
const Review = model("Review", reviewSchema);
const Bids = model("Bids", bidsSchema);

module.exports = { Review, Bids, FileClaim };
