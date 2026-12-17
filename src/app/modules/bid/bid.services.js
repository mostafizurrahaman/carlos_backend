const { default: mongoose } = require("mongoose");
const ApiError = require("../../../errors/ApiError");
const Partner = require("../partner/partner.model");
const Services = require("../services/services.model");
const { ServicesService } = require("../services/services.service");
const VariableCount = require("../variable/variable.count");
const { Review, Bids, FileClaim } = require("./bid.model");
const { Transaction, StripeAccount } = require("../payment/payment.model");
const User = require("../user/user.model");
const { NotificationService } = require("../notification/notification.service");
const QueryBuilder = require("../../../builder/queryBuilder");
const httpStatus = require("http-status");
const {
  LogsDashboardService,
} = require("../logs-dashboard/logsdashboard.service");
const Notification = require("../notification/notification.model");
const { ENUM_USER_ROLE } = require("../../../utils/enums");
const Variable = require("../variable/variable.model");
const config = require("../../../config");
const stripe = require("stripe")(config.stripe.stripe_secret_key);
const {
  calculateCategoryMarkup,
  getUserFacingPrice,
} = require("../../../helpers/calculateCategoryMarkup");
const { recordTraceability } = require("../../../helpers/traceabilityLogger");
const { getStripeRefundUnits } = require("../../../helpers/stripeRefundAmount");
const {
  buildClaimDecision,
  computeClaimSettlement,
  getClaimReasons,
  round2,
} = require("../../../helpers/claimSettlement");
const {
  OPEN_CLAIM_STATUSES,
  NO_CLAIM_FILTER,
  syncServiceClaimStatus,
  fillMissingClaimStatus,
} = require("../../../helpers/claimStatus");

// =======================================================
// Claim helpers: parties and notifications
// =======================================================
const claimRef = (serviceId) => `#${String(serviceId).slice(-6)}`;

// Older claims have no filedByRole; derive it from userType.
const getFiledByRole = (claim) =>
  claim.filedByRole || (claim.userType === "Partner" ? "PARTNER" : "USER");

const getClaimParties = (service) => ({
  USER: service?.user ? { id: service.user._id || service.user, type: "User" } : null,
  PARTNER: service?.confirmedPartner
    ? { id: service.confirmedPartner._id || service.confirmedPartner, type: "Partner" }
    : null,
});

const notifyClaimRecipient = (recipient, { types, serviceId, title, message }) => {
  if (!recipient?.id) return null;
  return NotificationService.sendNotification({
    title,
    message,
    user: recipient.id,
    userType: recipient.type,
    types,
    // The app reads getId first; both carry the SERVICE id, never the claim id.
    getId: serviceId,
    serviceId,
  });
};

const notifyAdminsAboutClaim = ({ title, message, serviceId }) =>
  Notification.create({
    title,
    message,
    userType: "Admin",
    types: "claim",
    admin: true,
    getId: serviceId,
    serviceId,
  }).catch((err) => console.error("[Claim admin notification]", err.message));

const CLAIM_STATUS_TEXT = {
  "in-progress": {
    types: "claim_in_progress",
    title: { eng: "Claim Under Review", span: "Reclamación en Revisión" },
    eng: (ref) => `The claim for Service ${ref} is now under review by our team.`,
    span: (ref) => `La reclamación del Servicio ${ref} está siendo revisada por nuestro equipo.`,
  },
  resolved: {
    types: "claim_resolved",
    title: { eng: "Claim Resolved", span: "Reclamación Resuelta" },
    eng: (ref) => `The claim for Service ${ref} has been resolved.`,
    span: (ref) => `La reclamación del Servicio ${ref} ha sido resuelta.`,
  },
  rejected: {
    types: "claim_rejected",
    title: { eng: "Claim Rejected", span: "Reclamación Rechazada" },
    eng: (ref) => `The claim for Service ${ref} has been rejected.`,
    span: (ref) => `La reclamación del Servicio ${ref} ha sido rechazada.`,
  },
};

// Status change (in-progress / resolved / rejected) -> notify BOTH parties.
const notifyClaimStatusChange = async (claim, status) => {
  const text = CLAIM_STATUS_TEXT[status];
  if (!text) return;
  const service = await Services.findById(claim.serviceId)
    .select("user confirmedPartner")
    .lean();
  const parties = getClaimParties(service);
  const ref = claimRef(claim.serviceId);
  const payload = {
    types: text.types,
    serviceId: claim.serviceId,
    title: text.title,
    message: { eng: text.eng(ref), span: text.span(ref) },
  };
  await Promise.all([
    notifyClaimRecipient(parties.USER, payload),
    notifyClaimRecipient(parties.PARTNER, payload),
  ]);
};

// =======================================================
// 1. Partner Bid Placement with Category-Specific Markup
// =======================================================
const partnerBidPost = async (req) => {
  const { serviceId } = req.params;
  const { userId } = req.user;
  const { price } = req.body;

  if (!price || isNaN(price)) {
    throw new ApiError(400, "Price must be a valid number");
  }

  const foundService = await Services.findById(serviceId);
  if (!foundService) {
    throw new ApiError(404, "Service not found");
  }

  const categoryId = Array.isArray(foundService.category)
    ? foundService.category[0]
    : foundService.category;

  if (foundService.mainService === "move") {
    const { minimumBed, maximumBed } =
      await VariableCount.calculateBedCosts(foundService);

    if (price < minimumBed) {
      throw new ApiError(400, "offer_to_low");
    } else if (price > maximumBed) {
      throw new ApiError(400, "offer_to_high");
    }

    const bankAccount = await StripeAccount.findOne({ user: userId });
    if (
      !bankAccount ||
      !bankAccount?.stripeAccountId ||
      !bankAccount?.externalAccountId
    ) {
      throw new ApiError(
        httpStatus.BAD_REQUEST,
        "Please add your bank informations in your profile.",
      );
    }

    try {
      const stripeAccount = await stripe.accounts.retrieve(
        bankAccount?.stripeAccountId,
      );
      if (!stripeAccount) {
        throw new ApiError(
          httpStatus.BAD_REQUEST,
          "Unable to find or validate your bank account.",
        );
      }
      const externalAccount = stripeAccount.external_accounts?.data.find(
        (account) => account.id === bankAccount.externalAccountId,
      );
      if (!externalAccount) {
        throw new ApiError(
          httpStatus.BAD_REQUEST,
          "Please add your bank informations.",
        );
      }
    } catch (error) {
      throw new ApiError(
        httpStatus.BAD_REQUEST,
        `Error validating bank account: ${error.message}`,
      );
    }
  } else if (foundService.mainService === "sell") {
    // Calculate category-specific markup instead of global surcharge (Feature 7)
    const markupAmount = await calculateCategoryMarkup(
      categoryId,
      foundService.minPrice,
    );
    const minOfferPrice = Number(foundService.minPrice) + markupAmount;

    if (price <= minOfferPrice) {
      throw new ApiError(400, "offer_to_low");
    }
  } else {
    throw new ApiError(400, "Invalid service type, please try later.");
  }

  const existingBid = await Bids.findOne({
    service: serviceId,
    partner: userId,
  });

  const data = {
    service: serviceId,
    partner: userId,
    status: "Pending",
    price,
    serviceType: foundService.service,
  };

  const bitData = await Bids.findOne({ service: serviceId }).sort({
    price: -1,
  });

  let updateService;
  let updatedBid;
  let updatePrice = foundService?.bestBid;

  if (bitData && (bitData.price < price || foundService.bestBid < price)) {
    updatePrice = price;
  }

  if (existingBid) {
    updatedBid = await Bids.findByIdAndUpdate(
      existingBid._id,
      { price, status: "Pending" },
      { new: true },
    );
    if (bitData?.price < price || foundService?.bestBid < price) {
      updatePrice = price;
    }
  } else {
    updatedBid = await Bids.create(data);
    updateService = await Services.findByIdAndUpdate(
      serviceId,
      {
        $push: { bids: updatedBid._id },
        bestBid: updatePrice,
      },
      { new: true },
    );
  }

  await NotificationService.sendNotification({
    title: {
      eng: "New Bid Received",
      span: "Nueva Oferta Recibida",
    },
    message: {
      eng: `You have received a new bid for your service.`,
      span: `Has recibido una nueva oferta para tu servicio.`,
    },
    user: foundService.user,
    userType: "User",
    getId: serviceId,
    types: "service",
  });

  return {
    service: updateService,
    bids: updatedBid,
  };
};

// =======================================================
// 2. Partner Bid Profile View with Dynamic Category Markup
// =======================================================
const getBitProfilePartner = async (req) => {
  const { bidId } = req.query;
  const { role } = req.user;

  let bids = await Bids.findById(bidId)
    .populate("partner")
    .populate({ path: "service", select: "mainService category" });

  if (!bids) {
    throw new ApiError(404, "Bids not found!");
  }

  if (role === ENUM_USER_ROLE.USER && bids.price && bids.service) {
    bids.price = await getUserFacingPrice(bids.service, bids.price);
  }

  const partnerId = bids.partner._id;
  const all_review = await Review.find({ partnerId }).populate({
    path: "userId",
    select: "name email profile_image",
  });

  const pisoVariable = await VariableCount.getPisoVariable();
  return { bids, all_review, piso: pisoVariable };
};

const partnerAllBids = async (req) => {
  const { userId } = req.user;
  const result = await Bids.find({ partner: userId }).populate("service");
  if (!result || result.length === 0) {
    throw new ApiError(404, "Bids not found yet");
  }
  return result;
};

const filterBidsByMove = async (req) => {
  const { categories, serviceType } = req.query;
  const { userId } = req.user;

  if (!serviceType) {
    throw new ApiError(400, "Please provide serviceType");
  }

  const filteredBids = await Bids.find({ partner: userId, status: "Pending" })
    .populate({
      path: "service",
      match: {
        service: serviceType || { $exists: true },
        category: categories ? { $in: categories } : { $exists: true },
      },
    })
    .exec();

  return filteredBids.filter((bid) => bid.service !== null);
};

const filterBidsByHistory = async (req) => {
  const {
    categories,
    serviceStatus,
    bitStatus,
    page = 1,
    limit = 10,
  } = req.query;
  const { serviceType } = req.body;
  const { userId } = req.user;

  const pageNumber = parseInt(page) || 1;
  const limitNumber = parseInt(limit) || 10;
  const skip = (pageNumber - 1) * limitNumber;

  try {
    const bidQuery = {
      partner: userId,
      status: bitStatus || { $in: ["Win", "Outbid", "Pending"] },
    };

    const serviceQuery = {
      ...(serviceType && { service: serviceType }),
      ...(categories && {
        category: {
          $in: Array.isArray(categories) ? categories : [categories],
        },
      }),
      ...(serviceStatus && { status: serviceStatus }),
      // Won tab: services with any claim (open or resolved) live in the Claims tab
      ...(bitStatus === "Win" && !serviceStatus && { claimStatus: NO_CLAIM_FILTER }),
    };

    const allFilteredBids = await Bids.find(bidQuery)
      .populate({
        path: "service",
        match: serviceQuery,
      })
      .lean();

    const totalBids = allFilteredBids.filter((bid) => bid.service).length;

    const filteredBids = await Bids.find(bidQuery)
      .populate({
        path: "partner",
        select: "_id name profile_image email rating",
      })
      .populate({
        path: "service",
        match: serviceQuery,
        populate: [
          {
            path: "user",
            select: "_id name profile_image email",
          },
          {
            path: "category",
            select: "_id category category_spain",
          },
        ],
      })
      .sort({ createdAt: -1 })
      .lean();

    const validBids = filteredBids.filter((bid) => bid.service);

    const result = validBids.slice(skip, skip + limitNumber).map((bid) => ({
      ...bid,
      isServiceCompleted:
        bid.service &&
        (bid.service.status === "completed" || bid.service.status === "cancel"),
    }));

    const pisoVariable = await VariableCount.getPisoVariable();

    return {
      piso: pisoVariable,
      page: pageNumber,
      totalBids,
      totalPage: Math.ceil(totalBids / limitNumber),
      limit: limitNumber,
      result,
    };
  } catch (error) {
    console.error("Error in filterBidsByHistory:", error);
    throw new ApiError(
      httpStatus.INTERNAL_SERVER_ERROR,
      "An error occurred while filtering bids.",
    );
  }
};

const orderDetailsPageFileClaim = async (req) => {
  const serviceId = req.query.serviceId || req.body.serviceId || req.params.serviceId;
  const { role } = req.user;

  let service = await Services.findById(serviceId)
    .populate({
      path: "user",
      select: "name profile_image email",
    })
    .populate({
      path: "confirmedPartner",
      select: "name profile_image email rating",
    })
    .populate({
      path: "category",
      select: "_id category category_spain",
    });

  if (!service) {
    throw new ApiError(404, "Service not found");
  }

  // Same final price as the Offers screen and the Stripe charge
  if (role === ENUM_USER_ROLE.USER && service.winBid) {
    service.winBid = await getUserFacingPrice(service, service.winBid);
  }

  const payment = await Transaction.findOne({ serviceId, active: true }).select(
    "amount paymentMethod",
  );
  return { service, payment };
};

// =======================================================
// 4. Reviews Management
// =======================================================
const postReviewMove = async (req) => {
  const { serviceId, partnerId } = req.query;
  const { userId } = req.user;
  const { comment, rating } = req.body;

  if (!comment || typeof comment !== "string" || comment.trim() === "") {
    throw new ApiError(
      400,
      "Comment is required and must be a non-empty string.",
    );
  }

  if (!rating || isNaN(rating) || rating < 1 || rating > 5) {
    throw new ApiError(400, "Rating must be a number between 1 and 5.");
  }

  if (!partnerId || !mongoose.isValidObjectId(partnerId)) {
    throw new ApiError(400, "Invalid partner ID.");
  }

  if (!mongoose.isValidObjectId(serviceId)) {
    throw new ApiError(400, "Invalid service ID.");
  }

  const service = await Services.findById(serviceId);
  if (!service) {
    throw new ApiError(404, "Service not found.");
  }

  const partner = await Partner.findById(partnerId);
  if (!partner) {
    throw new ApiError(404, "Partner not found.");
  }

  const result = await Review.create({
    comment: comment.trim(),
    rating,
    partnerId,
    userId,
    serviceId,
  });

  const reviews = await Review.find({ partnerId });
  const totalRating = reviews?.length
    ? reviews.reduce((sum, review) => sum + review.rating, 0)
    : 0;

  const averageRating = reviews.length
    ? parseFloat((totalRating / reviews.length).toFixed(1))
    : 0;

  await Partner.findByIdAndUpdate(partnerId, { rating: averageRating });
  await Services.findByIdAndUpdate(serviceId, { isReviewed: true });

  return result;
};

const getPartnerReviews = async (req) => {
  const { partnerId } = req.query;
  const result = await Review.find({ partnerId }).populate({
    path: "userId",
    select: "name email profile_image",
  });
  return result;
};

// Partner ratings summary, breakdown, reviews & performance history (Feature 8)
const getPartnerRatingsSummary = async (partnerId) => {
  if (!partnerId || !mongoose.isValidObjectId(partnerId)) {
    throw new ApiError(400, "Valid partner ID is required.");
  }

  const partner = await Partner.findById(partnerId).select(
    "name email phone_number profile_image rating is_block createdAt",
  );
  if (!partner) {
    throw new ApiError(404, "Partner not found.");
  }

  const reviews = await Review.find({ partnerId })
    .populate({
      path: "userId",
      select: "name email profile_image",
    })
    .populate({
      path: "serviceId",
      select: "_id mainService subServiceType startingDate endingDate status",
    })
    .sort({ createdAt: -1 });

  const totalReviews = reviews.length;
  const starCounts = { 5: 0, 4: 0, 3: 0, 2: 0, 1: 0 };
  let sumRating = 0;

  reviews.forEach((rev) => {
    const star = Math.min(5, Math.max(1, Math.round(rev.rating || 0)));
    starCounts[star] = (starCounts[star] || 0) + 1;
    sumRating += Number(rev.rating || 0);
  });

  const averageRating =
    totalReviews > 0
      ? parseFloat((sumRating / totalReviews).toFixed(1))
      : partner.rating || 0;

  const starBreakdown = [5, 4, 3, 2, 1].map((star) => ({
    star,
    count: starCounts[star],
    percentage:
      totalReviews > 0
        ? Math.round((starCounts[star] / totalReviews) * 100)
        : 0,
  }));

  // Also count total completed services for performance monitoring
  const completedServicesCount = await Services.countDocuments({
    confirmedPartner: partnerId,
    status: { $in: ["completed", "Completed"] },
  });

  return {
    partner,
    summary: {
      averageRating,
      totalReviews,
      completedServicesCount,
      starBreakdown,
    },
    averageRating,
    totalReviews,
    completedServicesCount,
    ratingDistribution: starCounts,
    reviews,
  };
};

// =======================================================
// 5. Enhanced Claims Management (Features 10 & 11)
// =======================================================
const createFileClaim = async (req) => {
  const serviceId = req.query.serviceId || req.body.serviceId || req.params.serviceId;
  const { userId, role, emailAuth } = req.user;
  const {
    description,
    claimType = "OTHER",
    isDuringActiveService = true,
  } = req.body;
  const { fileClaimImage } = req.files || {};
  console.log({ fileClaimImage })

  const service = await Services.findById(serviceId);
  if (!service) {
    throw new ApiError(404, "Service not found.");
  }

  let images = [];
  if (fileClaimImage && Array.isArray(fileClaimImage)) {
    images = fileClaimImage.map(
      (file) => `/images/file-claim/${file.filename}`,
    );
  }

  let user;
  let userType = "User";
  let filedByRole;
  if (role === "USER") {
    if (String(service.user) !== String(userId)) {
      throw new ApiError(403, "You can only file a claim on your own service.");
    }
    user = await User.findById(userId);
    userType = "User";
    filedByRole = "USER";
  } else if (role === "PARTNER") {
    if (String(service.confirmedPartner) !== String(userId)) {
      throw new ApiError(403, "You can only file a claim on a service assigned to you.");
    }
    user = await Partner.findById(userId);
    userType = "Partner";
    filedByRole = "PARTNER";
  } else if (role === "ADMIN" || role === "SUPER_ADMIN") {
    user = { name: `Admin (${emailAuth || "XM Support"})` };
    userType = "User";
    filedByRole = "ADMIN";
  } else {
    throw new ApiError(403, "Unauthorized to perform this action.");
  }

  const result = await FileClaim.create({
    fileClaimImage: images,
    user: userId,
    name: user?.name || "Administrator",
    orderId: serviceId,
    serviceId,
    claimType,
    isDuringActiveService:
      isDuringActiveService === "false"
        ? false
        : Boolean(isDuringActiveService),
    description,
    userType,
    filedByRole,
    status: "pending",
  });

  // Mark the service as disputed so its flow and lists reflect the claim
  await syncServiceClaimStatus(serviceId);

  // Record digital traceability for the claim submission
  await recordTraceability({
    req,
    actorId: userId,
    actorRole: role,
    actorEmail: emailAuth,
    actionType: "CLAIM_SUBMITTED",
    targetEntity: "FileClaim",
    targetId: result._id,
    metaData: { serviceId, claimType, description },
  });

  await Notification.create({
    title: {
      eng: "New File Claim Submitted",
      span: "Se ha enviado una nueva reclamación de archivo",
    },
    message: {
      eng: `${user.name} has submitted a new ${claimType} claim for Service ID: ${serviceId}.`,
      span: `${user.name} ha enviado una nueva reclamación de ${claimType} para el Servicio ID: ${serviceId}.`,
    },
    userType: "Admin",
    types: "claim",
    admin: true,
    getId: service._id,
    serviceId: service._id,
  });

  // Notify the OTHER party (user files -> partner, partner files -> user).
  // A claim filed by an admin goes to both parties.
  const parties = getClaimParties(service);
  const recipients =
    filedByRole === "USER"
      ? [parties.PARTNER]
      : filedByRole === "PARTNER"
        ? [parties.USER]
        : [parties.USER, parties.PARTNER];
  const ref = claimRef(service._id);
  await Promise.all(
    recipients.map((recipient) =>
      notifyClaimRecipient(recipient, {
        types: "claim",
        serviceId: service._id,
        title: {
          eng: "Claim Filed on Your Service",
          span: "Reclamación Presentada en tu Servicio",
        },
        message: {
          eng: `A claim has been filed for Service ${ref}. You can review it and contest it in the Claims tab.`,
          span: `Se ha presentado una reclamación para el Servicio ${ref}. Puedes revisarla e impugnarla en la pestaña Reclamaciones.`,
        },
      }),
    ),
  );

  return result;
};

// Admin adds an internal note to a claim
const addAdminClaimNote = async (claimId, note, adminUser) => {
  if (!claimId || !mongoose.isValidObjectId(claimId)) {
    throw new ApiError(400, "Valid claimId is required");
  }
  if (!note || typeof note !== "string") {
    throw new ApiError(400, "Note is required");
  }

  const claim = await FileClaim.findByIdAndUpdate(
    claimId,
    {
      $push: {
        adminNotes: {
          adminId: adminUser.userId,
          note: note.trim(),
          createdAt: new Date(),
        },
      },
    },
    { new: true },
  );

  if (!claim) throw new ApiError(404, "Claim not found");
  return claim;
};

// Contest a claim. Only the party who did NOT file it, only while open, only once.
// Every rule failure is a 400 with a message the app shows to the user as-is.
const contestClaim = async (req) => {
  const { claimId } = req.body || {};
  const reason = typeof req.body?.reason === "string" ? req.body.reason.trim() : "";
  const { userId, role, emailAuth } = req.user;

  if (![ENUM_USER_ROLE.USER, ENUM_USER_ROLE.PARTNER].includes(role)) {
    throw new ApiError(400, "Only the user or the partner of the service can contest a claim.");
  }
  if (!claimId || !mongoose.isValidObjectId(claimId)) {
    throw new ApiError(400, "A valid claim is required.");
  }
  if (reason.length < 10 || reason.length > 1000) {
    throw new ApiError(400, "Please write a reason between 10 and 1000 characters.");
  }

  const claim = await FileClaim.findById(claimId);
  if (!claim) {
    throw new ApiError(400, "This claim no longer exists.");
  }

  const service = await Services.findById(claim.serviceId)
    .select("user confirmedPartner")
    .lean();
  const parties = getClaimParties(service);
  const callerParty = parties[role];
  if (!callerParty || String(callerParty.id) !== String(userId)) {
    throw new ApiError(400, "You are not part of this service, so you cannot contest this claim.");
  }

  const filedByRole = getFiledByRole(claim);
  if (filedByRole === role) {
    throw new ApiError(400, "You filed this claim, so you cannot contest it.");
  }
  if (!OPEN_CLAIM_STATUSES.includes(claim.status)) {
    throw new ApiError(400, "This claim is already closed and can no longer be contested.");
  }
  if (claim.contest?.reason) {
    throw new ApiError(400, "This claim has already been contested. A claim can only be contested once.");
  }

  const contest = { reason, createdAt: new Date(), by: userId, byRole: role };

  // Conditional update so two simultaneous requests cannot both contest
  const updated = await FileClaim.findOneAndUpdate(
    { _id: claim._id, contest: null, status: { $in: OPEN_CLAIM_STATUSES } },
    { $set: { contest } },
    { new: true },
  );
  if (!updated) {
    throw new ApiError(400, "This claim has already been contested. A claim can only be contested once.");
  }

  await recordTraceability({
    req,
    actorId: userId,
    actorRole: role,
    actorEmail: emailAuth,
    actionType: "CLAIM_CONTESTED",
    targetEntity: "FileClaim",
    targetId: claim._id,
    metaData: { serviceId: claim.serviceId, reason },
  });

  const ref = claimRef(claim.serviceId);
  const contesterEng = role === ENUM_USER_ROLE.PARTNER ? "The partner" : "The customer";
  const contesterSpan = role === ENUM_USER_ROLE.PARTNER ? "El socio" : "El cliente";

  // Notify the filer (an admin-filed claim has no app recipient)
  if (filedByRole !== "ADMIN") {
    await notifyClaimRecipient(parties[filedByRole], {
      types: "claim_contested",
      serviceId: claim.serviceId,
      title: { eng: "Your Claim Was Contested", span: "Tu Reclamación fue Impugnada" },
      message: {
        eng: `${contesterEng} has contested your claim for Service ${ref}. Our team will review both sides.`,
        span: `${contesterSpan} ha impugnado tu reclamación del Servicio ${ref}. Nuestro equipo revisará ambas partes.`,
      },
    });
  }

  await notifyAdminsAboutClaim({
    serviceId: claim.serviceId,
    title: { eng: "Claim Contested", span: "Reclamación Impugnada" },
    message: {
      eng: `${contesterEng} contested the claim on Service ${ref}: "${reason}"`,
      span: `${contesterSpan} impugnó la reclamación del Servicio ${ref}: "${reason}"`,
    },
  });

  return { claimId: updated._id, contest: updated.contest };
};

// Admin finalizes and resolves a claim with a formal decision
const resolveAdminClaim = async (req) => {
  const {
    claimId,
    resolutionType,
    decisionNotes,
    // Penalty/deduction amount as typed (amountCurrency). Ignored for REFUND (always the full payment).
    penaltyOrRefundAmount,
    amountCurrency,
    reasonCode,
    reasonText,
  } = req.body;
  const { userId, emailAuth } = req.user;

  if (!claimId || !mongoose.isValidObjectId(claimId)) {
    throw new ApiError(400, "Valid claimId is required");
  }

  const claim = await FileClaim.findById(claimId);
  if (!claim) throw new ApiError(404, "Claim not found");
  // Overwriting an executed decision would drop "executed" and let the money move twice
  if (claim.finalDecision?.executed) {
    throw new ApiError(400, "This decision has already been executed and can no longer be changed");
  }

  const service = await Services.findById(claim.serviceId).select("mainService").lean();
  const transaction = await Transaction.findOne({ serviceId: claim.serviceId, active: true });
  // Validates the amount cap / reason and computes the money split shown to the admin
  const decision = await buildClaimDecision({
    service,
    transaction,
    resolutionType,
    amount: penaltyOrRefundAmount,
    amountCurrency,
    reasonCode,
    reasonText,
  });

  claim.status = resolutionType === "DISMISSED" ? "rejected" : "resolved";
  claim.finalDecision = {
    resolutionType,
    decisionNotes: decisionNotes || "",
    penaltyOrRefundAmount: decision.penaltyOrRefundAmount,
    amountEntered: decision.amountEntered,
    amountCurrency: decision.amountCurrency,
    reasonCode: decision.reasonCode,
    reasonLabel: decision.reasonLabel,
    reasonText: decision.reasonText,
    commissionPolicy: decision.commissionPolicy,
    settlement: decision.settlement,
    resolvedAt: new Date(),
    resolvedBy: userId,
  };

  await claim.save();

  // Keep the service's dispute state in sync with the resolved claim
  await syncServiceClaimStatus(claim.serviceId);

  // NO_ACTION / DISMISSED move no money, so the held partner payout can be
  // released right away. REFUND / PENALTY move money through "Execute decision",
  // which releases the (possibly reduced) payout itself — so skip them here.
  if (resolutionType === "NO_ACTION" || resolutionType === "DISMISSED") {
    let released = null;
    try {
      // Resolution settles the payment: the receiver is paid now, not at delivery
      await Transaction.updateOne(
        { serviceId: claim.serviceId, active: true, paymentStatus: "Completed" },
        { $set: { claimSettled: true } },
      );
      released = await ServicesService.releaseHeldPayout(claim.serviceId);
    } catch (err) {
      released = { released: false, reason: err.message };
      console.error("Failed to release held payout after resolution:", err.message);
    }
    await FileClaim.updateOne(
      { _id: claim._id },
      { $set: { "finalDecision.payoutStatus": released?.released ? "released" : `held: ${released?.reason}` } },
    );
  }

  // Record traceability log for claim resolution
  await recordTraceability({
    req,
    actorId: userId,
    actorRole: "Admin",
    actorEmail: emailAuth,
    actionType: "CLAIM_RESOLVED",
    targetEntity: "FileClaim",
    targetId: claim._id,
    metaData: {
      resolutionType,
      penaltyOrRefundAmount: decision.penaltyOrRefundAmount,
      amountEntered: decision.amountEntered,
      amountCurrency: decision.amountCurrency,
      reasonCode: decision.reasonCode,
      settlement: decision.settlement,
      decisionNotes,
    },
  });

  // Notify BOTH parties of the decision
  await notifyClaimStatusChange(claim, claim.status);

  return claim;
};

const updateStatusFileClaim = async (req) => {
  const { claimId, status } = req.body;
  const { userId, emailAuth } = req.user;

  if (!claimId || !mongoose.isValidObjectId(claimId)) {
    throw new ApiError(400, "Invalid or missing claimId.");
  }

  const allowedStatuses = ["pending", "in-progress", "resolved", "rejected"];
  if (!status || !allowedStatuses.includes(status)) {
    throw new ApiError(
      400,
      `Invalid or missing status. Allowed values: ${allowedStatuses.join(", ")}`,
    );
  }

  try {
    const previous = await FileClaim.findById(claimId)
      .select("status finalDecision.executed")
      .lean();
    if (!previous) {
      throw new ApiError(404, "File claim not found.");
    }
    // An executed decision (refund / penalty already applied) is final: reopening it
    // would put the partner's payout back on hold after the money has moved.
    if (previous.finalDecision?.executed && previous.status !== status) {
      throw new ApiError(
        400,
        "This claim's decision has already been executed; its status can no longer be changed.",
      );
    }

    const result = await FileClaim.findByIdAndUpdate(
      claimId,
      { status },
      { new: true },
    );

    // Keep the service's dispute state in sync with its claims
    await syncServiceClaimStatus(result.serviceId);

    // Status changed to in-progress / resolved / rejected -> notify both parties
    if (previous.status !== status) {
      await notifyClaimStatusChange(result, status);
      await recordTraceability({
        req,
        actorId: userId,
        actorRole: "Admin",
        actorEmail: emailAuth,
        actionType: "CLAIM_STATUS_CHANGED",
        targetEntity: "FileClaim",
        targetId: result._id,
        metaData: { from: previous.status, to: status },
      });
    }

    const newTask = {
      admin: userId,
      email: emailAuth,
      description: `File claim with ID ${claimId} successfully updated to status '${status}'.`,
      types: "Update",
      activity: status === "resolved" ? "task" : "progressing",
      status: "Success",
      attended: "complaints",
    };
    await LogsDashboardService.createTaskDB(newTask);

    return result;
  } catch (error) {
    const newTask = {
      admin: userId,
      email: emailAuth,
      description: `Failed to update file claim with ID ${claimId}: ${error.message || "Unknown error"
        }.`,
      types: "Failed",
      activity: status === "resolved" ? "task" : "progressing",
      status: "Error",
    };
    await LogsDashboardService.createTaskDB(newTask);

    throw new ApiError(
      error.statusCode || error.status || httpStatus.INTERNAL_SERVER_ERROR,
      error.message ||
      "An error occurred while updating the file claim status.",
    );
  }
};

const getAllFileClaims = async (req) => {
  try {
    const { date, ...query } = req.query;

    // Optional day filter (YYYY-MM-DD, UTC) applied on the server so pagination stays correct
    const baseFilter = {};
    if (date && /^\d{4}-\d{2}-\d{2}$/.test(date)) {
      const start = new Date(`${date}T00:00:00.000Z`);
      const end = new Date(start.getTime() + 24 * 60 * 60 * 1000);
      baseFilter.createdAt = { $gte: start, $lt: end };
    }

    const resultQuery = new QueryBuilder(
      FileClaim.find(baseFilter)
        .populate({
          path: "serviceId",
          populate: [
            { path: "user", select: "_id name email profile_image" },
            {
              path: "confirmedPartner",
              select: "_id name email profile_image",
            },
          ],
        })
        .populate({
          path: "user",
          select: "name email profile_image",
        })
        .populate({
          path: "adminNotes.adminId",
          select: "name email profile_image",
        })
        .populate({
          path: "finalDecision.resolvedBy",
          select: "name email",
        }),
      query,
    )
      .search(["orderId", "name", "status", "claimType"])
      .filter()
      .sort()
      .paginate()
      .fields();

    const result = await resultQuery.modelQuery;
    const meta = await resultQuery.countTotal();

    return {
      success: true,
      data: result,
      meta,
    };
  } catch (error) {
    console.error("Error fetching file claims:", error);
    throw new ApiError(
      httpStatus.INTERNAL_SERVER_ERROR,
      "An error occurred while fetching file claims.",
    );
  }
};

const applyPenaltyPercent = async (req, options = {}) => {
  const { serviceId, amountPercent, reason, id } = req.body;

  if (!serviceId || !mongoose.isValidObjectId(serviceId)) {
    throw new ApiError(400, "Invalid or missing serviceId.");
  }

  const fileClaim = await FileClaim.findById(id);
  if (!fileClaim) {
    throw new ApiError(400, "Invalid or missing file claim 'id'.");
  }

  // A penalty decided on a claim must go through executeClaimDecision (admin confirmation, runs once)
  if (!options.fromDecision && fileClaim.finalDecision?.resolutionType === "PENALTY_APPLIED") {
    throw new ApiError(400, "This claim's penalty is applied through 'Execute decision', not manually.");
  }

  // The penalty must belong to a claim on this same service
  if (String(fileClaim.serviceId) !== String(serviceId)) {
    throw new ApiError(400, "This claim does not belong to the given service.");
  }

  const percentValue = parseFloat(amountPercent);
  if (isNaN(percentValue) || percentValue <= 0) {
    throw new ApiError(400, "Invalid or missing cut amount percentage.");
  }

  const service = await Services.findById(serviceId);
  if (!service) {
    throw new ApiError(404, "Service not found.");
  }

  const transaction = await Transaction.findOne({ serviceId, active: true });
  if (!transaction?.partnerAmount) {
    throw new ApiError(404, "No transactions found for this service.");
  }

  const { partnerAmount } = transaction;
  const cutAmount = Number(partnerAmount) * (percentValue / 100);
  // Before the payout the penalty comes off the amount still to be paid;
  // after it, the money is already out, so it is recorded against the wallet.
  const payoutPending = !transaction.isFinish;

  const fineTransaction = {
    ...transaction.toObject(),
    partnerAmount: cutAmount,
    payType: "fine",
    finePercent: percentValue,
    fineReason: reason,
    active: !payoutPending,
    fileClaimImage: fileClaim.fileClaimImage,
  };

  delete fineTransaction._id;
  delete fineTransaction.createdAt;
  delete fineTransaction.updatedAt;

  if (service.mainService === "sell") {
    const user = await User.findById(service.user);
    if (!user || user.wallet === undefined) {
      throw new ApiError(404, "User not found or wallet not initialized.");
    }

    if (!payoutPending) {
      user.wallet -= cutAmount;
      await user.save();
    }

    await NotificationService.sendNotification({
      title: {
        eng: "Penalty Applied",
        span: "Sanción Aplicada",
      },
      message: {
        eng: `A penalty of ${percentValue}% (${reason}) has been deducted from your ${payoutPending ? "payout" : "wallet"}.`,
        span: `Se ha deducido una sanción de ${percentValue}% (${reason}) ${payoutPending ? "de tu pago" : "de tu billetera"}.`,
      },
      user: user._id,
      userType: "User",
      types: "none",
    });
  } else if (service.mainService === "move") {
    const partner = await Partner.findById(service.confirmedPartner);
    if (!partner || partner.wallet === undefined) {
      throw new ApiError(404, "Partner not found or wallet not initialized.");
    }

    if (!payoutPending) {
      partner.wallet -= cutAmount;
      await partner.save();
    }

    await NotificationService.sendNotification({
      title: {
        eng: "Penalty Applied",
        span: "Sanción Aplicada",
      },
      message: {
        eng: `A penalty of ${percentValue}% (${reason}) has been deducted from your ${payoutPending ? "payout" : "wallet"}.`,
        span: `Se ha deducido una sanción de ${percentValue}% (${reason}) ${payoutPending ? "de tu pago" : "de tu billetera"}.`,
      },
      user: partner._id,
      userType: "Partner",
      types: "none",
    });
  } else {
    throw new ApiError(400, "Unsupported service type.");
  }

  const result = await Transaction.create(fineTransaction);
  if (payoutPending) {
    // Original stays active so the payout runs from it, minus the penalty
    transaction.partnerAmount = Number(partnerAmount) - cutAmount;
  } else {
    transaction.active = false;
  }
  await transaction.save();

  return { service, result };
};

const statusServicesDetails = async (req) => {
  const serviceId = req.query.serviceId || req.body.serviceId || req.params.serviceId;
  if (!serviceId) {
    throw new ApiError(400, "Service ID is required.");
  }

  const service = await Services.findById(serviceId)
    .populate({
      path: "user",
      select: "name email profile_image",
    })
    .populate({
      path: "confirmedPartner",
      select: "name email profile_image rating location",
    })
    .populate({
      path: "category",
      select: "_id category",
    })
    .lean();

  if (service && (!service.claimStatus || service.claimStatus === "none")) {
    const activeClaim = await FileClaim.findOne({ serviceId })
      .sort({ createdAt: -1 })
      .select("status")
      .lean();
    if (activeClaim) {
      service.claimStatus = activeClaim.status;
      service.activeClaimId = activeClaim._id;
    } else {
      service.claimStatus = "none";
      service.activeClaimId = null;
    }
  }

  return service;
};

// Admin-confirmed execution of a resolved claim's money decision.
// Nothing moves money until the admin sends confirm: true.
// The split comes from helpers/claimSettlement: the payer (customer on a move,
// buyer partner on a sell) is refunded through Stripe, the receiver's payout is
// reduced by the deduction, and the remaining payout is released.
const executeClaimDecision = async (req) => {
  const { claimId, confirm } = req.body;
  const { userId, emailAuth } = req.user;

  if (!claimId || !mongoose.isValidObjectId(claimId)) {
    throw new ApiError(400, "Valid claimId is required");
  }
  if (confirm !== true) {
    throw new ApiError(400, "Admin confirmation (confirm: true) is required before money is moved");
  }

  const claim = await FileClaim.findById(claimId);
  if (!claim) throw new ApiError(404, "Claim not found");
  if (claim.status !== "resolved") {
    throw new ApiError(400, "Claim must be resolved before its decision can be executed");
  }

  const decision = claim.finalDecision || {};
  if (!["REFUND", "PENALTY_APPLIED"].includes(decision.resolutionType)) {
    throw new ApiError(400, "This decision does not move money");
  }
  // Decisions recorded before the settlement rules had a different REFUND meaning
  // (partial amount); make the admin record them again and review the split.
  // Mongoose returns an empty `settlement` object for old records, so check a real field
  if (decision.settlement?.paidUsd == null) {
    throw new ApiError(
      400,
      "This decision was recorded with the old rules. Record the final decision again to review the refund split, then execute it.",
    );
  }

  // Lock first so the same decision cannot run twice
  const locked = await FileClaim.findOneAndUpdate(
    { _id: claimId, "finalDecision.executed": { $ne: true } },
    {
      $set: {
        "finalDecision.executed": true,
        "finalDecision.executedAt": new Date(),
        "finalDecision.executedBy": userId,
      },
      $unset: { "finalDecision.executionError": "" },
    },
    { new: true },
  );
  if (!locked) {
    throw new ApiError(409, "This decision has already been executed");
  }

  // Once the Stripe refund is out, the decision must stay locked: a retry would refund twice.
  let refundIssued = false;
  let reference = null;
  try {
    const service = await Services.findById(claim.serviceId);
    if (!service) throw new ApiError(404, "Service not found");

    const transaction = await Transaction.findOne({ serviceId: claim.serviceId, active: true });
    if (!transaction || transaction.paymentStatus !== "Completed") {
      throw new ApiError(400, "No completed payment found for this service");
    }

    // Recompute on the live payment; the USD deduction was fixed when the decision was recorded
    const settlement = computeClaimSettlement({
      resolutionType: decision.resolutionType,
      paidUsd: transaction.amount,
      payoutUsd: transaction.partnerAmount,
      deductionUsd: decision.penaltyOrRefundAmount,
      commissionPolicy: decision.commissionPolicy || "full",
    });

    const payoutAlreadySent = !!transaction.isFinish;
    const reasonText =
      decision.reasonText || decision.reasonLabel || decision.decisionNotes || claim.claimType;

    // 1. Take the deduction off the receiver's pending payout BEFORE refunding,
    //    so a refunded claim can never be followed by the full payout.
    const previousPayout = { partnerAmount: transaction.partnerAmount, isFinish: transaction.isFinish };
    let payoutReduced = false;
    if (settlement.deductionUsd > 0 && !payoutAlreadySent) {
      transaction.partnerAmount = settlement.receiverPayoutUsd;
      if (!(settlement.receiverPayoutUsd > 0)) {
        transaction.isFinish = true; // nothing left to pay this receiver
      }
      await transaction.save();
      payoutReduced = true;
    }

    // 2. Refund the payer in the currency they were charged
    let chargedRefund = null;
    if (settlement.payerRefundUsd > 0) {
      try {
        if (transaction.paymentMethod !== "Stripe") {
          throw new ApiError(400, "Automatic refund is supported only for Stripe payments");
        }
        const refundUnits = await getStripeRefundUnits({
          paymentIntentId: transaction.transactionId,
          amountUsd: settlement.payerRefundUsd,
          paidUsd: transaction.amount,
        });
        const refund = await stripe.refunds.create(
          {
            payment_intent: transaction.transactionId,
            amount: refundUnits,
            metadata: { claimId: String(claim._id), serviceId: String(claim.serviceId) },
          },
          { idempotencyKey: `claim-refund-${claim._id}-${refundUnits}` },
        );
        refundIssued = true;
        reference = refund.id;
        chargedRefund = {
          amount: Number(refund.amount) / 100,
          currency: String(refund.currency || "").toUpperCase(),
          refundId: refund.id,
        };
      } catch (refundError) {
        if (payoutReduced) {
          transaction.partnerAmount = previousPayout.partnerAmount;
          transaction.isFinish = previousPayout.isFinish;
          await transaction.save();
        }
        throw refundError;
      }
    }

    await FileClaim.updateOne(
      { _id: claimId },
      {
        $set: {
          "finalDecision.executionRef": reference || "deduction-applied",
          "finalDecision.settlement": settlement,
          ...(chargedRefund && { "finalDecision.refundCharged": chargedRefund }),
        },
      },
    );

    // 3. Payout already sent earlier: recover the deduction from the receiver's wallet
    const receiver =
      transaction.receiveUserType === "Partner"
        ? await Partner.findById(transaction.receiveUser)
        : await User.findById(transaction.receiveUser);
    if (settlement.deductionUsd > 0 && payoutAlreadySent && receiver) {
      receiver.wallet = round2((receiver.wallet || 0) - settlement.deductionUsd);
      // Already paid out: recovered from the receiver's next payouts
      receiver.claimDebt = round2((receiver.claimDebt || 0) + settlement.deductionUsd);
      await receiver.save();
    }

    // 4. History records (active: false so the service's payment record stays the active one;
    //    the fine has amount 0 so income totals are not inflated)
    if (chargedRefund) {
      await Transaction.create({
        serviceId: claim.serviceId,
        payUser: transaction.payUser,
        payUserType: transaction.payUserType,
        receiveUser: transaction.receiveUser,
        receiveUserType: transaction.receiveUserType,
        isFinish: true,
        active: false,
        paymentMethod: "Stripe",
        amount: settlement.payerRefundUsd,
        paymentStatus: "Refunded",
        transactionId: chargedRefund.refundId,
        fineReason: reasonText,
        paymentDetails: {
          currency: "USD",
          chargedAmount: chargedRefund.amount,
          chargedCurrency: chargedRefund.currency,
        },
      });
    }
    if (decision.resolutionType === "PENALTY_APPLIED" && settlement.deductionUsd > 0) {
      await Transaction.create({
        serviceId: claim.serviceId,
        payUser: transaction.payUser,
        payUserType: transaction.payUserType,
        receiveUser: transaction.receiveUser,
        receiveUserType: transaction.receiveUserType,
        isFinish: true,
        active: false,
        paymentMethod: transaction.paymentMethod,
        amount: 0,
        partnerAmount: settlement.deductionUsd,
        paymentStatus: "Completed",
        payType: "fine",
        finePercent: settlement.payoutUsd > 0 ? round2((settlement.deductionUsd / settlement.payoutUsd) * 100) : null,
        fineReason: reasonText,
        transactionId: reference || transaction.transactionId,
        fileClaimImage: claim.fileClaimImage,
      });
    }

    // Full refund closes the payment (same flag the sale-refund flow uses, blocks a second refund)
    if (decision.resolutionType === "REFUND") {
      service.paymentStatus = "refunded";
      await service.save();
    }

    // 5. Tell both parties what moved
    const payerUserType = transaction.payUserType === "Partner" ? "Partner" : "User";
    if (chargedRefund) {
      const shown = `${chargedRefund.amount.toFixed(2)} ${chargedRefund.currency}`;
      await NotificationService.sendNotification({
        title: { eng: "Refund Issued", span: "Reembolso Emitido" },
        message: {
          eng: `A refund of ${shown} for your claim has been sent to your original payment method.`,
          span: `Se ha enviado un reembolso de ${shown} por tu reclamo a tu método de pago original.`,
        },
        user: transaction.payUser,
        userType: payerUserType,
        types: "none",
        getId: String(claim.serviceId),
      });
    }
    if (receiver && settlement.deductionUsd > 0) {
      const d = `${settlement.deductionUsd.toFixed(2)} USD`;
      const from = payoutAlreadySent
        ? { eng: "wallet (it will be recovered from your next payout)", span: "billetera (se recuperará de tu próximo pago)" }
        : { eng: "payout", span: "pago" };
      const message =
        decision.resolutionType === "REFUND"
          ? {
              eng: `The claim was resolved with a full refund to the other party. ${d} has been deducted from your ${from.eng}.`,
              span: `El reclamo se resolvió con un reembolso completo a la otra parte. Se han deducido ${d} de tu ${from.span}.`,
            }
          : {
              eng: `A deduction of ${d} (${reasonText}) has been applied to your ${from.eng}.`,
              span: `Se ha aplicado una deducción de ${d} (${reasonText}) a tu ${from.span}.`,
            };
      await NotificationService.sendNotification({
        title: { eng: "Claim Deduction Applied", span: "Deducción por Reclamo Aplicada" },
        message,
        user: receiver._id,
        userType: transaction.receiveUserType,
        types: "none",
        getId: String(claim.serviceId),
      });
    }

    await recordTraceability({
      req,
      actorId: userId,
      actorRole: "Admin",
      actorEmail: emailAuth,
      actionType: "CLAIM_DECISION_EXECUTED",
      targetEntity: "FileClaim",
      targetId: claim._id,
      metaData: {
        resolutionType: decision.resolutionType,
        settlement,
        reference,
        chargedRefund,
        payoutAlreadySent,
      },
    });

    // 6. Release whatever is left of the receiver's payout. If they have no valid
    //    Stripe account yet it stays held and is released when they connect one.
    // The decision settles this payment: the remainder is due now, not at delivery
    await Transaction.updateOne({ _id: transaction._id }, { $set: { claimSettled: true } });
    let payoutReleased = null;
    try {
      payoutReleased = await ServicesService.releaseHeldPayout(claim.serviceId);
    } catch (err) {
      payoutReleased = { released: false, reason: err.message };
      console.error("Failed to release held payout after decision:", err.message);
    }
    await FileClaim.updateOne(
      { _id: claimId },
      { $set: { "finalDecision.payoutStatus": payoutReleased?.released ? "released" : `held: ${payoutReleased?.reason}` } },
    );

    return {
      claimId,
      resolutionType: decision.resolutionType,
      settlement,
      reference,
      chargedRefund,
      payoutAlreadySent,
      payoutReleased,
    };
  } catch (error) {
    if (refundIssued) {
      // Money already left Stripe: keep the decision locked and record what failed
      await FileClaim.updateOne(
        { _id: claimId },
        {
          $set: {
            "finalDecision.executionRef": reference,
            "finalDecision.executionError": String(error?.message || error),
          },
        },
      );
      throw new ApiError(
        500,
        `The refund was issued (${reference}) but the settlement did not finish: ${error?.message}. Do not execute again; contact support.`,
      );
    }
    // Nothing moved: unlock so an admin can retry after fixing the cause
    await FileClaim.updateOne(
      { _id: claimId },
      {
        $set: { "finalDecision.executed": false },
        $unset: { "finalDecision.executedAt": "", "finalDecision.executedBy": "" },
      },
    );
    throw error;
  }
};

// Admin pays the receiver's remaining payment of a claim that is already decided:
// claims executed before payouts were released at settlement, or a payout that was
// held (e.g. no Stripe account then). Safe to press twice: an already-paid payout is a no-op.
const releaseClaimPayout = async (req) => {
  const { claimId } = req.body;
  const { userId, emailAuth } = req.user;
  if (!claimId || !mongoose.isValidObjectId(claimId)) {
    throw new ApiError(400, "Valid claimId is required");
  }
  const claim = await FileClaim.findById(claimId);
  if (!claim) throw new ApiError(404, "Claim not found");

  const decision = claim.finalDecision || {};
  if (!["resolved", "rejected"].includes(claim.status) || !decision.resolutionType) {
    throw new ApiError(400, "Resolve the claim before releasing its payout");
  }
  if (["REFUND", "PENALTY_APPLIED"].includes(decision.resolutionType) && !decision.executed) {
    throw new ApiError(400, "Execute the decision first; its refund must go out before the payout");
  }

  await Transaction.updateOne(
    { serviceId: claim.serviceId, active: true, paymentStatus: "Completed" },
    { $set: { claimSettled: true } },
  );
  let result;
  try {
    result = await ServicesService.releaseHeldPayout(claim.serviceId);
  } catch (err) {
    result = { released: false, reason: err.message };
  }
  const settled = result.released || ["already-paid", "nothing-to-pay"].includes(result.reason);
  await FileClaim.updateOne(
    { _id: claim._id },
    { $set: { "finalDecision.payoutStatus": settled ? "released" : `held: ${result.reason}` } },
  );

  await recordTraceability({
    req,
    actorId: userId,
    actorRole: "Admin",
    actorEmail: emailAuth,
    actionType: "CLAIM_PAYOUT_RELEASED",
    targetEntity: "FileClaim",
    targetId: claim._id,
    metaData: { result },
  });
  return result;
};

// Dashboard preview of a decision before it is recorded: the reasons for this
// kind of claim and the exact refund / payout / commission split.
const getClaimSettlementPreview = async (req) => {
  const { claimId, resolutionType, amount, amountCurrency, reasonCode, reasonText } = req.query;
  if (!claimId || !mongoose.isValidObjectId(claimId)) {
    throw new ApiError(400, "Valid claimId is required");
  }
  const claim = await FileClaim.findById(claimId).select("serviceId").lean();
  if (!claim) throw new ApiError(404, "Claim not found");

  const service = await Services.findById(claim.serviceId).select("mainService winBid").lean();
  const transaction = await Transaction.findOne({ serviceId: claim.serviceId, active: true }).lean();
  const hasPayment = !!transaction && transaction.paymentStatus === "Completed";

  const result = {
    mainService: service?.mainService === "sell" ? "sell" : "move",
    reasons: getClaimReasons(service?.mainService),
    hasPayment,
    payment: hasPayment
      ? {
          paidUsd: round2(transaction.amount),
          payoutUsd: round2(transaction.partnerAmount),
          commissionUsd: round2(Math.max(transaction.amount - transaction.partnerAmount, 0)),
          chargedAmount: transaction.paymentDetails?.chargedAmount ?? null,
          chargedCurrency: transaction.paymentDetails?.chargedCurrency || "USD",
          payoutAlreadySent: !!transaction.isFinish,
          payerRole: transaction.payUserType,
          receiverRole: transaction.receiveUserType,
        }
      : null,
    decision: null,
    error: null,
  };

  if (resolutionType) {
    try {
      result.decision = await buildClaimDecision({
        service,
        transaction,
        resolutionType,
        amount,
        amountCurrency,
        reasonCode,
        reasonText,
      });
    } catch (err) {
      // A validation message (e.g. amount over the cap) is shown in the form, not thrown
      result.error = err.message;
    }
  }
  return result;
};

// Claims on the caller's services.
// USER: every claim on services the user owns (filed by them or against them).
// PARTNER: every claim on services assigned to the partner, filed by or against them.
const getMyFileClaims = async (req) => {
  const { userId, role } = req.user;
  const serviceFilter =
    role === ENUM_USER_ROLE.PARTNER ? { confirmedPartner: userId } : { user: userId };
  const serviceIds = await Services.find(serviceFilter).distinct("_id");

  const claims = await FileClaim.find({
    $or: [{ user: userId }, { serviceId: { $in: serviceIds } }],
  })
    .select("-adminNotes -finalDecision.resolvedBy -finalDecision.executedBy")
    .sort({ createdAt: -1 })
    .populate({
      path: "serviceId",
      select:
        "_id status claimStatus activeClaimId service mainService pickup_address drop_off_address user confirmedPartner winBid createdAt",
      populate: [
        { path: "user", select: "name email profile_image" },
        { path: "confirmedPartner", select: "name email profile_image" },
      ],
    })
    .lean();

  await fillMissingClaimStatus(claims.map((c) => c.serviceId).filter(Boolean));

  return claims.map((claim) => {
    const filedByRole = getFiledByRole(claim);
    const contest = claim.contest?.reason
      ? { reason: claim.contest.reason, createdAt: claim.contest.createdAt, byRole: claim.contest.byRole }
      : null;
    return {
      ...claim,
      filedByRole,
      filedBy: { _id: claim.user, role: filedByRole },
      contest,
      canContest:
        filedByRole !== role &&
        OPEN_CLAIM_STATUSES.includes(claim.status) &&
        !contest,
    };
  });
};

// GET /bids/post/:serviceId - offers for a service.
// USER sees the final price (same rule as order-details and the Stripe charge).
const getServiceOffers = async (req) => {
  const { serviceId } = req.params;
  const { userId, role } = req.user;

  if (!mongoose.isValidObjectId(serviceId)) {
    throw new ApiError(400, "Invalid service id.");
  }
  const service = await Services.findById(serviceId)
    .select("user mainService category status confirmedPartner winBid")
    .lean();
  if (!service) {
    throw new ApiError(404, "Service not found");
  }

  const filter = { service: serviceId };
  if (role === ENUM_USER_ROLE.USER && String(service.user) !== String(userId)) {
    throw new ApiError(403, "You can only see offers on your own service.");
  }
  if (role === ENUM_USER_ROLE.PARTNER) {
    filter.partner = userId; // a partner only sees their own offer
  }

  const bids = await Bids.find(filter)
    .populate({ path: "partner", select: "_id name profile_image rating" })
    .sort({ price: -1 })
    .lean();

  const result =
    role === ENUM_USER_ROLE.USER
      ? await Promise.all(
          bids.map(async (bid) => ({
            ...bid,
            price: await getUserFacingPrice(service, bid.price),
          })),
        )
      : bids;

  return { serviceId, mainService: service.mainService, bids: result };
};

const BidService = {
  partnerBidPost,
  partnerAllBids,
  filterBidsByMove,
  filterBidsByHistory,
  postReviewMove,
  getPartnerReviews,
  getPartnerRatingsSummary, // Added
  getBitProfilePartner,
  orderDetailsPageFileClaim,
  createFileClaim,
  contestClaim,
  addAdminClaimNote, // Added
  resolveAdminClaim, // Added
  updateStatusFileClaim,
  applyPenaltyPercent,
  statusServicesDetails,
  getAllFileClaims,
  getMyFileClaims,
  getServiceOffers,
  executeClaimDecision,
  getClaimSettlementPreview,
  releaseClaimPayout,
};

module.exports = { BidService };
